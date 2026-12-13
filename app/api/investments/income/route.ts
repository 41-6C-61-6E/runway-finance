import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { accounts, transactions, accountSnapshots, userSettings } from '@/lib/db/schema';
import { eq, and, desc, inArray, gte, lt, lte } from 'drizzle-orm';
import { logger } from '@/lib/logger';
import { getSessionDEK } from '@/lib/crypto-context';
import { decryptRows, decryptField } from '@/lib/crypto';
import { isInvestmentAccount, filterReportableAccounts } from '@/lib/utils/account-scope';
import { convertCurrency } from '@/lib/constants/currency-rates';
import {
  classifyTransaction,
  bucketCashFlow,
  yearMonthOf,
  addMonthsClamped,
  monthsBetween,
  buildMonthlyFlows,
} from '@/lib/utils/investment-flows';
import { timeframeToMonths, formatInTimezone } from '@/lib/utils/timeframe';

const LOG_TAG = '[api-investments-income]';

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function getInvestmentTaxWrapper(type: string | null | undefined): 'Taxable' | 'Tax-Deferred' | 'Tax-Free' {
  const t = (type || '').toLowerCase();
  if (['roth', 'rothira', 'roth_ira', 'roth401k', 'roth_401k', 'roth403b', 'roth_403b', 'hsa', 'health', '529'].includes(t)) {
    return 'Tax-Free';
  }
  if (['401k', '403b', '457b', 'traditionalira', 'traditional_ira', 'ira', 'sepira', 'sep_ira', 'simpleira', 'simple_ira', 'pension', 'retirement'].includes(t)) {
    return 'Tax-Deferred';
  }
  return 'Taxable';
}

/** Start/end "YYYY-MM" bounds for a supported timeframe, relative to `now` in `userTz`. */
function timeframeMonthBounds(timeframe: string, now: Date, userTz: string): { startMonth: string; endMonth: string; count: number } {
  const endMonth = formatInTimezone(now, userTz).slice(0, 7);
  const count = timeframeToMonths(timeframe === '12m' ? '1y' : timeframe);
  let startMonth: string;
  if (timeframe === 'ytd') {
    startMonth = `${endMonth.slice(0, 4)}-01`;
  } else if (timeframe === 'all') {
    // Cap the transaction window at 60 months to keep payloads bounded.
    startMonth = addMonthsClamped(endMonth, -59);
  } else {
    startMonth = addMonthsClamped(endMonth, -(count - 1));
  }
  return { startMonth, endMonth, count };
}

export async function GET(request: Request) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: 'unauthenticated', message: 'Authentication required' }, { status: 401 });
  }

  const userId = session.user.id;
  const dek = await getSessionDEK();
  const { searchParams } = new URL(request.url);
  const timeframe = searchParams.get('timeframe') || '1y';

  // Base currency for cross-currency conversion (mirrors the net-worth routes).
  // All amounts returned by this endpoint are in the user's base currency.
  const userSettingsRows = await getDb()
    .select({ currency: userSettings.currency, timezone: userSettings.timezone })
    .from(userSettings)
    .where(eq(userSettings.userId, session.user.id))
    .limit(1);
  const baseCurrency = userSettingsRows[0]?.currency || 'USD';
  const userTz = userSettingsRows[0]?.timezone || 'America/New_York';

  const now = new Date();
  const currentTzMonth = formatInTimezone(now, userTz).slice(0, 7);
  const { startMonth, endMonth } = timeframeMonthBounds(timeframe, now, userTz);
  const startStr = `${startMonth}-01`;
  const endStr = addMonthsClamped(endMonth, 1) + '-01'; // exclusive bound
  // `all` is capped at 60 months of history; surface that fact so the UI can
  // label the range honestly.
  const allCapped = timeframe === 'all' && monthsBetween(startMonth, endMonth).length >= 60;

  try {
    // 1. Reportable (non-hidden, non-excluded) investment accounts
    const userAccounts = await getDb()
      .select()
      .from(accounts)
      .where(eq(accounts.userId, userId));

    const decryptedAccounts = await decryptRows('accounts', userAccounts, dek);
    const investmentAccounts = filterReportableAccounts(decryptedAccounts).filter((acc) =>
      isInvestmentAccount(acc.type)
    );

    if (investmentAccounts.length === 0) {
      return NextResponse.json({
        months: monthsBetween(startMonth, endMonth).map((m) => ({ month: m, contributions: 0, withdrawals: 0, income: 0, growth: 0, losses: 0, net: 0, delta: null, lastSnapshotDate: null })),
        start: startStr,
        end: endStr, // exclusive (1st of the month after the range)
        summary: {
          contributions: 0, withdrawals: 0, income: 0, growth: 0, losses: 0, net: 0,
          annualizedIncomePct: null,
          reinvested: 0,
          incomeByTaxWrapper: { Taxable: 0, 'Tax-Deferred': 0, 'Tax-Free': 0 },
          topIncomeSources: [],
          monthCount: monthsBetween(startMonth, endMonth).length,
          monthsWithSnapshots: 0,
        },
        transactions: [],
        hasSnapshots: false,
        baseCurrency,
        allCapped,
      });
    }

    const accountIds = investmentAccounts.map((acc) => acc.id);
    const accById = new Map(investmentAccounts.map((a) => [a.id, a]));

    // 2. Classified transactions in range
    const rawTxns = await getDb()
      .select({
        id: transactions.id,
        accountId: transactions.accountId,
        date: transactions.date,
        amount: transactions.amount,
        description: transactions.description,
        payee: transactions.payee,
        memo: transactions.memo,
        pending: transactions.pending,
        externalId: transactions.externalId,
      })
      .from(transactions)
      .where(
        and(
          eq(transactions.userId, userId),
          eq(transactions.deleted, false),
          eq(transactions.ignored, false),
          inArray(transactions.accountId, accountIds),
          gte(transactions.date, startStr),
          // endStr is the exclusive bound (1st of the month after the range):
          // use lt so a txn dated exactly on that day is not misattributed.
          lt(transactions.date, endStr)
        )
      )
      .orderBy(desc(transactions.date));

    const decryptedTxns = await decryptRows('transactions', rawTxns, dek);

    // 3. Balance snapshots (real + synthetic) up to the range end
    const snaps = await getDb()
      .select({
        snapshotDate: accountSnapshots.snapshotDate,
        accountId: accountSnapshots.accountId,
        balance: accountSnapshots.balance,
      })
      .from(accountSnapshots)
      .where(
        and(
          eq(accountSnapshots.userId, userId),
          inArray(accountSnapshots.accountId, accountIds),
          lte(accountSnapshots.snapshotDate, endStr)
        )
      )
      .orderBy(accountSnapshots.snapshotDate);

    // Per-account running balance aggregated into a total, keyed by snapshot date
    // Maintain a separate yield balance map excluding stock_option grants
    const balanceByDate = new Map<string, number>();
    const yieldBalanceByDate = new Map<string, number>();
    if (snaps.length > 0) {
      const running: Record<string, number> = {};
      const runningYield: Record<string, number> = {};
      for (const s of snaps) {
        let bal: number;
        try {
          const dec = await decryptField(s.balance, dek);
          bal = parseFloat(dec);
          if (isNaN(bal)) bal = 0;
        } catch {
          bal = 0;
        }
        // Convert to the base currency PER ACCOUNT before summing — each account's
        // balance carries its own FX rate, so converting the total would be wrong.
        const acc = accById.get(s.accountId);
        const converted = convertCurrency(bal, acc?.currency || 'USD', baseCurrency);
        running[s.accountId] = converted;
        if ((acc?.type || '').toLowerCase() !== 'stock_option') {
          runningYield[s.accountId] = converted;
        }
        let total = 0;
        for (const v of Object.values(running)) total += v;
        balanceByDate.set(s.snapshotDate, total);

        let yieldTotal = 0;
        for (const v of Object.values(runningYield)) yieldTotal += v;
        yieldBalanceByDate.set(s.snapshotDate, yieldTotal);
      }
    }

    const sortedDates = [...balanceByDate.keys()].sort();
    /** Latest total balance strictly before `dateStr`, or null if none. */
    const balanceStrictlyBefore = (dateStr: string, sourceMap: Map<string, number> = balanceByDate): number | null => {
      let lo = 0;
      let hi = sortedDates.length - 1;
      let found: string | null = null;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (sortedDates[mid] < dateStr) {
          found = sortedDates[mid];
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      return found ? sourceMap.get(found) ?? null : null;
    };

    const hasSnapshots = sortedDates.length > 0;

    // Month deltas: end-of-month balance − start-of-month balance.
    const months = monthsBetween(startMonth, endMonth);
    const monthHasSnapshot: Record<string, boolean> = {};
    for (const d of sortedDates) {
      const ym = d.slice(0, 7);
      const nextFirst = `${addMonthsClamped(ym, 1)}-01`;
      if (d >= `${ym}-01` && d < nextFirst) monthHasSnapshot[ym] = true;
    }

    const deltas: Record<string, number | null> = {};
    const lastSnapshotDates: Record<string, string | null> = {};
    for (const m of months) {
      if (!monthHasSnapshot[m]) {
        deltas[m] = null;
        lastSnapshotDates[m] = null;
        continue;
      }
      const startBal = balanceStrictlyBefore(`${m}-01`) ?? balanceByDate.get(`${m}-01`) ?? null;
      const nextFirst = `${addMonthsClamped(m, 1)}-01`;
      const endBal = balanceStrictlyBefore(nextFirst);
      // Find latest snapshot date strictly before nextFirst
      let lo = 0;
      let hi = sortedDates.length - 1;
      let found: string | null = null;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (sortedDates[mid] < nextFirst) {
          found = sortedDates[mid];
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      if (startBal === null || endBal === null || found === null) {
        deltas[m] = null;
        lastSnapshotDates[m] = null;
      } else {
        deltas[m] = endBal - startBal;
        lastSnapshotDates[m] = found;
      }
    }

    // 4. Classify + bucket transactions
    const contributions: Record<string, number> = {};
    const withdrawals: Record<string, number> = {};
    const income: Record<string, number> = {};
    const incomeExclOptionsByMonth: Record<string, number> = {};
    const incomeByTaxWrapper: Record<'Taxable' | 'Tax-Deferred' | 'Tax-Free', number> = {
      Taxable: 0,
      'Tax-Deferred': 0,
      'Tax-Free': 0,
    };
    const classified = decryptedTxns
      .map((tx) => {
        const amount = typeof tx.amount === 'string' ? parseFloat(tx.amount) : Number(tx.amount);
        const amt = Number.isFinite(amount) ? amount : 0;
        const type = classifyTransaction(tx.description, tx.payee, amt, tx.memo ?? null);
        const acc = accById.get(tx.accountId);
        // Convert to the base currency so buckets and the returned list are
        // all in one currency (sign is preserved by conversion).
        const baseAmt = round2(convertCurrency(amt, acc?.currency || 'USD', baseCurrency));
        const rec = {
          id: tx.id,
          date: String(tx.date),
          amount: baseAmt,
          currency: acc?.currency || 'USD',
          description: tx.description,
          payee: tx.payee,
          pending: !!tx.pending,
          accountId: tx.accountId,
          externalId: tx.externalId,
          accountName: acc?.name ?? 'Investment Account',
          institutionName: acc?.institution ?? 'Brokerage',
          type,
        };

        const bucket = bucketCashFlow(type, baseAmt);
        const ym = yearMonthOf(rec.date);
        if (bucket) {
          if (bucket.bucket === 'income') {
            income[ym] = round2((income[ym] ?? 0) + baseAmt);
            if ((acc?.type || '').toLowerCase() !== 'stock_option') {
              incomeExclOptionsByMonth[ym] = round2((incomeExclOptionsByMonth[ym] ?? 0) + baseAmt);
            }
            const wrapper = getInvestmentTaxWrapper(acc?.type);
            incomeByTaxWrapper[wrapper] = round2(incomeByTaxWrapper[wrapper] + baseAmt);
          } else if (bucket.bucket === 'contributions') {
            contributions[ym] = round2((contributions[ym] ?? 0) + bucket.mag);
          } else {
            withdrawals[ym] = round2((withdrawals[ym] ?? 0) + bucket.mag);
          }
        }
        return rec;
      });

    // 5. Assemble monthly series + summary
    const monthly = buildMonthlyFlows(months, { contributions, withdrawals, income, deltas, lastSnapshotDates });
    const withDeltas = monthly.filter((m) => m.delta !== null);

    const sum = (fn: (m: (typeof monthly)[number]) => number) => round2(monthly.reduce((s, m) => s + fn(m), 0));
    const contributionsTotal = sum((m) => m.contributions);
    const withdrawalsTotal = sum((m) => m.withdrawals);
    const incomeTotal = sum((m) => m.income);
    const growthTotal = sum((m) => m.growth);
    const lossesTotal = sum((m) => m.losses);
    const netTotal = round2(contributionsTotal - withdrawalsTotal + incomeTotal + growthTotal - lossesTotal);

    // TTM income yield over completed months (>= 12 completed months, excluding current month and stock_option accounts)
    let annualizedIncomePct: number | null = null;
    const completedWithDeltas = withDeltas.filter((m) => m.month < currentTzMonth);
    if (completedWithDeltas.length >= 12) {
      const ttmMonths = completedWithDeltas.slice(-12);
      let startSum = 0;
      let startCount = 0;
      for (const m of ttmMonths) {
        const sb = balanceStrictlyBefore(`${m.month}-01`, yieldBalanceByDate)
          ?? yieldBalanceByDate.get(`${m.month}-01`)
          ?? null;
        if (sb !== null) {
          startSum += sb;
          startCount++;
        }
      }
      const ttmIncome = round2(ttmMonths.reduce((s, m) => s + (incomeExclOptionsByMonth[m.month] ?? 0), 0));
      const meanStart = startCount > 0 ? startSum / startCount : 0;
      if (meanStart > 0 && startCount === ttmMonths.length) {
        annualizedIncomePct = round2((ttmIncome / meanStart) * 100);
      }
    }

    const reinvested = round2(
      classified.filter((t) => t.type === 'reinvestment').reduce((s, t) => s + Math.abs(t.amount), 0)
    );

    // Top income sources (dividends + interest) payee by payee.
    const incomeByPayee = new Map<string, number>();
    for (const t of classified) {
      if ((t.type === 'dividend' || t.type === 'interest') && t.amount > 0) {
        const key = (t.payee ?? 'Unknown payee').trim();
        incomeByPayee.set(key, round2((incomeByPayee.get(key) ?? 0) + t.amount));
      }
    }
    const topIncomeSources = [...incomeByPayee.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([payee, total]) => ({ payee, total }));

    const summary = {
      contributions: contributionsTotal,
      withdrawals: withdrawalsTotal,
      income: incomeTotal,
      growth: growthTotal,
      losses: lossesTotal,
      net: netTotal,
      annualizedIncomePct,
      reinvested,
      incomeByTaxWrapper,
      topIncomeSources,
      monthCount: months.length,
      monthsWithSnapshots: withDeltas.length,
    };

    return NextResponse.json({
      months: monthly,
      summary,
      start: startStr,
      end: endStr, // exclusive (1st of the month after the range)
      transactions: classified,
      hasSnapshots,
      baseCurrency,
      allCapped,
    });
  } catch (error) {
    logger.error(`${LOG_TAG} Error fetching investment income`, {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'internal_error', message: 'Failed to fetch investment income' },
      { status: 500 }
    );
  }
}
