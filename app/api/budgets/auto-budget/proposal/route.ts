import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { accounts, budgets, categories, transactions, transactionTags, userSettings } from '@/lib/db/schema';
import { eq, and, or, gte, lt, isNull, isNotNull, min, count, inArray } from 'drizzle-orm';
import { logger } from '@/lib/logger';
import { getSessionDEK } from '@/lib/crypto-context';
import { decryptField } from '@/lib/crypto';
import { ensureCategoryDiscretionaryColumn } from '@/lib/db/seed-categories';
import { isValidYearMonth } from '@/lib/utils/date';
import { isExcludedFromReports } from '@/lib/finance/cash-flow-classify';

export async function POST(request: Request) {
  try {
    const session = await auth();
    const userId = session?.user?.id;
    if (!session?.user || !userId) {
      return NextResponse.json({ error: 'unauthorized', message: 'User is not authenticated' }, { status: 401 });
    }

    let dek: Uint8Array;
    try {
      dek = await getSessionDEK();
    } catch (err) {
      logger.error('Failed to get session DEK for auto-budget proposal', { error: err });
      return NextResponse.json({ error: 'encryption_error', message: 'Encryption session key is unavailable. Please re-authenticate.' }, { status: 500 });
    }

    let body: Record<string, any>;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'invalid_body', message: 'Invalid JSON request body' }, { status: 400 });
    }

    const lookbackMonths = Math.max(1, Math.min(24, parseInt(String(body.lookbackMonths || 3), 10)));
    const calculationMethod = ['average', 'median', 'max'].includes(body.calculationMethod)
      ? body.calculationMethod
      : 'average';
    const bufferPercentage = Math.max(-50, Math.min(100, parseFloat(String(body.bufferPercentage || 0)) || 0));
    const excludeOutliers = body.excludeOutliers === true;
    const excludeVirtualAccounts = body.excludeVirtualAccounts !== false; // checked by default
    const groupSmallCategories = body.groupSmallCategories !== false;
    const parsedSmallThreshold = parseFloat(String(body.smallCategoryThreshold ?? 50));
    const smallCategoryThreshold = Number.isFinite(parsedSmallThreshold) ? Math.max(0, parsedSmallThreshold) : 50;
    const includeIncome = body.includeIncome === true;
    const onlyUnbudgeted = body.onlyUnbudgeted === true;
    const periodType = (body.periodType as string) || 'monthly';
    const periodKey = (body.periodKey as string) || null;

    const periodScale = periodType === 'quarterly' ? 3 : periodType === 'yearly' ? 12 : 1;

    const db = getDb();

    try {
      await ensureCategoryDiscretionaryColumn();
    } catch (e) {
      logger.warn('Failed to ensure category discretionary column', { error: e });
    }

    // 1. Fetch user settings for imported data
    const userSettingsList = await db
      .select()
      .from(userSettings)
      .where(eq(userSettings.userId, userId))
      .limit(1);

    const userSetting = userSettingsList[0];
    const rawShowImported = userSetting?.showImportedData;
    const importSettings = {
      global: true,
      cashFlowProjections: true,
      ...(typeof rawShowImported === 'object' && rawShowImported !== null ? rawShowImported : {}),
    } as Record<string, boolean>;

    const isImportTransactionsEnabled = importSettings.global !== false && importSettings.cashFlowProjections !== false;

    // Fetch accounts to build excluded account IDs set (hidden, excluded from reports/net worth, or virtual accounts)
    const userAccounts = await db
      .select({
        id: accounts.id,
        externalId: accounts.externalId,
        type: accounts.type,
        isHidden: accounts.isHidden,
        isExcludedFromNetWorth: accounts.isExcludedFromNetWorth,
      })
      .from(accounts)
      .where(eq(accounts.userId, userId));

    const BANKING_AND_CREDIT_TYPES = new Set([
      'checking',
      'savings',
      'depository',
      'credit',
      'credit card',
      'creditcard',
      'credit_card',
      'cash',
      'hsachecking',
    ]);

    const excludedAccountIds = new Set<string>();
    for (const a of userAccounts) {
      const typeLower = (a.type || '').toLowerCase();
      const isBankingOrCredit = BANKING_AND_CREDIT_TYPES.has(typeLower);

      if (a.isHidden || a.isExcludedFromNetWorth || !isBankingOrCredit) {
        excludedAccountIds.add(a.id);
      } else if (
        excludeVirtualAccounts &&
        (a.type === 'paystub' || (a.externalId && a.externalId.startsWith('virtual-')))
      ) {
        excludedAccountIds.add(a.id);
      }
    }

    // 2. Determine earliest transaction date across all user transactions
    const [oldestTxRow] = await db
      .select({
        oldestDate: min(transactions.date),
        totalTxCount: count(transactions.id),
      })
      .from(transactions)
      .where(and(eq(transactions.userId, userId), eq(transactions.deleted, false)));

    const oldestRaw: any = oldestTxRow?.oldestDate;
    const oldestTransactionDate = oldestRaw
      ? typeof oldestRaw === 'string'
        ? oldestRaw
        : oldestRaw instanceof Date
        ? oldestRaw.toISOString().split('T')[0]
        : String(oldestRaw)
      : null;

    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth();

    // Lookback operates on completed calendar months to avoid partial month skew
    const completedMonthEnd = new Date(Date.UTC(currentYear, currentMonth, 0));
    const endIso = new Date(Date.UTC(currentYear, currentMonth, 1)).toISOString().split('T')[0];

    const requestedStartDate = new Date(Date.UTC(completedMonthEnd.getUTCFullYear(), completedMonthEnd.getUTCMonth() - lookbackMonths + 1, 1));
    const requestedStartIso = requestedStartDate.toISOString().split('T')[0];

    let actualMonthsAvailable = lookbackMonths;
    let isInsufficientHistory = false;
    let warningMessage: string | null = null;

    if (oldestTransactionDate) {
      const oldestDateObj = new Date(oldestTransactionDate);
      if (!isNaN(oldestDateObj.getTime()) && oldestDateObj > requestedStartDate) {
        isInsufficientHistory = true;
        
        const diffMs = Math.max(0, completedMonthEnd.getTime() - oldestDateObj.getTime());
        const daysAvailable = diffMs / (1000 * 60 * 60 * 24);
        actualMonthsAvailable = Math.max(0.5, Math.round((daysAvailable / 30.4375) * 10) / 10);

        warningMessage = `You requested a ${lookbackMonths}-month lookback, but transaction history is available starting from ${oldestTransactionDate} (~${actualMonthsAvailable} months). Calculations have been normalized to your available history span.`;
      }
    } else {
      isInsufficientHistory = true;
      actualMonthsAvailable = 0;
      warningMessage = 'No historical transaction data found. Proposal generated with default values.';
    }

    // 3. Fetch all active categories for user
    const userCategories = await db
      .select({
        id: categories.id,
        name: categories.name,
        color: categories.color,
        isIncome: categories.isIncome,
        categoryType: categories.categoryType,
        excludeFromReports: categories.excludeFromReports,
        parentId: categories.parentId,
        isDiscretionary: categories.isDiscretionary,
      })
      .from(categories)
      .where(eq(categories.userId, userId));

    const decryptedCategories = await Promise.all(
      userCategories.map(async (c) => ({
        ...c,
        name: c.name ? await decryptField(c.name, dek).catch(() => c.name) : 'Uncategorized',
      }))
    );

    const budgetExclusions = (userSetting?.budgetExclusions as { categoryIds?: string[]; tagIds?: string[] }) || {};
    const excludedCategoryIds = new Set(budgetExclusions.categoryIds || []);
    const excludedTagIds = new Set(budgetExclusions.tagIds || []);

    // Direct-match only: a split group is NOT excluded wholesale when one
    // member carries an excluded tag — only the tagged transaction itself.
    const excludedTransactionIds = new Set<string>();
    if (excludedTagIds.size > 0) {
      const taggedRows = await db
        .select({ transactionId: transactionTags.transactionId })
        .from(transactionTags)
        .where(inArray(transactionTags.tagId, Array.from(excludedTagIds)));
      for (const r of taggedRows) {
        if (r.transactionId) excludedTransactionIds.add(r.transactionId);
      }
    }

    const allCatMap = new Map(decryptedCategories.map((c) => [c.id, c]));
    const validCategories = decryptedCategories.filter(
      (c) => !isExcludedFromReports(c, allCatMap) && c.categoryType !== 'transfer' && c.categoryType !== 'compound' && !excludedCategoryIds.has(c.id)
    );
    const categoryMap = new Map(validCategories.map((c) => [c.id, c]));

    // 4. Fetch existing budgets for period / recurring
    const existingBudgets = await db
      .select({
        id: budgets.id,
        categoryId: budgets.categoryId,
        amount: budgets.amount,
        periodType: budgets.periodType,
        yearMonth: budgets.yearMonth,
      })
      .from(budgets)
      .where(eq(budgets.userId, userId));

    const decryptedExistingBudgets = await Promise.all(
      existingBudgets.map(async (b) => {
        const decryptedAmtStr = await decryptField(b.amount, dek).catch(() => String(b.amount));
        return {
          ...b,
          amount: parseFloat(decryptedAmtStr) || 0,
        };
      })
    );

    const existingBudgetMap = new Map<string, number>();
    for (const b of decryptedExistingBudgets) {
      if (b.periodType === periodType && (b.yearMonth === periodKey || !b.yearMonth)) {
        existingBudgetMap.set(b.categoryId, b.amount);
      }
    }

    // 5. Fetch transactions within lookback period (respecting accountingMonth when set)
    const requestedStartYm = requestedStartIso.slice(0, 7);
    const endYm = endIso.slice(0, 7);
    const txConditions = [
      eq(transactions.userId, userId),
      or(
        and(
          isNotNull(transactions.accountingMonth),
          gte(transactions.accountingMonth, requestedStartYm),
          lt(transactions.accountingMonth, endYm),
        ),
        and(
          isNull(transactions.accountingMonth),
          gte(transactions.date, requestedStartIso),
          lt(transactions.date, endIso),
        ),
      )!,
      eq(transactions.deleted, false),
      eq(transactions.pending, false),
      eq(transactions.ignored, false),
    ];
    if (!isImportTransactionsEnabled) {
      txConditions.push(eq(transactions.isImported, false));
    }

    const txRows = await db
      .select({
        id: transactions.id,
        date: transactions.date,
        accountingMonth: transactions.accountingMonth,
        amount: transactions.amount,
        categoryId: transactions.categoryId,
        description: transactions.description,
        payee: transactions.payee,
        source: transactions.source,
        paystubId: transactions.paystubId,
        accountId: transactions.accountId,
      })
      .from(transactions)
      .where(and(...txConditions));

    // Decrypt amounts & group by category & month (YYYY-MM), plus sample transactions
    const categoryMonthlyTotals = new Map<string, Map<string, number[]>>();
    const categoryTxSamples = new Map<string, Array<{ id: string; date: string; description: string; amount: number; source: string }>>();

    for (const row of txRows) {
      if (!row.categoryId || !categoryMap.has(row.categoryId)) continue;
      if (excludedTransactionIds.has(row.id)) continue;
      
      // Account exclusion check (hidden accounts, accounts excluded from reports/net worth, or virtual accounts)
      if (row.accountId && excludedAccountIds.has(row.accountId)) {
        continue;
      }
      if (excludeVirtualAccounts && (row.source === 'paystub' || row.paystubId)) {
        continue;
      }

      const decryptedAmtStr = await decryptField(row.amount, dek).catch(() => String(row.amount));
      const decryptedAmt = parseFloat(decryptedAmtStr);
      if (isNaN(decryptedAmt)) continue;

      const rawDate: any = row.date;
      const dateStr = typeof rawDate === 'string' ? rawDate : rawDate instanceof Date ? rawDate.toISOString().split('T')[0] : String(rawDate || '');
      if (!dateStr || dateStr.length < 7) continue;

      const ym = isValidYearMonth(row.accountingMonth) ? row.accountingMonth : dateStr.substring(0, 7);
      const cat = categoryMap.get(row.categoryId)!;
      
      const isCompound = cat.categoryType === 'compound';
      if (cat.isIncome && !isCompound && !includeIncome) continue;

      const signedAmount = cat.isIncome ? decryptedAmt : -decryptedAmt;

      if (!categoryMonthlyTotals.has(row.categoryId)) {
        categoryMonthlyTotals.set(row.categoryId, new Map());
      }
      const monthMap = categoryMonthlyTotals.get(row.categoryId)!;
      if (!monthMap.has(ym)) {
        monthMap.set(ym, []);
      }
      monthMap.get(ym)!.push(signedAmount);

      // Collect sample transactions for inspection (up to 15)
      if (!categoryTxSamples.has(row.categoryId)) {
        categoryTxSamples.set(row.categoryId, []);
      }
      const samples = categoryTxSamples.get(row.categoryId)!;
      if (samples.length < 15) {
        const rawDesc = row.description || row.payee || 'Transaction';
        const decryptedDesc = await decryptField(rawDesc, dek).catch(() => rawDesc);
        samples.push({
          id: row.id,
          date: dateStr,
          description: decryptedDesc,
          amount: Math.round(signedAmount * 100) / 100,
          source: row.source || 'bank',
        });
      }
    }

    // 6. Compute proposals per category
    const divisorMonths = Math.max(0.5, actualMonthsAvailable);
    const proposalItems: Array<{
      categoryId: string;
      categoryName: string;
      categoryColor: string;
      isIncome: boolean;
      isDiscretionary: boolean;
      historicalAverage: number;
      historicalMedian: number;
      historicalMax: number;
      proposedAmount: number;
      existingAmount: number | null;
      isSmallCategory: boolean;
      isEverythingElse?: boolean;
      isSelected: boolean;
      sampleTransactions?: Array<{ id: string; date: string; description: string; amount: number; source: string }>;
      groupedCategories?: Array<{
        categoryId: string;
        categoryName: string;
        historicalAverage: number;
        proposedAmount: number;
      }>;
    }> = [];

    const smallCategoriesGroup: Array<{
      categoryId: string;
      categoryName: string;
      historicalAverage: number;
      proposedAmount: number;
    }> = [];

    let totalSmallGroupProposed = 0;
    let totalSmallGroupAvg = 0;
    let totalSmallGroupMedian = 0;
    let totalSmallGroupMax = 0;

    const scaledSmallThreshold = smallCategoryThreshold;

    for (const cat of validCategories) {
      if (cat.isIncome && !includeIncome) continue;
      if (onlyUnbudgeted && existingBudgetMap.has(cat.id)) continue;

      const monthMap = categoryMonthlyTotals.get(cat.id);
      let monthlySumList: number[] = [];

      if (monthMap) {
        for (const [, txAmts] of monthMap.entries()) {
          const netMonth = txAmts.reduce((s, a) => s + a, 0);
          monthlySumList.push(cat.isIncome ? netMonth : Math.max(0, netMonth));
        }
      }

      // Zero-spending categories are NEVER included unless an existing budget was set
      if (monthlySumList.length === 0 && !existingBudgetMap.has(cat.id)) {
        continue;
      }

      // Pad with zero for months in the lookback window that had no spending
      const lookbackMonthCount = Math.max(1, Math.round(divisorMonths));
      const zeroMonthsCount = Math.max(0, lookbackMonthCount - monthlySumList.length);
      const paddedMonthlySums = [...monthlySumList, ...Array(zeroMonthsCount).fill(0)];

      // Outlier exclusion at monthly totals level (robust for small n >= 3)
      let activeMonthlySums = paddedMonthlySums;
      if (excludeOutliers && activeMonthlySums.length >= 3) {
        const calcMedian = (vals: number[]) => {
          if (vals.length === 0) return 0;
          const s = [...vals].sort((a, b) => a - b);
          const m = Math.floor(s.length / 2);
          return s.length % 2 !== 0 ? s[m] : (s[m - 1] + s[m]) / 2;
        };
        let filtered: number[];
        if (activeMonthlySums.length < 5) {
          filtered = activeMonthlySums.filter((val, idx) => {
            const others = activeMonthlySums.filter((_, j) => j !== idx);
            const med = calcMedian(others);
            return med > 0 ? val <= 2.5 * med : val <= 0;
          });
        } else {
          const sortedVals = [...activeMonthlySums].sort((a, b) => a - b);
          const q1 = sortedVals[Math.floor((sortedVals.length - 1) * 0.25)];
          const q3 = sortedVals[Math.floor((sortedVals.length - 1) * 0.75)];
          const iqr = q3 - q1;
          if (iqr > 0) {
            filtered = activeMonthlySums.filter((val) => val <= q3 + 1.5 * iqr && val >= q1 - 1.5 * iqr);
          } else {
            const med = calcMedian(activeMonthlySums);
            filtered = activeMonthlySums.filter((val) => (med > 0 ? val <= 2.5 * med : val <= 0));
          }
        }
        if (filtered.length > 0) {
          activeMonthlySums = filtered;
        }
      }

      const filteredTotal = activeMonthlySums.reduce((s, a) => s + a, 0);
      const monthlyAverage = activeMonthlySums.length > 0 ? filteredTotal / activeMonthlySums.length : 0;

      const sortedMonthly = [...activeMonthlySums].sort((a, b) => a - b);
      let monthlyMedian = 0;
      if (sortedMonthly.length > 0) {
        const mid = Math.floor(sortedMonthly.length / 2);
        monthlyMedian = sortedMonthly.length % 2 !== 0
          ? sortedMonthly[mid]
          : (sortedMonthly[mid - 1] + sortedMonthly[mid]) / 2;
      }

      const monthlyMax = sortedMonthly.length > 0 ? Math.max(...sortedMonthly) : 0;

      // Scale base amounts for target periodType (1 for monthly, 3 for quarterly, 12 for yearly)
      const historicalAverage = Math.round(monthlyAverage * periodScale);
      const historicalMedian = Math.round(monthlyMedian * periodScale);
      const historicalMax = Math.round(monthlyMax * periodScale);

      // Select base figure based on calculationMethod
      let baseAmount = historicalAverage;
      if (calculationMethod === 'median') baseAmount = historicalMedian;
      else if (calculationMethod === 'max') baseAmount = historicalMax;

      // Apply buffer & round to nearest integer dollar
      let calculatedProposed = Math.round(baseAmount * (1 + bufferPercentage / 100));

      if (calculatedProposed === 0 && !existingBudgetMap.has(cat.id)) {
        continue;
      }

      const existingAmt = existingBudgetMap.get(cat.id) ?? null;
      // Group categories whose average spending is <= threshold
      const isSmall = !cat.isIncome && historicalAverage > 0 && historicalAverage <= scaledSmallThreshold;

      if (groupSmallCategories && isSmall) {
        smallCategoriesGroup.push({
          categoryId: cat.id,
          categoryName: cat.name,
          historicalAverage,
          proposedAmount: calculatedProposed,
        });
        totalSmallGroupProposed += calculatedProposed;
        totalSmallGroupAvg += historicalAverage;
        totalSmallGroupMedian += historicalMedian;
        totalSmallGroupMax += historicalMax;
      } else {
        proposalItems.push({
          categoryId: cat.id,
          categoryName: cat.name,
          categoryColor: cat.color || '#6366f1',
          isIncome: cat.isIncome,
          isDiscretionary: cat.isDiscretionary ?? true,
          historicalAverage,
          historicalMedian,
          historicalMax,
          proposedAmount: calculatedProposed,
          existingAmount: existingAmt,
          isSmallCategory: false,
          isSelected: true,
          sampleTransactions: categoryTxSamples.get(cat.id) || [],
        });
      }
    }

    // Add grouped "Everything Else" item if any small categories exist
    if (groupSmallCategories && smallCategoriesGroup.length > 0) {
      const otherCategory = validCategories.find(
        (c) => !c.isIncome && (c.name.toLowerCase() === 'everything else' || c.name.toLowerCase().includes('everything else'))
      );

      proposalItems.push({
        categoryId: otherCategory?.id || 'all-other-grouped',
        categoryName: 'Everything Else',
        categoryColor: '#64748b',
        isIncome: false,
        isDiscretionary: true,
        historicalAverage: Math.round(totalSmallGroupAvg),
        historicalMedian: Math.round(totalSmallGroupMedian),
        historicalMax: Math.round(totalSmallGroupMax),
        proposedAmount: Math.round(totalSmallGroupProposed),
        existingAmount: otherCategory ? existingBudgetMap.get(otherCategory.id) ?? null : null,
        isSmallCategory: true,
        isEverythingElse: true,
        isSelected: true,
        groupedCategories: smallCategoriesGroup,
      });
    }

    // Sort proposal items by proposed amount descending
    proposalItems.sort((a, b) => b.proposedAmount - a.proposedAmount);

    return NextResponse.json({
      proposal: proposalItems,
      meta: {
        oldestTransactionDate,
        requestedLookbackMonths: lookbackMonths,
        actualMonthsAvailable,
        totalTransactionsAnalyzed: txRows.length,
        isInsufficientHistory,
        warningMessage,
        periodType,
        periodScale,
      },
    });
  } catch (error) {
    logger.error('Error generating auto budget proposal', { error: error instanceof Error ? error.stack : error });
    return NextResponse.json({
      error: 'internal_error',
      message: error instanceof Error ? error.message : 'An error occurred while generating the budget proposal'
    }, { status: 500 });
  }
}
