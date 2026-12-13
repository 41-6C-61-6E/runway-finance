import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { accounts, budgets, categories, transactions, userSettings, accountSnapshots, accountTags, tags } from '@/lib/db/schema';
import { eq, and, or, isNull, isNotNull, sql, inArray, gte, lte } from 'drizzle-orm';
import { logger } from '@/lib/logger';
import { getSessionDEK } from '@/lib/crypto-context';
import { decryptField, decryptRows } from '@/lib/crypto';
import { toCashFlowAmount } from '@/lib/utils/account-scope';
import { classifyCashFlowAmount, isExcludedFromReports } from '@/lib/finance/cash-flow-classify';
import { formatInTimezone } from '@/lib/utils/timeframe';
import { isValidYearMonth } from '@/lib/utils/date';
import { parsePeriodRange } from '@/lib/services/budgets/budget-calculator';

function normalizeToMonthly(amount: number, periodType: string): number {
  if (periodType === 'quarterly') return amount / 3;
  if (periodType === 'yearly') return amount / 12;
  return amount;
}

export async function GET(request: Request) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

  const userId = session.user.id;
  const dek = await getSessionDEK();
  const { searchParams } = new URL(request.url);
  const months = Math.max(1, Math.min(60, parseInt(searchParams.get('months') || '6', 10) || 6));

  const db = getDb();

  try {
    // ── Fetch user settings for forecast mode ──────────────────────────
    const settingsRows = await db
      .select({
        forecastMode: userSettings.forecastMode,
        forecastLookbackMonths: userSettings.forecastLookbackMonths,
        showImportedData: userSettings.showImportedData,
        timezone: userSettings.timezone,
      })
      .from(userSettings)
      .where(eq(userSettings.userId, userId))
      .limit(1);

    const userSetting = settingsRows[0];
    const userTz = userSetting?.timezone || 'America/New_York';
    const rawShowImported = userSetting?.showImportedData;
    const importSettings = {
      global: true,
      netWorth: true,
      realEstate: true,
      cashFlowProjections: true,
      ...(typeof rawShowImported === 'object' && rawShowImported !== null ? rawShowImported : {}),
    } as Record<string, boolean>;

    const isImportTransactionsEnabled = importSettings.global !== false && importSettings.cashFlowProjections !== false;
    const isImportNetWorthEnabled = importSettings.global !== false && importSettings.netWorth !== false;

    // Allow query params to override settings
    const forecastMode = searchParams.get('forecastMode') || settingsRows[0]?.forecastMode || 'hybrid';
    const lookbackMonths = Math.max(1, Math.min(24, parseInt(searchParams.get('lookbackMonths') || String(settingsRows[0]?.forecastLookbackMonths || 3), 10) || 3));

    // ── Fetch accounts with filtering ──────────────────────────────────
    const userAccounts = await db
      .select()
      .from(accounts)
      .where(and(
        eq(accounts.userId, userId),
        eq(accounts.isHidden, false),
        eq(accounts.isExcludedFromNetWorth, false)
      ));

    const decryptedAccounts = await decryptRows('accounts', userAccounts, dek);

    const accountType = searchParams.get('accountType') || 'banking';
    const accountIdsParam = searchParams.get('accountIds');

    let fundingAccounts = decryptedAccounts;
    if (accountIdsParam) {
      const ids = accountIdsParam.split(',').filter(Boolean);
      fundingAccounts = fundingAccounts.filter((a: any) => ids.includes(a.id));
    } else if (accountType === 'banking') {
      fundingAccounts = fundingAccounts.filter((a: any) => ['checking', 'savings'].includes(a.type));
    } else if (accountType === 'cash') {
      fundingAccounts = fundingAccounts.filter((a: any) => ['checking', 'savings'].includes(a.type));
    }

    if (fundingAccounts.length === 0) {
      return NextResponse.json({ forecast: [], accounts: [], historical: [] });
    }

    // ── Fetch recurring budgets with funding accounts ──────────────────
    const budgetRows = await db
      .select({
        id: budgets.id,
        amount: budgets.amount,
        periodType: budgets.periodType,
        isRecurring: budgets.isRecurring,
        effectiveFrom: budgets.effectiveFrom,
        effectiveTo: budgets.effectiveTo,
        fundingAccountId: budgets.fundingAccountId,
        categoryId: budgets.categoryId,
        categoryName: categories.name,
        isIncome: categories.isIncome,
      })
      .from(budgets)
      .leftJoin(categories, eq(budgets.categoryId, categories.id))
      .where(
        and(
          eq(budgets.userId, userId),
          sql`${budgets.fundingAccountId} IS NOT NULL`,
          eq(budgets.isRecurring, true),
          eq(categories.excludeFromReports, false),
        )
      );

    // Decrypt budget amounts
    const decryptedBudgetRows = await Promise.all(budgetRows.map(async (b) => ({
      ...b,
      amount: await decryptField(b.amount, dek),
    })));

    // ── Fetch transactions for historical analysis ─────────────────────
    const now = new Date();
    const todayStr = formatInTimezone(now, userTz);
    const todayY = parseInt(todayStr.slice(0, 4), 10);
    const todayM = parseInt(todayStr.slice(5, 7), 10);
    const todayD = parseInt(todayStr.slice(8, 10), 10);
    const currentYm = `${todayY}-${String(todayM).padStart(2, '0')}`;
    const lookbackAnchor = new Date(Date.UTC(todayY, todayM - 1 - lookbackMonths, todayD));
    const lookbackStartStr = lookbackAnchor.toISOString().split('T')[0];
    const lookbackStartYm = lookbackStartStr.slice(0, 7);

    const fundingAccountIds = fundingAccounts.map((a: any) => a.id);
    const creditAccountIds = (!accountIdsParam && accountType === 'banking')
      ? (decryptedAccounts as any[])
          .filter((a) => (a.type || '').toLowerCase() === 'credit')
          .map((a) => a.id)
      : [];
    const txAccountIds = Array.from(new Set([...fundingAccountIds, ...creditAccountIds]));
    const primaryCheckingId = (fundingAccounts.find((a: any) => a.type === 'checking') || fundingAccounts[0])?.id as string | undefined;

    const allCategories = await db
      .select()
      .from(categories)
      .where(eq(categories.userId, userId));
    const catById = new Map(allCategories.map((cat) => [cat.id.toString(), cat]));

    const activeBudgetRowsForCurrent = decryptedBudgetRows.filter((b) => {
      const cat = b.categoryId ? catById.get(String(b.categoryId)) : undefined;
      if (cat && (cat.categoryType === 'transfer' || isExcludedFromReports(cat, catById))) return false;
      const fromStart = b.effectiveFrom ? parsePeriodRange(b.effectiveFrom).start : '1970-01-01';
      const toEnd = b.effectiveTo ? parsePeriodRange(b.effectiveTo).end : '9999-12-31';
      const curRange = parsePeriodRange(currentYm);
      return fromStart <= curRange.end && toEnd >= curRange.start;
    });

    const txConditions = [
      eq(transactions.userId, userId),
      or(
        and(
          isNotNull(transactions.accountingMonth),
          gte(transactions.accountingMonth, lookbackStartYm),
          lte(transactions.accountingMonth, currentYm),
        ),
        and(
          isNull(transactions.accountingMonth),
          gte(transactions.date, lookbackStartStr),
          lte(transactions.date, todayStr),
        ),
      )!,
      inArray(transactions.accountId, txAccountIds),
      eq(transactions.pending, false),
      eq(transactions.ignored, false),
      eq(transactions.deleted, false),
    ];
    if (!isImportTransactionsEnabled) {
      txConditions.push(eq(transactions.isImported, false));
    }

    const allTxns = await db
      .select({
        amount: transactions.amount,
        accountId: transactions.accountId,
        categoryId: transactions.categoryId,
        date: transactions.date,
        accountingMonth: transactions.accountingMonth,
      })
      .from(transactions)
      .where(and(...txConditions));

    // Map account id → type so liability accounts (payments stored as
    // POSITIVE amounts) are normalized to the standard cash-flow sign
    // before the income/expense split below.
    const accountTypeById = new Map<string, string>(
      (decryptedAccounts as any[]).map((a) => [String(a.id), String(a.type ?? '')])
    );

    // Decrypt all transaction amounts and categorize
    const incomeByAccount = new Map<string, number[]>();
    const expenseByAccount = new Map<string, number[]>();
    const expenseByAccountAndCategory = new Map<string, Map<string, number[]>>();
    const fundingAccountIdSet = new Set(fundingAccountIds);

    for (const txn of allTxns) {
      if (!isValidYearMonth(txn.accountingMonth) && txn.date) {
        const dStr = typeof txn.date === 'string' ? txn.date : String(txn.date);
        if (dStr > todayStr) continue;
      }
      const rawAmount = parseFloat(await decryptField(txn.amount, dek));
      const isCreditSource = !fundingAccountIdSet.has(txn.accountId);
      const targetAccId = isCreditSource ? (primaryCheckingId ?? txn.accountId) : txn.accountId;
      const category = txn.categoryId ? catById.get(txn.categoryId.toString()) : undefined;
      if (isExcludedFromReports(category, catById)) continue;

      const amount = toCashFlowAmount(rawAmount, accountTypeById.get(String(txn.accountId)));
      const classification = classifyCashFlowAmount(amount, category);
      if (classification.isTransfer) continue;

      if (!isCreditSource && classification.income !== 0) {
        if (!incomeByAccount.has(targetAccId)) incomeByAccount.set(targetAccId, []);
        incomeByAccount.get(targetAccId)!.push(classification.income);
      }

      if (classification.expenses !== 0) {
        if (!expenseByAccount.has(targetAccId)) expenseByAccount.set(targetAccId, []);
        expenseByAccount.get(targetAccId)!.push(classification.expenses);

        if (txn.categoryId) {
          if (!expenseByAccountAndCategory.has(targetAccId)) expenseByAccountAndCategory.set(targetAccId, new Map());
          if (!expenseByAccountAndCategory.get(targetAccId)!.has(txn.categoryId)) {
            expenseByAccountAndCategory.get(targetAccId)!.set(txn.categoryId, []);
          }
          expenseByAccountAndCategory.get(targetAccId)!.get(txn.categoryId)!.push(classification.expenses);
        }
      }
    }

    const avgMonthlyIncome = new Map<string, number>();
    for (const [accId, amounts] of incomeByAccount) {
      const total = amounts.reduce((s, a) => s + a, 0);
      avgMonthlyIncome.set(accId, total / lookbackMonths);
    }

    const avgMonthlyExpense = new Map<string, number>();
    for (const [accId, amounts] of expenseByAccount) {
      const total = amounts.reduce((s, a) => s + a, 0);
      avgMonthlyExpense.set(accId, total / lookbackMonths);
    }

    const categoryExpenseByAccount = new Map<string, Map<string, number>>();
    for (const [accId, catMap] of expenseByAccountAndCategory) {
      const result = new Map<string, number>();
      for (const [catId, amounts] of catMap) {
        result.set(catId, amounts.reduce((s, a) => s + a, 0) / lookbackMonths);
      }
      categoryExpenseByAccount.set(accId, result);
    }

    // Build covered descendants map so hybrid mode counts descendant category spending under budgeted parent
    const childCatsByParent = new Map<string, string[]>();
    for (const cat of allCategories) {
      if (cat.parentId) {
        const pid = cat.parentId.toString();
        const list = childCatsByParent.get(pid) || [];
        list.push(cat.id.toString());
        childCatsByParent.set(pid, list);
      }
    }
    const expandCategoryDescendants = (catId: string, out: Set<string>) => {
      if (out.has(catId)) return;
      out.add(catId);
      for (const childId of childCatsByParent.get(catId) || []) {
        expandCategoryDescendants(childId, out);
      }
    };

    const budgetedCategoriesByAccount = new Map<string, Set<string>>();
    for (const b of activeBudgetRowsForCurrent) {
      if (!b.fundingAccountId || !b.categoryId) continue;
      if (!budgetedCategoriesByAccount.has(b.fundingAccountId)) {
        budgetedCategoriesByAccount.set(b.fundingAccountId, new Set());
      }
      expandCategoryDescendants(String(b.categoryId), budgetedCategoriesByAccount.get(b.fundingAccountId)!);
    }

    const daysInCurrentMonth = new Date(Date.UTC(todayY, todayM, 0)).getUTCDate();
    const month0ProrationFactor = Math.max(0, (daysInCurrentMonth - todayD + 1) / daysInCurrentMonth);

    // ── Forecast projections ───────────────────────────────────────────
    const forecastMonths: Array<{
      month: string;
      label: string;
      accounts: Array<{
        accountId: string;
        accountName: string;
        startingBalance: number;
        projectedBalance: number;
        inflows: number;
        outflows: number;
      }>;
    }> = [];

    for (let i = 0; i < months; i++) {
      const forecastDate = new Date(Date.UTC(todayY, todayM - 1 + i, 1));
      const ym = `${forecastDate.getUTCFullYear()}-${String(forecastDate.getUTCMonth() + 1).padStart(2, '0')}`;
      const monthRange = parsePeriodRange(ym);
      const label = forecastDate.toLocaleDateString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
      const activeMonthBudgets = decryptedBudgetRows.filter((b) => {
        const cat = b.categoryId ? catById.get(String(b.categoryId)) : undefined;
        if (cat && (cat.categoryType === 'transfer' || isExcludedFromReports(cat, catById))) return false;
        const fromStart = b.effectiveFrom ? parsePeriodRange(b.effectiveFrom).start : '1970-01-01';
        const toEnd = b.effectiveTo ? parsePeriodRange(b.effectiveTo).end : '9999-12-31';
        return fromStart <= monthRange.end && toEnd >= monthRange.start;
      });
      const proration = i === 0 ? month0ProrationFactor : 1;

      const accountProjections = fundingAccounts.map((acc: any) => {
        let estInflows: number;
        let budgetedOutflows: number;

        if (forecastMode === 'historical') {
          estInflows = avgMonthlyIncome.get(acc.id) || 0;
          budgetedOutflows = avgMonthlyExpense.get(acc.id) || 0;
        } else if (forecastMode === 'budget') {
          estInflows = activeMonthBudgets
            .filter((b: any) => b.fundingAccountId === acc.id && b.isIncome)
            .reduce((sum: number, b: any) => sum + normalizeToMonthly(parseFloat(b.amount), b.periodType), 0);
          budgetedOutflows = activeMonthBudgets
            .filter((b: any) => b.fundingAccountId === acc.id && !b.isIncome)
            .reduce((sum: number, b: any) => sum + normalizeToMonthly(parseFloat(b.amount), b.periodType), 0);
        } else {
          estInflows = avgMonthlyIncome.get(acc.id) || 0;

          const monthBudgetedCats = new Set<string>();
          for (const b of activeMonthBudgets) {
            if (b.fundingAccountId === acc.id && b.categoryId) {
              expandCategoryDescendants(String(b.categoryId), monthBudgetedCats);
            }
          }
          const historicalCats = categoryExpenseByAccount.get(acc.id) || new Map();

          const budgetedPart = activeMonthBudgets
            .filter((b: any) => b.fundingAccountId === acc.id && !b.isIncome)
            .reduce((sum: number, b: any) => sum + normalizeToMonthly(parseFloat(b.amount), b.periodType), 0);

          const totalHistorical = avgMonthlyExpense.get(acc.id) || 0;
          const totalBudgetedHistorical = Array.from(historicalCats.entries())
            .filter(([catId]) => monthBudgetedCats.has(catId))
            .reduce((sum, [, avgAmt]) => sum + avgAmt, 0);
          const unbudgetedHistorical = Math.max(0, totalHistorical - totalBudgetedHistorical);

          budgetedOutflows = budgetedPart + unbudgetedHistorical;
        }

        return {
          accountId: acc.id,
          accountName: acc.name,
          startingBalance: 0,
          projectedBalance: 0,
          inflows: estInflows * proration,
          outflows: budgetedOutflows * proration,
        };
      });

      for (const proj of accountProjections) {
        proj.startingBalance = i === 0
          ? parseFloat(fundingAccounts.find((a: any) => a.id === proj.accountId)?.balance || '0')
          : forecastMonths[i - 1].accounts.find((a) => a.accountId === proj.accountId)?.projectedBalance || 0;
        proj.projectedBalance = proj.startingBalance + proj.inflows - proj.outflows;
      }

      forecastMonths.push({
        month: ym,
        label,
        accounts: accountProjections,
      });
    }

    // ── Fetch historical snapshots for chart ────────────────────────────
    const snapshotStart = new Date(Date.UTC(todayY, todayM - 12, 1));
    const snapshotStartStr = snapshotStart.toISOString().split('T')[0];
    const snapshotConditions = [
      eq(accountSnapshots.userId, userId),
      sql`${accountSnapshots.snapshotDate} >= ${snapshotStartStr}`,
      inArray(accountSnapshots.accountId, fundingAccountIds),
    ];
    if (!isImportNetWorthEnabled) {
      snapshotConditions.push(eq(accountSnapshots.isImported, false));
    }

    const snapshotRows = await db
      .select()
      .from(accountSnapshots)
      .where(and(...snapshotConditions))
      .orderBy(accountSnapshots.snapshotDate);

    // Decrypt snapshot balances
    const decryptedSnapshots = await Promise.all(snapshotRows.map(async (snap) => {
      let balance = 0;
      try {
        // Handle both plaintext numbers and encrypted strings
        const decrypted = await decryptField(snap.balance, dek);
        balance = parseFloat(decrypted);
        if (isNaN(balance)) {
          balance = 0;
        }
      } catch (error) {
        logger.error('Failed to decrypt snapshot balance in forecast', { 
          accountId: snap.accountId, 
          date: snap.snapshotDate,
          originalBalance: snap.balance,
          error: error instanceof Error ? error.message : String(error)
        });
        balance = 0;
      }
      return { ...snap, balance };
    }));

    // Group snapshots by account and month (take last snapshot per month)
    const historicalByMonth = new Map<string, Map<string, number>>();
    for (const snap of decryptedSnapshots) {
      const ym = snap.snapshotDate.substring(0, 7);
      if (!historicalByMonth.has(snap.accountId)) {
        historicalByMonth.set(snap.accountId, new Map());
      }
      historicalByMonth.get(snap.accountId)!.set(ym, snap.balance);
    }

    // Build chart data: historical (solid) + projected (dashed)
    const chartData: Array<{
      id: string;
      data: Array<{ x: string; y: number }>;
    }> = [];

    for (const acc of fundingAccounts) {
      const accountHistorical = historicalByMonth.get(acc.id) || new Map();
      const historicalPoints: Array<{ x: string; y: number }> = [];
      const projectedPoints: Array<{ x: string; y: number }> = [];

      for (let i = 11; i >= 0; i--) {
        const d = new Date(Date.UTC(todayY, todayM - 1 - i, 1));
        const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
        const bal = accountHistorical.get(ym);
        if (bal !== undefined) {
          historicalPoints.push({ x: ym, y: bal });
        }
      }

      for (const fm of forecastMonths) {
        const proj = fm.accounts.find((a) => a.accountId === acc.id);
        if (proj) {
          projectedPoints.push({ x: fm.month, y: proj.projectedBalance });
        }
      }

      if (historicalPoints.length > 0) {
        chartData.push({ id: `${acc.name} (Actual)`, data: historicalPoints });
      }
      if (projectedPoints.length > 0) {
        chartData.push({ id: `${acc.name} (Projected)`, data: projectedPoints });
      }
    }

    // Batch fetch tags for these accounts
    const accountIds = fundingAccounts.map((a: any) => a.id);
    const tagRows = accountIds.length > 0
      ? await db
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
    if (dek) {
      for (const row of tagRows) {
        try {
          const name = row.tagName ? await decryptField(row.tagName, dek) : '';
          const tag = { id: row.tagId, name, color: row.tagColor };
          const existing = tagsByAccountId.get(row.accountId) ?? [];
          existing.push(tag);
          tagsByAccountId.set(row.accountId, existing);
        } catch (err) {
          logger.error('Failed to decrypt tag in budgets forecast route', { tagId: row.tagId, error: err });
        }
      }
    }

    return NextResponse.json({
      forecast: forecastMonths,
      accounts: fundingAccounts.map((a: any) => ({
        id: a.id,
        name: a.name,
        balance: parseFloat(a.balance),
        type: a.type,
        tags: tagsByAccountId.get(a.id) ?? [],
      })),
      historical: chartData,
      config: {
        forecastMode,
        lookbackMonths,
        accountType,
      },
    });
  } catch (error) {
    logger.error('Error generating forecast', { error });
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
}
