import { getDb, getPool } from '@/lib/db';
import { accountSnapshots, transactions, accounts, netWorthSnapshots, userSettings, holdingSnapshots } from '@/lib/db/schema';
import { eq, and, lt, lte, gte, asc, desc, isNull, sql, inArray } from 'drizzle-orm';
import { decryptField, encryptField, encryptRow, decryptRows } from '@/lib/crypto';
import { isLiabilityAccount, isInvestmentAccount, computeNetWorthTotals, computeCategoryBreakdown } from '@/lib/utils/account-scope';
import { logger } from '@/lib/logger';
import { getAccountCurrentBalance } from './asset-estimator';
import { isConstantPriceTicker, resolvePriceSourceTicker } from '@/lib/utils/ticker-mappings';
import { roundToCents as formatRoundToCents } from '@/lib/utils/format';
import { generateInvestmentMarketSnapshots } from './account-history/investment-market-snapshots';

const LOG_TAG = '[account-history]';

import { EXCHANGE_RATES, convertCurrency } from '@/lib/constants/currency-rates';
export { EXCHANGE_RATES, convertCurrency };

/**
 * Re-export of the canonical `roundToCents` from @/lib/utils/format.
 * Kept as a delegation so existing importers keep working; new code
 * should import from @/lib/utils/format directly.
 */
export function roundToCents(value: number): number {
  return formatRoundToCents(value);
}

import { formatToCents, toMoneyString } from '@/lib/utils/format';

/**
 * @deprecated CC-05: Moved to `@/lib/utils/format`. Import directly from `@/lib/utils/format`.
 */
export { formatToCents, toMoneyString };


async function getLatestRealSnapshot(
  accountId: string,
  userId: string,
  onOrBeforeDate: string,
  dek?: Uint8Array
): Promise<{ date: string; balance: string } | null> {
  const [snapshot] = await getDb()
    .select({
      date: accountSnapshots.snapshotDate,
      balance: accountSnapshots.balance,
    })
    .from(accountSnapshots)
    .where(
      and(
        eq(accountSnapshots.accountId, accountId),
        eq(accountSnapshots.userId, userId),
        lte(accountSnapshots.snapshotDate, onOrBeforeDate),
        eq(accountSnapshots.isSynthetic, false)
      )
    )
    .orderBy(desc(accountSnapshots.snapshotDate))
    .limit(1);

  if (!snapshot) return null;

  // Decrypt balance if DEK is available (encrypted snapshots store JSON {ct, iv})
  let balanceStr = String(snapshot.balance);
  if (dek) {
    try {
      const decrypted = await decryptField(snapshot.balance, dek);
      // Only use decrypted value if it's non-empty (decryptField returns '' on failure)
      if (decrypted) balanceStr = decrypted;
      // If decryption returned empty and raw value looks like JSON, default to 0
      else if (balanceStr.startsWith('{')) balanceStr = '0';
    } catch (err) {
      // Fallback: keep raw value if decryption fails
      logger.warn(`${LOG_TAG} Failed to decrypt real snapshot balance`, {
        accountId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { date: String(snapshot.date), balance: balanceStr };
}

/**
 * Fetch the earliest transaction date for an account.
 */
export async function getEarliestTransactionDate(
  accountId: string
): Promise<string | null> {
  const [tx] = await getDb()
    .select({ date: transactions.date })
    .from(transactions)
    .where(and(eq(transactions.accountId, accountId), eq(transactions.deleted, false), isNull(transactions.parentId)))
    .orderBy(asc(transactions.date))
    .limit(1);

  return tx ? String(tx.date) : null;
}

/**
 * Determine the earliest date we have any historical data for an account
 * (earliest transaction date, earliest real snapshot date, or loan origination/purchase date).
 */
export async function getAccountEarliestCalculationDate(
  accountId: string,
  userId: string,
  metadata?: string | Record<string, unknown> | null,
  dek?: Uint8Array
): Promise<string> {
  const db = getDb();
  
  // 1. Get earliest transaction date
  const earliestTx = await getEarliestTransactionDate(accountId);

  // 2. Get earliest real snapshot date
  const [earliestReal] = await db
    .select({ date: accountSnapshots.snapshotDate })
    .from(accountSnapshots)
    .where(
      and(
        eq(accountSnapshots.accountId, accountId),
        eq(accountSnapshots.userId, userId),
        eq(accountSnapshots.isSynthetic, false)
      )
    )
    .orderBy(asc(accountSnapshots.snapshotDate))
    .limit(1);
  const earliestRealDate = earliestReal ? String(earliestReal.date) : null;

  // 3. Get purchase/origination date from metadata (supports already-parsed object or encrypted string)
  let originationDate: string | null = null;
  if (metadata) {
    try {
      let meta: Record<string, unknown> | null = null;
      if (typeof metadata === 'object') {
        meta = metadata;
      } else {
        const decryptedMeta = dek ? await decryptField(metadata, dek) : metadata;
        if (decryptedMeta) {
          meta = JSON.parse(decryptedMeta) as Record<string, unknown>;
        }
      }
      if (meta) {
        const pDate = meta.purchaseDate || meta.loanOriginationDate || meta.originalLoanDate;
        if (pDate) originationDate = String(pDate);
      }
    } catch {}
  }

  const earliest = [earliestTx, earliestRealDate, originationDate]
    .filter((d): d is string => !!d)
    .sort()[0];

  // Default fallback if no dates found is today's date
  return earliest || new Date().toISOString().split('T')[0];
}

async function getPostedTransactions(
  accountId: string,
  fromDate: string,
  toDate: string
): Promise<
  Array<{
    date: string;
    postedDate: string | null;
    amount: string;
    description: string;
    payee: string | null;
  }>
> {
  return getDb()
    .select({
      date: transactions.date,
      postedDate: transactions.postedDate,
      amount: transactions.amount,
      description: transactions.description,
      payee: transactions.payee,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.accountId, accountId),
        gte(transactions.date, fromDate),
        lte(transactions.date, toDate),
        eq(transactions.pending, false),
        eq(transactions.deleted, false),
        isNull(transactions.parentId)
      )
    )
    .orderBy(asc(transactions.date));
}

/**
 * Generate synthetic (calculated) account snapshots for an account between two dates.
 *
 * Logic:
 * 1. Find the latest real (non-synthetic) snapshot on or before `fromDate`.
 *    - If found, use its balance as the starting point.
 *    - If not found, use the earliest transaction date and assume balance = 0 before that.
 * 2. Fetch all posted transactions from `fromDate` to `toDate`.
 * 3. For each day in the range, if no real snapshot exists, calculate the balance
 *    by applying transactions up to and including that day.
 * 4. Insert synthetic snapshots with `is_synthetic = true`.
 *    Real snapshots (upserted later) will overwrite synthetic ones via onConflictDoUpdate.
 */
/**
 * Retroactively clean up any transient zero-balance snapshots before recalculation.
 * Deletes real snapshots that have balance of 0 if they represent a brief dropout
 * (i.e. surrounded by non-zero balances within 5 days).
 */
const ZERO_CLEANUP_SKIP_TYPES = new Set([
  'credit', 'checking', 'savings', 'cash', 'hsachecking', 'loan', 'heloc', 'personal_loan', 'autoloan', 'studentloan', 'otherloan',
]);

export async function cleanupTransientZeroSnapshots(
  accountId: string,
  userId: string,
  dek?: Uint8Array,
  accountType?: string
) {
  if (accountType && ZERO_CLEANUP_SKIP_TYPES.has(accountType.toLowerCase())) {
    return;
  }
  const db = getDb();
  
  const realSnapshots = await db
    .select({
      id: accountSnapshots.id,
      snapshotDate: accountSnapshots.snapshotDate,
      balance: accountSnapshots.balance,
      isImported: accountSnapshots.isImported,
    })
    .from(accountSnapshots)
    .where(
      and(
        eq(accountSnapshots.accountId, accountId),
        eq(accountSnapshots.userId, userId),
        eq(accountSnapshots.isSynthetic, false)
      )
    )
    .orderBy(asc(accountSnapshots.snapshotDate));

  if (realSnapshots.length < 3) return;

  const decryptedSnaps = await Promise.all(
    realSnapshots.map(async (s) => {
      let balanceStr = String(s.balance);
      if (dek) {
        try {
          const decrypted = await decryptField(s.balance, dek);
          if (decrypted) balanceStr = decrypted;
        } catch (err) {
          // Ignore
        }
      }
      return { 
        id: s.id, 
        date: s.snapshotDate, 
        balance: parseFloat(balanceStr) || 0,
        isImported: s.isImported,
      };
    })
  );

  const idsToDelete: string[] = [];

  for (let i = 0; i < decryptedSnaps.length; i++) {
    const current = decryptedSnaps[i];
    
    // Explicitly preserve user-imported CSV snapshot records
    if (current.isImported) {
      continue;
    }

    if (current.balance === 0) {
      let prevIdx = i - 1;
      while (prevIdx >= 0 && decryptedSnaps[prevIdx].balance === 0) {
        prevIdx--;
      }
      
      let nextIdx = i + 1;
      while (nextIdx < decryptedSnaps.length && decryptedSnaps[nextIdx].balance === 0) {
        nextIdx++;
      }

      if (prevIdx >= 0 && nextIdx < decryptedSnaps.length) {
        const prev = decryptedSnaps[prevIdx];
        const next = decryptedSnaps[nextIdx];
        
        const prevDate = new Date(prev.date + 'T00:00:00Z');
        const nextDate = new Date(next.date + 'T00:00:00Z');
        const diffDays = (nextDate.getTime() - prevDate.getTime()) / (1000 * 60 * 60 * 24);

        // Only remove brief <= 5 day dropouts surrounded by non-zero balances
        if (diffDays <= 5) {
          idsToDelete.push(current.id);
        }
      }
    }
  }

  if (idsToDelete.length > 0) {
    logger.info(`${LOG_TAG} Deleting transient zero-balance snapshots for account ${accountId}`, {
      count: idsToDelete.length,
      dates: decryptedSnaps.filter(s => idsToDelete.includes(s.id)).map(s => s.date),
    });
    await db
      .delete(accountSnapshots)
      .where(
        and(
          eq(accountSnapshots.accountId, accountId),
          eq(accountSnapshots.userId, userId),
          inArray(accountSnapshots.id, idsToDelete)
        )
      );
  }
}

export async function generateHistoricalAccountSnapshots(
  accountId: string,
  userId: string,
  fromDate: string,
  toDate: string,
  dek?: Uint8Array,
  watermarkDate?: string
): Promise<{ syntheticCount: number; skippedRealCount: number }> {
  const startedAt = Date.now();

  // Fetch account to see if it is a mortgage or investment
  const [account] = await getDb()
    .select({
      externalId: accounts.externalId,
      type: accounts.type,
      metadata: accounts.metadata,
    })
    .from(accounts)
    .where(
      and(
        eq(accounts.id, accountId),
        eq(accounts.userId, userId)
      )
    )
    .limit(1);

  // Retroactively clean up transient zero-balance snapshots before recalculation
  await cleanupTransientZeroSnapshots(accountId, userId, dek, account?.type);

  const [settings] = await getDb()
    .select({ 
      showSyntheticData: userSettings.showSyntheticData,
      useMarketDataForSnapshots: userSettings.useMarketDataForSnapshots,
    })
    .from(userSettings)
    .where(eq(userSettings.userId, userId))
    .limit(1);
  
  const showSynthetic = settings?.showSyntheticData as Record<string, boolean> | null;
  const isInvestment = account?.type && isInvestmentAccount(account.type);
  let ignoreSettlementTransactions = false;

  if (isInvestment) {
    ignoreSettlementTransactions = true; // Automatically ignore same-day opposite transactions for investment accounts by default
    const isInvestmentsEnabled = showSynthetic?.global !== false && showSynthetic?.investments !== false;
    const useMarketData = settings?.useMarketDataForSnapshots === true;

    if (!isInvestmentsEnabled) {
      // Delete any existing synthetic snapshots for this account
      await getDb()
        .delete(accountSnapshots)
        .where(
          and(
            eq(accountSnapshots.accountId, accountId),
            eq(accountSnapshots.userId, userId),
            eq(accountSnapshots.isSynthetic, true)
          )
        );
      logger.debug(`${LOG_TAG} Skipping historical snapshot generation for investment account (disabled in settings)`, { accountId });
      return { syntheticCount: 0, skippedRealCount: 0 };
    }

    if (useMarketData) {
      const marketCount = await generateInvestmentMarketSnapshots(accountId, userId, fromDate, toDate, dek);
      if (marketCount !== null) {
        return { syntheticCount: marketCount, skippedRealCount: 0 };
      }
    }

    if (account.metadata) {
      try {
        const decryptedMeta = dek ? await decryptField(account.metadata, dek) : account.metadata;
        if (decryptedMeta) {
          const meta = JSON.parse(decryptedMeta);
          if (typeof meta.ignoreSettlementTransactions === 'boolean') {
            ignoreSettlementTransactions = meta.ignoreSettlementTransactions;
          }
        }
      } catch (err) {
        logger.warn(`${LOG_TAG} Failed to decrypt metadata for investment account`, { accountId, err });
      }
    }
  } else {
    // Check if netWorth (standard accounts) synthetic data toggle is enabled
    const isNetWorthEnabled = showSynthetic?.global !== false && showSynthetic?.netWorth !== false;

    if (!isNetWorthEnabled) {
      // Delete any existing synthetic snapshots for this account
      await getDb()
        .delete(accountSnapshots)
        .where(
          and(
            eq(accountSnapshots.accountId, accountId),
            eq(accountSnapshots.userId, userId),
            eq(accountSnapshots.isSynthetic, true)
          )
        );
      logger.debug(`${LOG_TAG} Skipping historical snapshot generation for standard account (disabled in settings)`, { accountId });
      return { syntheticCount: 0, skippedRealCount: 0 };
    }
  }

  const isAccountImported = account?.externalId?.startsWith('imported-') ?? false;

  // Let's get the mortgage metadata if applicable
  let isMortgage = false;
  let interestRate = 0;
  let escrowAmount = 0;
  let expectedPayment = 0;
  let endEventDateStr: string | undefined = undefined;

  if (account?.type === 'mortgage' && account.metadata) {
    try {
      const decryptedMeta = dek ? await decryptField(account.metadata, dek) : account.metadata;
      if (decryptedMeta) {
        const meta = JSON.parse(decryptedMeta);
        interestRate = parseFloat(meta.interestRate) || 0;
        escrowAmount = parseFloat(meta.escrow) || parseFloat(meta.escrowAmount) || 0;
        const monthlyPayment = parseFloat(meta.monthlyPayment) || 0;
        expectedPayment = monthlyPayment + escrowAmount;
        isMortgage = true;

        const status = meta.mortgageStatus as string | undefined;
        endEventDateStr = status === 'paid_off' ? (meta.payoffDate as string | undefined) : (status === 'refinanced' ? (meta.refinanceDate as string | undefined) : undefined);
      }
    } catch (err) {
      logger.warn(`${LOG_TAG} Failed to decrypt metadata for mortgage account`, { accountId, err });
    }
  }

  // Extract loan origination metadata for non-mortgage liability accounts (studentloan, loan, autoloan, otherloan)
  let loanOriginationAmount: number | undefined;
  let loanOriginationDate: string | undefined;
  if (account?.type && isLiabilityAccount(account.type) && account.type !== 'mortgage' && account.metadata) {
    try {
      const decryptedMeta = dek ? await decryptField(account.metadata, dek) : account.metadata;
      if (decryptedMeta) {
        const meta = JSON.parse(decryptedMeta);
        const rawAmount = meta.originalLoanAmount;
        if (rawAmount) {
          const parsed = parseFloat(rawAmount);
          if (!isNaN(parsed) && parsed > 0) {
            loanOriginationAmount = parsed;
            loanOriginationDate = meta.purchaseDate as string | undefined;
          }
        }
      }
    } catch (err) {
      logger.warn(`${LOG_TAG} Failed to decrypt metadata for loan account`, { accountId, err });
    }
  }

  const calculationToDate = endEventDateStr && endEventDateStr < toDate ? endEventDateStr : toDate;

  // 1. Fetch all real snapshots for this account
  const realSnapshots = await getDb()
    .select({
      date: accountSnapshots.snapshotDate,
      balance: accountSnapshots.balance,
    })
    .from(accountSnapshots)
    .where(
      and(
        eq(accountSnapshots.accountId, accountId),
        eq(accountSnapshots.userId, userId),
        eq(accountSnapshots.isSynthetic, false)
      )
    )
    .orderBy(asc(accountSnapshots.snapshotDate));

  // Decrypt real snapshot balances
  const decryptedRealSnapshots = await Promise.all(
    realSnapshots.map(async (s) => {
      let balanceStr = String(s.balance);
      if (dek) {
        try {
          const decrypted = await decryptField(s.balance, dek);
          if (decrypted) balanceStr = decrypted;
          else if (balanceStr.startsWith('{')) balanceStr = '0';
        } catch (err) {
          // Keep raw value
          logger.warn(`${LOG_TAG} Failed to decrypt historical real snapshot balance`, {
            accountId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return { date: String(s.date), balance: balanceStr };
    })
  );

  const realByDate = new Map<string, number>();
  for (const r of decryptedRealSnapshots) {
    const parsed = parseFloat(r.balance);
    if (!isNaN(parsed)) {
      realByDate.set(r.date, parsed);
    }
  }

  // Check if we can use a watermarked anchor snapshot
  let anchorDate: string | null = null;
  let anchorBalance = 0;
  let hasAnchor = false;

  if (watermarkDate) {
    // Find the latest snapshot (real or synthetic) strictly before watermarkDate
    const [latestSnap] = await getDb()
      .select({
        snapshotDate: accountSnapshots.snapshotDate,
        balance: accountSnapshots.balance,
      })
      .from(accountSnapshots)
      .where(
        and(
          eq(accountSnapshots.accountId, accountId),
          eq(accountSnapshots.userId, userId),
          lt(accountSnapshots.snapshotDate, watermarkDate)
        )
      )
      .orderBy(desc(accountSnapshots.snapshotDate))
      .limit(1);

    if (latestSnap) {
      anchorDate = latestSnap.snapshotDate;
      const decrypted = dek ? await decryptField(latestSnap.balance, dek) : latestSnap.balance;
      anchorBalance = parseFloat(decrypted) || 0;
      hasAnchor = true;
      logger.debug(`${LOG_TAG} Found anchor snapshot for watermarking`, { accountId, date: anchorDate, balance: anchorBalance });
    }
  }

  const balanceByDate = new Map<string, number>();
  let effectiveFromDate: string;
  let effectiveToDate: string;

  if (hasAnchor && anchorDate) {
    effectiveFromDate = anchorDate;
    effectiveToDate = calculationToDate;
    balanceByDate.set(anchorDate, anchorBalance);

    // Delete existing synthetic snapshots from anchorDate onwards
    await getDb()
      .delete(accountSnapshots)
      .where(
        and(
          eq(accountSnapshots.accountId, accountId),
          eq(accountSnapshots.userId, userId),
          eq(accountSnapshots.isSynthetic, true),
          gte(accountSnapshots.snapshotDate, anchorDate)
        )
      );
  } else {
    // Fall back to full history calculation
    // 2. Fetch the earliest transaction date
    const earliestTxDate = await getEarliestTransactionDate(accountId);

    // 3. Determine the earliest date we have any data (real snapshot or transaction)
    const firstReal = decryptedRealSnapshots[0];
    const firstRealDate = firstReal ? firstReal.date : null;

    const calculationStartDate = [earliestTxDate, firstRealDate, loanOriginationDate]
      .filter((d): d is string => !!d)
      .sort()[0];

    // Delete existing synthetic snapshots from fromDate onwards
    await getDb()
      .delete(accountSnapshots)
      .where(
        and(
          eq(accountSnapshots.accountId, accountId),
          eq(accountSnapshots.userId, userId),
          eq(accountSnapshots.isSynthetic, true),
          gte(accountSnapshots.snapshotDate, fromDate)
        )
      );

    if (!calculationStartDate || calculationStartDate > calculationToDate) {
      logger.debug(`${LOG_TAG} No data within range to backfill for account`, { accountId, from: fromDate, to: calculationToDate });
      return { syntheticCount: 0, skippedRealCount: 0 };
    }

    effectiveFromDate = calculationStartDate;
    effectiveToDate = firstRealDate && firstRealDate > calculationToDate ? firstRealDate : calculationToDate;
  }

  const INTERNAL_INVESTMENT_REGEX = /sweep|reinvestment|reinvest|dividend|capital gain|money market|settlement fund|\b(?:buy|sell)\b|investment buy/i;

  // 4. Fetch posted transactions in the range [effectiveFromDate, effectiveToDate]
  const txs = await getPostedTransactions(accountId, effectiveFromDate, effectiveToDate);

  const txsByDate = new Map<string, Array<{ amount: number; description: string }>>();
  for (const tx of txs) {
    const txDate = tx.date;
    let amountStr = tx.amount;
    if (dek) {
      try {
        const decrypted = await decryptField(tx.amount, dek);
        if (decrypted) amountStr = decrypted;
      } catch (err) {
        logger.warn(`${LOG_TAG} Failed to decrypt transaction amount for snapshot calculations`, {
          accountId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    const amount = parseFloat(amountStr);
    if (!Number.isFinite(amount)) continue;

    let descriptionStr = '';
    if (tx.description) {
      try {
        descriptionStr = dek ? await decryptField(tx.description, dek) : tx.description;
      } catch (err) {
        // ignore
      }
    }

    let payeeStr = '';
    if (tx.payee) {
      try {
        payeeStr = dek ? await decryptField(tx.payee, dek) : tx.payee;
      } catch (err) {
        // ignore
      }
    }

    if (isInvestment) {
      const isInternal = INTERNAL_INVESTMENT_REGEX.test(descriptionStr) || INTERNAL_INVESTMENT_REGEX.test(payeeStr);
      if (isInternal) {
        continue;
      }
    }

    if (!txsByDate.has(txDate)) {
      txsByDate.set(txDate, []);
    }
    txsByDate.get(txDate)!.push({ amount, description: descriptionStr });
  }

  if (ignoreSettlementTransactions) {
    for (const [dateStr, dayTxs] of txsByDate.entries()) {
      const ignoredIndexes = new Set<number>();
      for (let i = 0; i < dayTxs.length; i++) {
        if (ignoredIndexes.has(i)) continue;
        const txA = dayTxs[i];
        if (txA.amount > 0) {
          const targetAmount = -txA.amount;
          for (let j = 0; j < dayTxs.length; j++) {
            if (i === j || ignoredIndexes.has(j)) continue;
            const txB = dayTxs[j];
            if (Math.abs(txB.amount - targetAmount) < 0.005) {
              ignoredIndexes.add(j);
              break;
            }
          }
        }
      }
      if (ignoredIndexes.size > 0) {
        txsByDate.set(
          dateStr,
          dayTxs.filter((_, idx) => !ignoredIndexes.has(idx))
        );
      }
    }
  }

  let liabilityIsPositive = false;
  if (account?.type && isLiabilityAccount(account.type)) {
    let refBalance = 0;
    if (hasAnchor && anchorBalance !== 0) {
      refBalance = anchorBalance;
    } else {
      const firstNonZeroReal = decryptedRealSnapshots.find(r => parseFloat(r.balance) !== 0);
      if (firstNonZeroReal) {
        refBalance = parseFloat(firstNonZeroReal.balance);
      } else if (loanOriginationAmount !== undefined && loanOriginationAmount !== 0) {
        refBalance = loanOriginationAmount;
      } else {
        const [accDetail] = await getDb()
          .select({ balance: accounts.balance })
          .from(accounts)
          .where(eq(accounts.id, accountId))
          .limit(1);
        if (accDetail) {
          const decrypted = dek ? await decryptField(accDetail.balance, dek) : accDetail.balance;
          refBalance = parseFloat(decrypted) || 0;
        }
      }
    }
    liabilityIsPositive = refBalance >= 0;
  }

  const getDailyChange = (dateStr: string, currentBal: number): number => {
    const dayTxs = txsByDate.get(dateStr);
    if (!dayTxs || dayTxs.length === 0) return 0;

    let netChange = 0;
    for (const tx of dayTxs) {
      if (isMortgage) {
        const descLower = tx.description.toLowerCase();
        const absTxAmt = Math.abs(tx.amount);
        let isPymt = descLower.includes('monthly payment') || descLower.includes('mortgage payment') || descLower.includes('mortgage pymt');
        if (!isPymt && expectedPayment > 0) {
          const ratio = absTxAmt / expectedPayment;
          if (ratio > 0.85 && ratio < 1.15 && !descLower.includes('additional') && !descLower.includes('extra') && !descLower.includes('payoff')) {
            isPymt = true;
          }
        }

        if (isPymt) {
          const monthlyRate = interestRate / 100 / 12;
          const interest = Math.abs(currentBal) * monthlyRate;
          const principalReduction = absTxAmt - interest - escrowAmount;
          netChange += principalReduction;
        } else {
          netChange += tx.amount;
        }
      } else {
        netChange += tx.amount;
      }
    }
    return roundToCents(netChange);
  };

  // Perform daily snapshot balance computation
  if (hasAnchor && anchorDate) {
    // Only forward pass needed starting from anchorBalance at anchorDate
    let current = new Date(anchorDate + 'T00:00:00Z');
    const endLimit = new Date(calculationToDate + 'T00:00:00Z');
    let runningBalance = roundToCents(anchorBalance);

    while (current < endLimit) {
      current.setUTCDate(current.getUTCDate() + 1);
      const dateStr = current.toISOString().split('T')[0];

      const realBal = realByDate.get(dateStr);
      if (realBal !== undefined) {
        runningBalance = roundToCents(realBal);
      } else {
        const dailyChange = getDailyChange(dateStr, runningBalance);
        if (liabilityIsPositive) {
          runningBalance -= dailyChange;
        } else {
          runningBalance += dailyChange;
        }
        runningBalance = roundToCents(runningBalance);
      }
      balanceByDate.set(dateStr, runningBalance);
    }
  } else {
    // Original two-pass logic or fallback for full history calculation
    const earliestTxDate = await getEarliestTransactionDate(accountId);
    const firstReal = decryptedRealSnapshots[0];
    const firstRealDate = firstReal ? firstReal.date : null;

    if (firstRealDate && firstReal) {
      const firstRealBalance = parseFloat(firstReal.balance);
      const anchorVal = isNaN(firstRealBalance) ? 0 : roundToCents(firstRealBalance);
      balanceByDate.set(firstRealDate, anchorVal);

      // Backward Pass
      let current = new Date(firstRealDate + 'T00:00:00Z');
      const startLimit = new Date(effectiveFromDate + 'T00:00:00Z');
      let runningBalance = anchorVal;

      while (current > startLimit) {
        const dateStr = current.toISOString().split('T')[0];
        if (isMortgage) {
          const dayTxs = txsByDate.get(dateStr) || [];
          const monthlyRate = interestRate / 100 / 12;
          for (const tx of dayTxs) {
            const descLower = tx.description.toLowerCase();
            const absTxAmt = Math.abs(tx.amount);
            let isPymt = descLower.includes('monthly payment') || descLower.includes('mortgage payment') || descLower.includes('mortgage pymt');
            if (!isPymt && expectedPayment > 0) {
              const ratio = absTxAmt / expectedPayment;
              if (ratio > 0.85 && ratio < 1.15 && !descLower.includes('additional') && !descLower.includes('extra') && !descLower.includes('payoff')) {
                isPymt = true;
              }
            }
            if (isPymt && monthlyRate < 1) {
              // Exact inverse of B_t = B_{t-1} * (1 + r) - (P - E) => B_{t-1} = (B_t + P - E) / (1 + r)
              const absBefore = (Math.abs(runningBalance) + absTxAmt - escrowAmount) / (1 + monthlyRate);
              runningBalance = liabilityIsPositive ? absBefore : -absBefore;
            } else {
              if (liabilityIsPositive) {
                runningBalance += tx.amount;
              } else {
                runningBalance -= tx.amount;
              }
            }
          }
        } else {
          const dailyChange = getDailyChange(dateStr, runningBalance);
          if (liabilityIsPositive) {
            runningBalance += dailyChange;
          } else {
            runningBalance -= dailyChange;
          }
        }
        runningBalance = roundToCents(runningBalance);

        current.setUTCDate(current.getUTCDate() - 1);
        const prevDateStr = current.toISOString().split('T')[0];
        balanceByDate.set(prevDateStr, runningBalance);
      }

      // Forward Pass
      current = new Date(firstRealDate + 'T00:00:00Z');
      const endLimit = new Date(calculationToDate + 'T00:00:00Z');
      runningBalance = anchorVal;

      while (current < endLimit) {
        current.setUTCDate(current.getUTCDate() + 1);
        const dateStr = current.toISOString().split('T')[0];

        const realBal = realByDate.get(dateStr);
        if (realBal !== undefined) {
          runningBalance = roundToCents(realBal);
        } else {
          const dailyChange = getDailyChange(dateStr, runningBalance);
          if (liabilityIsPositive) {
            runningBalance -= dailyChange;
          } else {
            runningBalance += dailyChange;
          }
          runningBalance = roundToCents(runningBalance);
        }
        balanceByDate.set(dateStr, runningBalance);
      }
    } else if (earliestTxDate) {
      // Determine starting balance: use loan origination amount if available
      const startingBalance = roundToCents(
        (loanOriginationAmount !== undefined && loanOriginationDate !== undefined && loanOriginationDate <= earliestTxDate)
          ? loanOriginationAmount
          : (loanOriginationAmount !== undefined ? loanOriginationAmount : 0)
      );

      // If anchored from loan origination data, pre-fill dates from origination to earliestTxDate
      if (loanOriginationAmount !== undefined && loanOriginationDate !== undefined && loanOriginationDate < earliestTxDate) {
        let fillDate = new Date(loanOriginationDate + 'T00:00:00Z');
        const txStartDate = new Date(earliestTxDate + 'T00:00:00Z');
        while (fillDate < txStartDate) {
          balanceByDate.set(fillDate.toISOString().split('T')[0], startingBalance);
          fillDate.setUTCDate(fillDate.getUTCDate() + 1);
        }
      }

      let current = new Date(earliestTxDate + 'T00:00:00Z');
      const endLimit = new Date(calculationToDate + 'T00:00:00Z');
      const dailyChange = getDailyChange(earliestTxDate, startingBalance);
      let runningBalance = startingBalance;
      if (liabilityIsPositive) {
        runningBalance -= dailyChange;
      } else {
        runningBalance += dailyChange;
      }
      runningBalance = roundToCents(runningBalance);
      balanceByDate.set(earliestTxDate, runningBalance);

      while (current < endLimit) {
        current.setUTCDate(current.getUTCDate() + 1);
        const dateStr = current.toISOString().split('T')[0];
        const realBal = realByDate.get(dateStr);
        if (realBal !== undefined) {
          runningBalance = roundToCents(realBal);
        } else {
          const nextDailyChange = getDailyChange(dateStr, runningBalance);
          if (liabilityIsPositive) {
            runningBalance -= nextDailyChange;
          } else {
            runningBalance += nextDailyChange;
          }
          runningBalance = roundToCents(runningBalance);
        }
        balanceByDate.set(dateStr, runningBalance);
      }
    }
  }

  // 7. Prepare synthetic snapshots starting from anchorDate or fromDate
  const toInsert: Array<{ userId: string; accountId: string; snapshotDate: string; balance: string; isSynthetic: boolean; isImported: boolean }> = [];
  const insertStartDate = hasAnchor && anchorDate ? anchorDate : (fromDate && fromDate > effectiveFromDate ? fromDate : effectiveFromDate);
  const start = new Date(insertStartDate + 'T00:00:00Z');
  const end = new Date(calculationToDate + 'T00:00:00Z');
  let current = new Date(start);
  let skippedReal = 0;

  while (current <= end) {
    const dateStr = current.toISOString().split('T')[0];
    if (realByDate.has(dateStr)) {
      skippedReal++;
    } else {
      // For investment accounts, only generate synthetic snapshots on dates with transactions
      const hasEvent = !isInvestment || txsByDate.has(dateStr);
      if (hasEvent) {
        const bal = balanceByDate.get(dateStr);
        if (bal !== undefined && !isNaN(bal)) {
          toInsert.push({
            userId,
            accountId,
            snapshotDate: dateStr,
            balance: formatToCents(bal),
            isSynthetic: true,
            isImported: isAccountImported,
          });
        }
      }
    }
    current.setUTCDate(current.getUTCDate() + 1);
  }

  // 8. Batch insert
  const BATCH_SIZE = 100;
  let syntheticCount = 0;
  if (toInsert.length > 0) {
    const pool = getPool();
    for (let i = 0; i < toInsert.length; i += BATCH_SIZE) {
      const chunk = toInsert.slice(i, i + BATCH_SIZE);

      const params: any[] = [];
      const valuePlaceholders: string[] = [];
      let paramIdx = 1;

      for (const row of chunk) {
        const balanceEncrypted = dek ? await encryptField(row.balance, dek) : row.balance;
        params.push(row.userId, row.accountId, row.snapshotDate, balanceEncrypted, row.isSynthetic, row.isImported);
        valuePlaceholders.push(`($${paramIdx}, $${paramIdx + 1}, $${paramIdx + 2}, $${paramIdx + 3}, $${paramIdx + 4}, $${paramIdx + 5})`);
        paramIdx += 6;
      }

      const sqlText = `
        INSERT INTO "account_snapshots" ("user_id", "account_id", "snapshot_date", "balance", "is_synthetic", "is_imported")
        VALUES ${valuePlaceholders.join(', ')}
        ON CONFLICT ("user_id", "account_id", "snapshot_date") 
        DO UPDATE SET "balance" = EXCLUDED.balance, "is_synthetic" = EXCLUDED.is_synthetic, "is_imported" = EXCLUDED.is_imported
        RETURNING "id"
      `;

      try {
        const result = await pool.query(sqlText, params);
        syntheticCount += result.rows.length;
      } catch (err) {
        logger.error(`${LOG_TAG} Batch insert failed`, { error: err instanceof Error ? err.message : String(err), chunkSize: chunk.length });
        throw err;
      }
    }
  }

  logger.debug(`${LOG_TAG} Backfill complete`, {
    accountId,
    range: { from: insertStartDate, to: toDate },
    syntheticCount,
    skippedRealCount: skippedReal,
    durationMs: Date.now() - startedAt,
  });

  return { syntheticCount, skippedRealCount: skippedReal };
}

/**
 * Regenerate the net_worth_snapshots table historically for a user.
 */

export { recalculateNetWorthSnapshots } from "./account-history/net-worth-recalculation";
export { generateInvestmentMarketSnapshots } from "./account-history/investment-market-snapshots";
