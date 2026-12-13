import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { accounts, accountSnapshots, userSettings, accountTags, tags } from '@/lib/db/schema';
import { eq, and, gte, lte, lt, desc, or, inArray } from 'drizzle-orm';
import { logger } from '@/lib/logger';
import { aggregateChartData, AggregatablePoint } from '@/lib/utils/chart-aggregation';
import { getSessionDEK } from '@/lib/crypto-context';
import { decryptField, decryptRows } from '@/lib/crypto';
import { filterReportableAccounts, isAssetAccount, isLiabilityAccount, isInvestmentAccount, isRealEstateType } from '@/lib/utils/account-scope';
import { getDateRange, type TimeFrame, formatInTimezone } from '@/lib/utils/timeframe';
import { convertCurrency } from '@/lib/constants/currency-rates';


export async function GET(request: Request) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json(
      { error: 'unauthenticated', message: 'Authentication required' },
      { status: 401 }
    );
  }

  const userId = session.user.id;
  const dek = await getSessionDEK();
  const { searchParams } = new URL(request.url);
  const timeframe = (searchParams.get('timeframe') as TimeFrame) || '1y';

  const userSettingsList = await getDb()
    .select({ timezone: userSettings.timezone, currency: userSettings.currency })
    .from(userSettings)
    .where(eq(userSettings.userId, userId))
    .limit(1);

  const userTz = userSettingsList[0]?.timezone || 'America/New_York';
  const baseCurrency = userSettingsList[0]?.currency || 'USD';

  let [startDate, endDate] = getDateRange(timeframe);
  let earliestSnap: any[] | undefined = undefined;
  if (timeframe === 'all') {
    earliestSnap = await getDb()
      .select({ snapshotDate: accountSnapshots.snapshotDate })
      .from(accountSnapshots)
      .where(eq(accountSnapshots.userId, userId))
      .orderBy(accountSnapshots.snapshotDate)
      .limit(1);
    if (earliestSnap.length > 0 && earliestSnap[0].snapshotDate) {
      startDate = new Date(earliestSnap[0].snapshotDate + 'T00:00:00Z');
    } else {
      startDate = new Date();
      startDate.setFullYear(startDate.getFullYear() - 1);
    }
  }
  
  const startStr = timeframe === 'all' && earliestSnap && earliestSnap.length > 0 && earliestSnap[0].snapshotDate
    ? earliestSnap[0].snapshotDate
    : formatInTimezone(startDate, userTz);
  const endStr = formatInTimezone(endDate, userTz);

  try {
    // 1. Get all user accounts with balance data
    const userAccounts = await getDb()
      .select()
      .from(accounts)
      .where(eq(accounts.userId, userId));

    // Decrypt account balances and other encrypted fields
    const decryptedAccounts = await decryptRows('accounts', userAccounts, dek);
    const reportableAccounts = filterReportableAccounts(decryptedAccounts);

    // Fetch user settings to respect synthetic/estimated data toggles
    const userSettingsList = await getDb()
      .select()
      .from(userSettings)
      .where(eq(userSettings.userId, userId))
      .limit(1);

    const userSetting = userSettingsList[0];
    const rawShowSynthetic = userSetting?.showSyntheticData;
    const synthSettings = {
      global: true,
      netWorth: true,
      investments: true,
      realEstate: true,
      cashFlowProjections: true,
      ...(typeof rawShowSynthetic === 'object' && rawShowSynthetic !== null ? rawShowSynthetic : {}),
    } as Record<string, boolean>;

    const rawShowImported = userSetting?.showImportedData;
    const importSettings = {
      global: true,
      netWorth: true,
      investments: true,
      realEstate: true,
      cashFlowProjections: true,
      ...(typeof rawShowImported === 'object' && rawShowImported !== null ? rawShowImported : {}),
    } as Record<string, boolean>;

    const isGlobalEnabled = synthSettings.global !== false;
    const isNetWorthEnabled = isGlobalEnabled && synthSettings.netWorth !== false;
    const isInvestmentsEnabled = isGlobalEnabled && synthSettings.investments !== false;
    const isRealEstateEnabled = isGlobalEnabled && synthSettings.realEstate !== false;
    const isImportNetWorthEnabled = importSettings.global !== false && importSettings.netWorth !== false;
    const isImportInvestmentsEnabled = importSettings.global !== false && importSettings.investments !== false;
    const isImportRealEstateEnabled = importSettings.global !== false && importSettings.realEstate !== false;

    // Filter reportable accounts based on settings
    let filteredAccounts = reportableAccounts;
    if (!isImportNetWorthEnabled) {
      filteredAccounts = filteredAccounts.filter(acc => !(acc.externalId?.startsWith('imported-') && !isInvestmentAccount(acc.type)));
    }
    if (!isImportInvestmentsEnabled) {
      filteredAccounts = filteredAccounts.filter(acc => !(acc.externalId?.startsWith('imported-') && isInvestmentAccount(acc.type)));
    }
    if (!isRealEstateEnabled) {
      filteredAccounts = filteredAccounts.filter(acc => {
        if (isRealEstateType(acc.type) && acc.connectionId === null) {
          return false;
        }
        return true;
      });
    }

    const accountIds = filteredAccounts.map(acc => acc.id);

    // Batch fetch tags for these accounts
    const tagRows = accountIds.length > 0
      ? await getDb()
          .select({
            accountId: accountTags.accountId,
            tagId: tags.id,
            tagName: tags.name,
            tagColor: tags.color,
          })
          .from(accountTags)
          .leftJoin(tags, eq(accountTags.tagId, tags.id))
          .where(inArray(accountTags.accountId, accountIds))
      : [];

    const tagsByAccountId = new Map<string, any[]>();
    for (const row of tagRows) {
      const name = row.tagName ? await decryptField(row.tagName, dek) : '';
      const tag = { id: row.tagId, name, color: row.tagColor };
      const existing = tagsByAccountId.get(row.accountId) ?? [];
      existing.push(tag);
      tagsByAccountId.set(row.accountId, existing);
    }

    const accountsWithTags = filteredAccounts.map((acc: any) => ({
      ...acc,
      tags: tagsByAccountId.get(acc.id) ?? [],
    }));

    if (accountIds.length === 0) {
      return NextResponse.json({
        data: [],
        accounts: [],
      });
    }

    // 2. Fetch baseline snapshots before the range using DISTINCT ON with SQL-level
    // synthetic/imported filters so disallowed synthetic rows don't mask valid earlier real snapshots.
    const investIds = filteredAccounts.filter(a => isInvestmentAccount(a.type)).map(a => a.id);
    const reIds = filteredAccounts.filter(a => !isInvestmentAccount(a.type) && isRealEstateType(a.type)).map(a => a.id);
    const stdIds = filteredAccounts.filter(a => !isInvestmentAccount(a.type) && !isRealEstateType(a.type)).map(a => a.id);

    const groupVisibilityClauses = [];
    if (investIds.length > 0) {
      const conds = [inArray(accountSnapshots.accountId, investIds)];
      if (!isInvestmentsEnabled) conds.push(eq(accountSnapshots.isSynthetic, false));
      if (!isImportInvestmentsEnabled) conds.push(eq(accountSnapshots.isImported, false));
      groupVisibilityClauses.push(and(...conds));
    }
    if (reIds.length > 0) {
      const conds = [inArray(accountSnapshots.accountId, reIds)];
      if (!isRealEstateEnabled) conds.push(eq(accountSnapshots.isSynthetic, false));
      if (!isImportRealEstateEnabled) conds.push(eq(accountSnapshots.isImported, false));
      groupVisibilityClauses.push(and(...conds));
    }
    if (stdIds.length > 0) {
      const conds = [inArray(accountSnapshots.accountId, stdIds)];
      if (!isNetWorthEnabled) conds.push(eq(accountSnapshots.isSynthetic, false));
      if (!isImportNetWorthEnabled) conds.push(eq(accountSnapshots.isImported, false));
      groupVisibilityClauses.push(and(...conds));
    }

    const visibilityFilter = groupVisibilityClauses.length > 0 ? or(...groupVisibilityClauses) : undefined;

    const snapshotsConditionsBefore = [
      eq(accountSnapshots.userId, userId),
      inArray(accountSnapshots.accountId, accountIds),
      lt(accountSnapshots.snapshotDate, startStr),
      ...(visibilityFilter ? [visibilityFilter] : []),
    ];

    const snapshotsBefore = await getDb()
      .selectDistinctOn([accountSnapshots.accountId], {
        snapshotDate: accountSnapshots.snapshotDate,
        accountId: accountSnapshots.accountId,
        balance: accountSnapshots.balance,
        isSynthetic: accountSnapshots.isSynthetic,
        isImported: accountSnapshots.isImported,
      })
      .from(accountSnapshots)
      .where(and(...snapshotsConditionsBefore))
      .orderBy(accountSnapshots.accountId, desc(accountSnapshots.snapshotDate));

    // 3. Fetch snapshots in range scoped strictly to reportable accounts
    const snapshotsConditionsInRange = [
      eq(accountSnapshots.userId, userId),
      inArray(accountSnapshots.accountId, accountIds),
      gte(accountSnapshots.snapshotDate, startStr),
      lte(accountSnapshots.snapshotDate, endStr),
      ...(visibilityFilter ? [visibilityFilter] : []),
    ];

    const snapshotsInRange = await getDb()
      .select({
        snapshotDate: accountSnapshots.snapshotDate,
        accountId: accountSnapshots.accountId,
        balance: accountSnapshots.balance,
        isSynthetic: accountSnapshots.isSynthetic,
        isImported: accountSnapshots.isImported,
      })
      .from(accountSnapshots)
      .where(and(...snapshotsConditionsInRange))
      .orderBy(accountSnapshots.snapshotDate);

    // Decrypt snapshot balances
    const decryptSnap = async (snap: any) => {
      let balance = 0;
      try {
        const decrypted = await decryptField(snap.balance, dek);
        balance = parseFloat(decrypted);
        if (isNaN(balance)) balance = 0;
      } catch (error) {
        logger.error('Failed to decrypt snapshot balance', {
          accountId: snap.accountId,
          date: snap.snapshotDate,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return { ...snap, balance };
    };

    const decryptedBeforeRaw = await Promise.all(snapshotsBefore.map(decryptSnap));
    const decryptedInRangeRaw = await Promise.all(snapshotsInRange.map(decryptSnap));

    const accountsById = new Map<string, typeof filteredAccounts[number]>();
    for (const acc of filteredAccounts) {
      accountsById.set(acc.id, acc);
    }

    const filterSyntheticSnaps = (snap: any) => {
      const acc = accountsById.get(snap.accountId);
      if (!acc) return false;
      
      if (snap.isImported) {
        if (isInvestmentAccount(acc.type)) {
          return isImportInvestmentsEnabled;
        }
        if (isRealEstateType(acc.type)) {
          return isImportRealEstateEnabled;
        }
        return isImportNetWorthEnabled;
      }

      if (snap.isSynthetic) {
        if (isInvestmentAccount(acc.type)) {
          return isInvestmentsEnabled;
        }
        if (isRealEstateType(acc.type)) {
          return isRealEstateEnabled;
        }
        return isNetWorthEnabled;
      }
      return true;
    };

    const decryptedBefore = decryptedBeforeRaw.filter(filterSyntheticSnaps);
    const decryptedInRange = decryptedInRangeRaw.filter(filterSyntheticSnaps);

    // 4. Initialize forward-fill state
    const latestByAccount = new Map<string, number>();

    // Seed latest balances from snapshots before the range
    for (const snap of decryptedBefore) {
      if (!latestByAccount.has(snap.accountId)) {
        latestByAccount.set(snap.accountId, snap.balance);
      }
    }

    // If any filtered account has no snapshots at all, seed with its current decrypted balance
    const accountsWithSnapshots = new Set<string>([
      ...decryptedBefore.map(s => s.accountId),
      ...decryptedInRange.map(s => s.accountId),
    ]);

    for (const account of filteredAccounts) {
      if (!accountsWithSnapshots.has(account.id)) {
        const currentBal = parseFloat(account.balance);
        latestByAccount.set(account.id, isNaN(currentBal) ? 0 : currentBal);
      }
    }

    // Group snapshots in range by date
    const snapshotsByDate = new Map<string, Array<{ accountId: string; balance: number }>>();
    for (const snap of decryptedInRange) {
      const d = String(snap.snapshotDate);
      if (!snapshotsByDate.has(d)) {
        snapshotsByDate.set(d, []);
      }
      snapshotsByDate.get(d)!.push({ accountId: snap.accountId, balance: snap.balance });
    }

    // Generate full list of dates in the range
    const datesInRange: string[] = [];
    const curr = new Date(startStr + 'T00:00:00Z');
    const todayStr = formatInTimezone(new Date(), userTz);
    const actualEndStr = endStr < todayStr ? endStr : todayStr;
    const stop = new Date(actualEndStr + 'T00:00:00Z');
    while (curr <= stop) {
      datesInRange.push(curr.toISOString().split('T')[0]);
      curr.setUTCDate(curr.getUTCDate() + 1);
    }

    // 5. Build daily forward-filled points
    const formattedData: AggregatablePoint[] = [];
    for (const dateStr of datesInRange) {
      const isToday = dateStr === todayStr;
      const daySnaps = snapshotsByDate.get(dateStr);
      if (daySnaps) {
        for (const snap of daySnaps) {
          latestByAccount.set(snap.accountId, snap.balance);
        }
      }

      const point: AggregatablePoint = { date: dateStr };
      let netWorth = 0;
      for (const account of filteredAccounts) {
        if (isToday) {
          const currentBal = parseFloat(account.balance);
          if (!isNaN(currentBal)) {
            latestByAccount.set(account.id, currentBal);
          }
        }
        if (!latestByAccount.has(account.id)) {
          continue;
        }

        const accountType = account.type.toLowerCase();
        let endEventDateStr: string | undefined = undefined;
        if (accountType === 'mortgage' && account.metadata) {
          try {
            const meta = typeof account.metadata === 'string' ? JSON.parse(account.metadata) : account.metadata;
            if (meta) {
              const status = meta.mortgageStatus as string | undefined;
              endEventDateStr = status === 'paid_off' ? (meta.payoffDate as string | undefined) : (status === 'refinanced' ? (meta.refinanceDate as string | undefined) : undefined);
            }
          } catch (err) {
            // Ignore parse errors
          }
        }

        if (endEventDateStr && dateStr > endEventDateStr) {
          continue;
        }

        const rawBal = latestByAccount.get(account.id)!;
        const bal = convertCurrency(rawBal, account.currency || 'USD', baseCurrency);

        if (isAssetAccount(accountType)) {
          // Assets: store currency-converted value
          point[account.id] = bal;
          netWorth += bal;
        } else if (isLiabilityAccount(accountType)) {
          const absBal = Math.abs(bal);
          point[account.id] = absBal;
          netWorth -= absBal;
        } else {
          point[account.id] = bal;
        }
      }
      point.netWorth = netWorth;
      formattedData.push(point);
    }

    // Return daily data directly (client-side handles downsampling to 100 points for larger views)
    const aggregated = formattedData;

    return NextResponse.json({
      data: aggregated,
      accounts: accountsWithTags.map(acc => ({
        id: acc.id,
        name: acc.name,
        type: acc.type,
        currency: (typeof acc.currency === 'string' && acc.currency.trim()) || 'USD',
        institution: acc.institution,
        balance: parseFloat(acc.balance),
        isHidden: acc.isHidden,
        isExcludedFromNetWorth: acc.isExcludedFromNetWorth,
        connectionId: acc.connectionId,
        tags: acc.tags,
      })),
    });
  } catch (error) {
    logger.error('Error fetching accounts history chart data', {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'internal_error', message: 'Failed to fetch accounts history data' },
      { status: 500 }
    );
  }
}
