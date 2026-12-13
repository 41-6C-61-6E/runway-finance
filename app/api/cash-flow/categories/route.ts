import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { logger } from '@/lib/logger';
import { categorySpendingSummary, categoryIncomeSummary, categories, transactions, accounts, userSettings } from '@/lib/db/schema';
import { eq, and, or, gte, lte, sql, inArray, isNull, isNotNull, ne } from 'drizzle-orm';
import { getSessionDEK } from '@/lib/crypto-context';
import { decryptField, decryptRows } from '@/lib/crypto';
import { isMonthAlignedRange } from '@/lib/utils/date';
import { shiftYearMonth } from '@/lib/utils/date/accounting';
import { formatInTimezone } from '@/lib/utils/timeframe';
import { isExcludedFromReports } from '@/lib/finance/cash-flow-classify';

function buildDateRangeCondition(start: string, end: string) {
  if (isMonthAlignedRange(start, end)) {
    const startYm = start.slice(0, 7);
    const endYm = end.slice(0, 7);
    return or(
      and(
        isNotNull(transactions.accountingMonth),
        gte(transactions.accountingMonth, startYm),
        lte(transactions.accountingMonth, endYm)
      ),
      and(
        isNull(transactions.accountingMonth),
        gte(transactions.date, start),
        lte(transactions.date, end)
      )
    )!;
  }
  return and(gte(transactions.date, start), lte(transactions.date, end))!;
}

export async function GET(request: Request) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

  const dek = await getSessionDEK();
  const userId = session.user.id;
  const { searchParams } = new URL(request.url);
  const now = new Date();
  const month = searchParams.get('month');
  let startMonth = searchParams.get('startMonth');
  let endMonth = searchParams.get('endMonth');
  let startDate = searchParams.get('startDate');
  let endDate = searchParams.get('endDate');
  const accountIdsParam = searchParams.get('accountIds') || '';
  const accountIdList = accountIdsParam ? accountIdsParam.split(',').filter(Boolean) : [];

  const db = getDb();

  // Fetch user settings early to respect timezone & imported data toggles
  const [userSettingsList, allUserCategories] = await Promise.all([
    db
      .select()
      .from(userSettings)
      .where(eq(userSettings.userId, userId))
      .limit(1),
    db
      .select({
        id: categories.id,
        parentId: categories.parentId,
        excludeFromReports: categories.excludeFromReports,
        categoryType: categories.categoryType,
      })
      .from(categories)
      .where(eq(categories.userId, userId)),
  ]);

  const categoryMetaMap = new Map(allUserCategories.map((c) => [c.id, c]));
  const excludedCategoryIds = new Set(
    allUserCategories
      .filter((c) => c.categoryType !== 'compound' && isExcludedFromReports(c, categoryMetaMap))
      .map((c) => c.id)
  );

  const userSetting = userSettingsList[0];
  const userTz = userSetting?.timezone || 'America/New_York';
  const currentTzMonth = formatInTimezone(now, userTz).slice(0, 7);

  const isRange = Boolean(
    searchParams.get('startDate') ||
    searchParams.get('endDate') ||
    (startMonth && endMonth && startMonth !== endMonth)
  );

  if (!startDate || !endDate) {
    if (month) {
      startMonth = month;
      endMonth = month;
    }

    if (!startMonth || !endMonth) {
      startMonth = currentTzMonth;
      endMonth = currentTzMonth;
    }

    startDate = `${startMonth}-01`;
    const [ey, em] = endMonth.split('-').map(Number);
    endDate = `${endMonth}-${String(new Date(Date.UTC(ey, em, 0)).getUTCDate()).padStart(2, '0')}`;
  }

  const rawShowImported = userSetting?.showImportedData;
  const importSettings = {
    global: true,
    netWorth: true,
    realEstate: true,
    cashFlowProjections: true,
    ...(typeof rawShowImported === 'object' && rawShowImported !== null ? rawShowImported : {}),
  } as Record<string, boolean>;

  const isImportTransactionsEnabled = importSettings.global !== false && importSettings.cashFlowProjections !== false;
  const isPaystubEnabled = userSetting?.paystubEnabled ?? false;

  let prevExpenseMap = new Map<string, number>();
  let prevIncomeMap = new Map<string, number>();

  function expandCategoryRecord(row: any, previousAmount = 0, expenseLookup?: Map<string, { isDiscretionary: boolean }>) {
    const baseRecord = {
      sourceCategoryId: row.sourceCategoryId || row.categoryId,
      categoryName: row.categoryName,
      categoryColor: row.categoryColor,
      categoryType: row.categoryType || 'standard',
      isDiscretionary: row.isDiscretionary ?? true,
      expenseParentId: row.expenseParentId || null,
      previousAmount,
    };

    const buildMetrics = (amount: number, transactionCount: number, prev = previousAmount) => ({
      amount,
      transactionCount,
      change: amount - prev,
      percentChange: prev > 0 ? ((amount - prev) / prev) * 100 : 0,
    });

    if (row.categoryType !== 'compound') {
      return [
        {
          ...baseRecord,
          categoryId: row.categoryId,
          isIncome: row.isIncome,
          parentId: row.parentId || null,
          side: 'standard',
          ...buildMetrics(row.amount || 0, row.transactionCount || 0),
        },
      ];
    }

    const incomeAmount = Math.abs(row.compoundIncomeAmount ?? row.amount ?? 0);
    const expenseAmount = Math.abs(row.compoundExpenseAmount ?? row.amount ?? 0);
    const incomeCount = Math.abs(row.compoundIncomeCount ?? row.transactionCount ?? 0);
    const expenseCount = Math.abs(row.compoundExpenseCount ?? row.transactionCount ?? 0);
    const incomePreviousAmount = Math.abs(row.compoundIncomePreviousAmount ?? previousAmount ?? 0);
    const expensePreviousAmount = Math.abs(row.compoundExpensePreviousAmount ?? previousAmount ?? 0);

    const expenseSideDiscretionary = row.expenseParentId && expenseLookup?.has(row.expenseParentId)
      ? expenseLookup.get(row.expenseParentId)!.isDiscretionary
      : (row.isDiscretionary ?? true);

    return [
      {
        ...baseRecord,
        categoryId: `${row.categoryId}::income`,
        isIncome: true,
        parentId: row.parentId || null,
        side: 'income',
        ...buildMetrics(incomeAmount, incomeCount, incomePreviousAmount),
      },
      {
        ...baseRecord,
        categoryId: `${row.categoryId}::expense`,
        isIncome: false,
        parentId: row.expenseParentId || null,
        side: 'expense',
        isDiscretionary: expenseSideDiscretionary,
        ...buildMetrics(expenseAmount, expenseCount, expensePreviousAmount),
      },
    ];
  }

  async function fetchExpenseParentLookup(catRows: any[]): Promise<Map<string, { isDiscretionary: boolean }>> {
    const expenseParentIds = Array.from(
      new Set(
        catRows
          .filter((r) => r.categoryType === 'compound' && r.expenseParentId)
          .map((r) => r.expenseParentId as string)
      )
    );

    if (expenseParentIds.length === 0) return new Map();

    const targetCats = await db
      .select({
        id: categories.id,
        parentId: categories.parentId,
        isDiscretionary: categories.isDiscretionary,
      })
      .from(categories)
      .where(and(eq(categories.userId, userId), inArray(categories.id, expenseParentIds)));

    const parentIds = targetCats.map((c) => c.parentId).filter(Boolean) as string[];
    const parentCats = parentIds.length > 0
      ? await db
          .select({
            id: categories.id,
            parentId: categories.parentId,
            isDiscretionary: categories.isDiscretionary,
          })
          .from(categories)
          .where(and(eq(categories.userId, userId), inArray(categories.id, parentIds)))
      : [];

    const lookup = new Map<string, { isDiscretionary: boolean }>();
    for (const pc of parentCats) {
      lookup.set(pc.id, { isDiscretionary: pc.isDiscretionary ?? true });
    }
    for (const tc of targetCats) {
      let isDiscretionary = tc.isDiscretionary;
      if (isDiscretionary === null || isDiscretionary === undefined) {
        if (tc.parentId && lookup.has(tc.parentId)) {
          isDiscretionary = lookup.get(tc.parentId)!.isDiscretionary;
        }
      }
      lookup.set(tc.id, { isDiscretionary: isDiscretionary ?? true });
    }

    return lookup;
  }

    async function fetchTransactionsAggregated(start: string, end: string, accountIds: string[], isIncome?: boolean): Promise<any[]> {
    const conditions = [
      eq(transactions.userId, userId),
      buildDateRangeCondition(start, end),
      eq(transactions.pending, false),
      eq(transactions.ignored, false),
      eq(transactions.deleted, false),
      or(
        and(
          eq(accounts.isHidden, false),
          eq(accounts.isExcludedFromNetWorth, false)
        ),
        eq(accounts.type, 'paystub')
      ),
      or(
        isNull(transactions.categoryId),
        and(
          ne(categories.categoryType, 'transfer'),
          or(
            eq(categories.categoryType, 'compound'),
            and(
              sql`coalesce(${categories.excludeFromReports}, false) = false`,
              or(
                isNull(categories.parentId),
                sql`NOT EXISTS (SELECT 1 FROM categories pc WHERE pc.id = ${categories.parentId} AND pc.exclude_from_reports = true)`
              )
            )
          )
        )
      ),
    ];
    if (!isImportTransactionsEnabled) {
      conditions.push(eq(transactions.isImported, false));
    }
    if (!isPaystubEnabled) {
      conditions.push(ne(transactions.source, 'paystub'));
    }
    let whereClause = and(...conditions);
    if (accountIds.length > 0) {
      whereClause = and(whereClause, inArray(transactions.accountId, accountIds));
    }

    // Fetch all matching transactions (we need to decrypt amounts in memory since SQL aggregations won't work on encrypted data)
      const txRows = await db
      .select({
        amount: transactions.amount,
        categoryId: transactions.categoryId,
        parentId: categories.parentId,
        isIncome: categories.isIncome,
        categoryType: categories.categoryType,
        isDiscretionary: categories.isDiscretionary,
        expenseParentId: categories.expenseParentId,
      })
      .from(transactions)
      .innerJoin(accounts, eq(transactions.accountId, accounts.id))
      .leftJoin(categories, eq(transactions.categoryId, categories.id))
      .where(whereClause);

    // Filter relevant rows first before decrypting
    const relevantRows = txRows.filter((row) => {
      if (!row.categoryId) return false;
      if (row.categoryType === 'transfer') return false;
      if (excludedCategoryIds.has(row.categoryId)) return false;
      if (row.categoryType !== 'compound' && row.isIncome !== isIncome) return false;
      return true;
    });

    // Batch decrypt in parallel chunks
    const CHUNK_SIZE = 100;
    const decryptedAmounts: number[] = new Array(relevantRows.length);
    for (let i = 0; i < relevantRows.length; i += CHUNK_SIZE) {
      const chunk = relevantRows.slice(i, i + CHUNK_SIZE);
      const chunkDecrypted = await Promise.all(
        chunk.map(async (row) => parseFloat(await decryptField(row.amount, dek)) || 0)
      );
      for (let j = 0; j < chunkDecrypted.length; j++) {
        decryptedAmounts[i + j] = chunkDecrypted[j];
      }
    }

    // Aggregate in memory
    const catTotals = new Map<string, number>();
    let catCounts = new Map<string, number>();
    for (let i = 0; i < relevantRows.length; i++) {
      const row = relevantRows[i];
      const decrypted = decryptedAmounts[i];
      const val = row.categoryType === 'compound'
        ? Math.abs(decrypted)
        : (isIncome ? decrypted : -decrypted);
      if (val === 0) continue;
      catTotals.set(row.categoryId, (catTotals.get(row.categoryId) || 0) + val);
      catCounts.set(row.categoryId, (catCounts.get(row.categoryId) || 0) + 1);
    }

    // Fetch category names/colors
    const catIds = Array.from(catTotals.keys());
    if (catIds.length === 0) return [];

    const cats = await db
      .select({
        id: categories.id,
        name: categories.name,
        color: categories.color,
        isIncome: categories.isIncome,
        parentId: categories.parentId,
        categoryType: categories.categoryType,
        isDiscretionary: categories.isDiscretionary,
        expenseParentId: categories.expenseParentId,
      })
      .from(categories)
      .where(and(eq(categories.userId, userId), inArray(categories.id, catIds)));

    const decryptedCats = await decryptRows('categories', cats, dek);
    const catInfo = new Map(decryptedCats.map((c: any) => [c.id, c]));

    return catIds.map((catId) => {
      const info = catInfo.get(catId);
      return {
        categoryId: catId,
        categoryName: info?.name || 'Uncategorized',
        categoryColor: info?.color || '#6366f1',
        isIncome: info?.isIncome || false,
        parentId: info?.parentId || null,
        categoryType: info?.categoryType || 'standard',
        isDiscretionary: info?.isDiscretionary ?? true,
        expenseParentId: info?.expenseParentId || null,
        amount: catTotals.get(catId) || 0,
        transactionCount: catCounts.get(catId) || 0,
      };
    });
  }

  async function fetchUncategorizedTotals(start: string, end: string, accountIds: string[]): Promise<{
    spendingTotal: number;
    spendingCount: number;
    incomeTotal: number;
    incomeCount: number;
  }> {
    const conditions = [
      eq(transactions.userId, userId),
      buildDateRangeCondition(start, end),
      isNull(transactions.categoryId),
      eq(transactions.pending, false),
      eq(transactions.ignored, false),
      eq(transactions.deleted, false),
      or(
        and(
          eq(accounts.isHidden, false),
          eq(accounts.isExcludedFromNetWorth, false)
        ),
        eq(accounts.type, 'paystub')
      ),
    ];
    if (!isImportTransactionsEnabled) {
      conditions.push(eq(transactions.isImported, false));
    }
    if (!isPaystubEnabled) {
      conditions.push(ne(transactions.source, 'paystub'));
    }
    let whereClause = and(...conditions);
    if (accountIds.length > 0) {
      whereClause = and(whereClause, inArray(transactions.accountId, accountIds));
    }

    const rows = await db
      .select({ amount: transactions.amount })
      .from(transactions)
      .innerJoin(accounts, eq(transactions.accountId, accounts.id))
      .where(whereClause);

    let spendingTotal = 0;
    let spendingCount = 0;
    let incomeTotal = 0;
    let incomeCount = 0;

    for (const row of rows) {
      const decrypted = parseFloat(await decryptField(row.amount, dek));
      if (decrypted < 0) {
        spendingTotal += Math.abs(decrypted);
        spendingCount++;
      } else if (decrypted > 0) {
        incomeTotal += decrypted;
        incomeCount++;
      }
    }
    return { spendingTotal, spendingCount, incomeTotal, incomeCount };
  }

  try {
    if (isRange) {
      let rows: any[];
      let incomeRows: any[];
      let spendingTotal = 0;
      let spendingCount = 0;
      let incomeTotal = 0;
      let incomeCount = 0;

      const aligned = isMonthAlignedRange(startDate!, endDate!);
      const useSummary = isImportTransactionsEnabled && aligned;

      if (!useSummary) {
        const [spending, income, uncategorized] = await Promise.all([
          fetchTransactionsAggregated(startDate!, endDate!, accountIdList, false),
          fetchTransactionsAggregated(startDate!, endDate!, accountIdList, true),
          fetchUncategorizedTotals(startDate!, endDate!, accountIdList),
        ]);
        rows = spending;
        incomeRows = income;
        spendingTotal = uncategorized.spendingTotal;
        spendingCount = uncategorized.spendingCount;
        incomeTotal = uncategorized.incomeTotal;
        incomeCount = uncategorized.incomeCount;
      } else {
        // Use summary tables (pre-computed, but encrypted)
        const startYm = startDate!.substring(0, 7);
        const endYm = endDate!.substring(0, 7);

        const spendingConditions = [
          eq(categorySpendingSummary.userId, userId),
          gte(categorySpendingSummary.yearMonth, startYm),
          lte(categorySpendingSummary.yearMonth, endYm),
          eq(categories.excludeFromReports, false),
          // Also exclude children whose parent has excludeFromReports=true
          or(
            isNull(categories.parentId),
            sql`NOT EXISTS (SELECT 1 FROM categories pc WHERE pc.id = ${categories.parentId} AND pc.exclude_from_reports = true)`
          ),
        ];

        const incomeConditions = [
          eq(categoryIncomeSummary.userId, userId),
          gte(categoryIncomeSummary.yearMonth, startYm),
          lte(categoryIncomeSummary.yearMonth, endYm),
          eq(categories.excludeFromReports, false),
          // Also exclude children whose parent has excludeFromReports=true
          or(
            isNull(categories.parentId),
            sql`NOT EXISTS (SELECT 1 FROM categories pc WHERE pc.id = ${categories.parentId} AND pc.exclude_from_reports = true)`
          ),
        ];

        if (accountIdList.length > 0) {
          spendingConditions.push(inArray(categorySpendingSummary.accountId, accountIdList));
          incomeConditions.push(inArray(categoryIncomeSummary.accountId, accountIdList));
        }

        rows = await db
          .select({
            categoryId: categorySpendingSummary.categoryId,
            amount: categorySpendingSummary.amount,
            transactionCount: categorySpendingSummary.transactionCount,
        categoryName: categories.name,
        categoryColor: categories.color,
        isIncome: categories.isIncome,
        parentId: categories.parentId,
        categoryType: categories.categoryType,
        isDiscretionary: categories.isDiscretionary,
        expenseParentId: categories.expenseParentId,
      })
          .from(categorySpendingSummary)
          .innerJoin(categories, eq(categorySpendingSummary.categoryId, categories.id))
          .where(and(...spendingConditions));

        incomeRows = await db
          .select({
            categoryId: categoryIncomeSummary.categoryId,
            amount: categoryIncomeSummary.amount,
            transactionCount: categoryIncomeSummary.transactionCount,
            categoryName: categories.name,
            categoryColor: categories.color,
            isIncome: categories.isIncome,
          categoryType: categories.categoryType,
          isDiscretionary: categories.isDiscretionary,
          expenseParentId: categories.expenseParentId,
          })
          .from(categoryIncomeSummary)
          .innerJoin(categories, eq(categoryIncomeSummary.categoryId, categories.id))
          .where(and(...incomeConditions));

        const uncategorized = await fetchUncategorizedTotals(startDate!, endDate!, accountIdList);
        spendingTotal = uncategorized.spendingTotal;
        spendingCount = uncategorized.spendingCount;
        incomeTotal = uncategorized.incomeTotal;
        incomeCount = uncategorized.incomeCount;
      }

      // Decrypt and aggregate by categoryId
      const categoryMap = new Map<string, any>();
      const allCurrentRows = [
        ...rows.filter((r) => !excludedCategoryIds.has(r.categoryId ?? '')).map((r) => ({ ...r, isIncome: false, source: 'expense' as const })),
        ...incomeRows.filter((r) => !excludedCategoryIds.has(r.categoryId ?? '')).map((r) => ({ ...r, isIncome: true, source: 'income' as const })),
      ];

      for (const r of allCurrentRows) {
        const decryptedAmt = useSummary ? await decryptField(r.amount, dek) : r.amount;
        const catId = r.categoryId ?? '';
        const amount = parseFloat(decryptedAmt);
        const transactionCount = useSummary
          ? (r.transactionCount ? parseInt(await decryptField(String(r.transactionCount), dek)) || 0 : 0)
          : (r.transactionCount || 0);
        const isCompound = r.categoryType === 'compound';
        const existing = categoryMap.get(catId);

        if (isCompound) {
          const sideAmount = Math.abs(amount);
          const sideCount = Math.abs(transactionCount);
          const sidePreviousIncomeAmount = Math.abs(prevIncomeMap.get(catId) || 0);
          const sidePreviousExpenseAmount = Math.abs(prevExpenseMap.get(catId) || 0);
          const amountKey = r.source === 'income' ? 'compoundIncomeAmount' : 'compoundExpenseAmount';
          const countKey = r.source === 'income' ? 'compoundIncomeCount' : 'compoundExpenseCount';
          const prevAmountKey = r.source === 'income' ? 'compoundIncomePreviousAmount' : 'compoundExpensePreviousAmount';

          if (existing) {
            existing[amountKey] = (existing[amountKey] || 0) + sideAmount;
            existing[countKey] = (existing[countKey] || 0) + sideCount;
            existing[prevAmountKey] = r.source === 'income' ? sidePreviousIncomeAmount : sidePreviousExpenseAmount;
            existing.amount = Math.max(existing.compoundIncomeAmount || 0, existing.compoundExpenseAmount || 0);
            existing.transactionCount = Math.max(existing.compoundIncomeCount || 0, existing.compoundExpenseCount || 0);
          } else {
            const categoryName = useSummary
              ? await decryptField(r.categoryName || 'Uncategorized', dek)
              : (r.categoryName || 'Uncategorized');
            categoryMap.set(catId, {
            categoryId: catId,
            categoryName,
            categoryColor: r.categoryColor || '#6366f1',
            isIncome: r.isIncome || false,
            parentId: r.parentId || null,
            categoryType: r.categoryType || 'compound',
            isDiscretionary: r.isDiscretionary ?? true,
            expenseParentId: r.expenseParentId || null,
              amount: sideAmount,
              transactionCount: sideCount,
              compoundIncomeAmount: r.source === 'income' ? sideAmount : 0,
              compoundExpenseAmount: r.source === 'expense' ? sideAmount : 0,
              compoundIncomeCount: r.source === 'income' ? sideCount : 0,
              compoundExpenseCount: r.source === 'expense' ? sideCount : 0,
              compoundIncomePreviousAmount: r.source === 'income' ? sidePreviousIncomeAmount : 0,
              compoundExpensePreviousAmount: r.source === 'expense' ? sidePreviousExpenseAmount : 0,
            });
          }
        } else if (existing) {
          existing.amount += amount;
          existing.transactionCount += transactionCount;
        } else {
          const categoryName = useSummary
            ? await decryptField(r.categoryName || 'Uncategorized', dek)
            : (r.categoryName || 'Uncategorized');
          categoryMap.set(catId, {
            categoryId: catId,
            categoryName,
            categoryColor: r.categoryColor || '#6366f1',
            isIncome: r.isIncome || false,
            parentId: r.parentId || null,
            categoryType: r.categoryType || 'standard',
            isDiscretionary: r.isDiscretionary ?? true,
            expenseParentId: r.expenseParentId || null,
            amount,
            transactionCount,
          });
        }
      }
      const data = Array.from(categoryMap.values());

      if (spendingTotal > 0) {
        data.push({
          categoryId: 'uncategorized',
          categoryName: 'Uncategorized',
          categoryColor: '#94a3b8',
          isIncome: false,
          amount: spendingTotal,
          transactionCount: spendingCount,
        });
      }
      if (incomeTotal > 0) {
        data.push({
          categoryId: 'uncategorized_income',
          categoryName: 'Uncategorized Income',
          categoryColor: '#94a3b8',
          isIncome: true,
          amount: incomeTotal,
          transactionCount: incomeCount,
        });
      }

      const expenseLookup = await fetchExpenseParentLookup(data);
      const expandedData = data.flatMap((row) => expandCategoryRecord(row, 0, expenseLookup));

      logger.info('GET /api/cash-flow/categories (range)', { startMonth, endMonth, accountIds: accountIdList, count: expandedData.length });
      return NextResponse.json(expandedData);
    }

    // ── Single-month mode ───────────────────────────────────────────────
    const resolvedMonth = month || startMonth || currentTzMonth;
    const previousMonth = shiftYearMonth(resolvedMonth, -1);

    let currentRows: any[];
    let currentIncomeRows: any[];

    if (!isImportTransactionsEnabled) {
      const [spending, income] = await Promise.all([
        fetchTransactionsAggregated(resolvedMonth, resolvedMonth, accountIdList, false),
        fetchTransactionsAggregated(resolvedMonth, resolvedMonth, accountIdList, true),
      ]);
      currentRows = spending;
      currentIncomeRows = income;
    } else {
      const spendingConditions = [
        eq(categorySpendingSummary.userId, userId),
        eq(categorySpendingSummary.yearMonth, resolvedMonth),
        eq(categories.excludeFromReports, false),
        // Also exclude children whose parent has excludeFromReports=true
        or(
          isNull(categories.parentId),
          sql`NOT EXISTS (SELECT 1 FROM categories pc WHERE pc.id = ${categories.parentId} AND pc.exclude_from_reports = true)`
        ),
      ];
      const incomeConditions = [
        eq(categoryIncomeSummary.userId, userId),
        eq(categoryIncomeSummary.yearMonth, resolvedMonth),
        eq(categories.excludeFromReports, false),
        // Also exclude children whose parent has excludeFromReports=true
        or(
          isNull(categories.parentId),
          sql`NOT EXISTS (SELECT 1 FROM categories pc WHERE pc.id = ${categories.parentId} AND pc.exclude_from_reports = true)`
        ),
      ];

      if (accountIdList.length > 0) {
        spendingConditions.push(inArray(categorySpendingSummary.accountId, accountIdList));
        incomeConditions.push(inArray(categoryIncomeSummary.accountId, accountIdList));
      }

      currentRows = await db
        .select({
          categoryId: categorySpendingSummary.categoryId,
          amount: categorySpendingSummary.amount,
          transactionCount: categorySpendingSummary.transactionCount,
          categoryName: categories.name,
          categoryColor: categories.color,
          isIncome: categories.isIncome,
            categoryType: categories.categoryType,
            isDiscretionary: categories.isDiscretionary,
            expenseParentId: categories.expenseParentId,
        })
        .from(categorySpendingSummary)
        .innerJoin(categories, eq(categorySpendingSummary.categoryId, categories.id))
        .where(and(...spendingConditions));

      currentIncomeRows = await db
        .select({
          categoryId: categoryIncomeSummary.categoryId,
          amount: categoryIncomeSummary.amount,
          transactionCount: categoryIncomeSummary.transactionCount,
          categoryName: categories.name,
          categoryColor: categories.color,
          isIncome: categories.isIncome,
          categoryType: categories.categoryType,
          isDiscretionary: categories.isDiscretionary,
          expenseParentId: categories.expenseParentId,
        })
        .from(categoryIncomeSummary)
        .innerJoin(categories, eq(categoryIncomeSummary.categoryId, categories.id))
        .where(and(...incomeConditions));
    }

    const { spendingTotal, spendingCount, incomeTotal, incomeCount } = await fetchUncategorizedTotals(resolvedMonth, resolvedMonth, accountIdList);

    // Fetch previous month uncategorized
    const { spendingTotal: prevSpendingTotal, incomeTotal: prevIncomeTotal } = await fetchUncategorizedTotals(previousMonth, previousMonth, accountIdList);

    if (spendingTotal > 0) {
      currentRows.push({
        categoryId: 'uncategorized',
        amount: String(spendingTotal),
        transactionCount: spendingCount,
        categoryName: 'Uncategorized',
        categoryColor: '#94a3b8',
        isIncome: false,
      });
    }

    if (incomeTotal > 0) {
      currentIncomeRows.push({
        categoryId: 'uncategorized_income',
        amount: String(incomeTotal),
        transactionCount: incomeCount,
        categoryName: 'Uncategorized Income',
        categoryColor: '#94a3b8',
        isIncome: true,
      });
    }

    // Decrypt summary data for previous month
    async function fetchPreviousSummary(
      table: typeof categorySpendingSummary | typeof categoryIncomeSummary,
      accountIds: string[]
    ): Promise<Map<string, number>> {
      const map = new Map<string, number>();
      const idCol = table.categoryId;
      const conditions = [
        eq(table.userId, userId),
        eq(table.yearMonth, previousMonth),
      ];
      if (accountIds.length > 0) {
        conditions.push(inArray(table.accountId, accountIds));
      }
      const rows = await db
        .select({ categoryId: idCol, amount: table.amount })
        .from(table)
        .where(and(...conditions));
      for (const row of rows) {
        try {
          const decrypted = await decryptField(row.amount, dek);
          const val = parseFloat(decrypted);
          map.set(row.categoryId, (map.get(row.categoryId) || 0) + val);
        } catch { /* skip */ }
      }
      return map;
    }

    if (isImportTransactionsEnabled) {
      const [expMap, incMap] = await Promise.all([
        fetchPreviousSummary(categorySpendingSummary, accountIdList),
        fetchPreviousSummary(categoryIncomeSummary, accountIdList),
      ]);
      prevExpenseMap = expMap;
      prevIncomeMap = incMap;
    } else {
      const [prevSpending, prevIncome] = await Promise.all([
        fetchTransactionsAggregated(previousMonth, previousMonth, accountIdList, false),
        fetchTransactionsAggregated(previousMonth, previousMonth, accountIdList, true),
      ]);
      prevExpenseMap = new Map(prevSpending.map(r => [r.categoryId, r.amount]));
      prevIncomeMap = new Map(prevIncome.map(r => [r.categoryId, r.amount]));
    }

    const prevMap = new Map<string, number>();
    for (const [k, v] of prevExpenseMap) prevMap.set(k, v);
    for (const [k, v] of prevIncomeMap) prevMap.set(k, v);
    if (prevSpendingTotal > 0) {
      prevMap.set('uncategorized', prevSpendingTotal);
    }
    if (prevIncomeTotal > 0) {
      prevMap.set('uncategorized_income', prevIncomeTotal);
    }

    // Decrypt and aggregate current month rows by categoryId
    const currentCategoryMap = new Map<string, any>();

    const allCurrentRows = [
      ...currentRows.filter((r) => !excludedCategoryIds.has(r.categoryId ?? '')).map(r => ({ ...r, isIncome: false })),
      ...currentIncomeRows.filter((r) => !excludedCategoryIds.has(r.categoryId ?? '')).map(r => ({ ...r, isIncome: true })),
    ];

    for (const row of allCurrentRows) {
      const catId = row.categoryId ?? '';
      const amount = row.categoryId === 'uncategorized'
        ? spendingTotal
        : row.categoryId === 'uncategorized_income'
        ? incomeTotal
        : isImportTransactionsEnabled
        ? parseFloat(await decryptField(row.amount, dek))
        : row.amount;

      const transactionCount = isImportTransactionsEnabled
        ? (row.transactionCount ? parseInt(await decryptField(String(row.transactionCount), dek)) || 0 : 0)
        : (row.transactionCount || 0);

      const existing = currentCategoryMap.get(catId);
      if (existing) {
        existing.amount += amount;
        existing.transactionCount += transactionCount;
      } else {
        const categoryName = (row.categoryId === 'uncategorized' || row.categoryId === 'uncategorized_income')
          ? row.categoryName
          : isImportTransactionsEnabled
          ? await decryptField(row.categoryName || 'Uncategorized', dek)
          : (row.categoryName || 'Uncategorized');

      currentCategoryMap.set(catId, {
        categoryId: catId,
        categoryName,
        categoryColor: row.categoryColor || '#6366f1',
        isIncome: row.isIncome,
        categoryType: row.categoryType,
        isDiscretionary: row.isDiscretionary ?? true,
        expenseParentId: row.expenseParentId || null,
        amount,
        transactionCount,
      });
      }
    }

    const currentList = Array.from(currentCategoryMap.values());
    const expenseLookup = await fetchExpenseParentLookup(currentList);
    const data = currentList.flatMap((aggregated) => {
      const prevAmount = prevMap.get(aggregated.categoryId) || 0;
      return expandCategoryRecord({
        ...aggregated,
        sourceCategoryId: aggregated.categoryId,
      }, prevAmount, expenseLookup);
    });

    logger.info('GET /api/cash-flow/categories', { month: resolvedMonth, accountIds: accountIdList, count: data.length });
    return NextResponse.json(data);
  } catch (error) {
    logger.error('Error fetching category spending', { error });
    return NextResponse.json(
      { error: 'internal_error', message: 'Failed to fetch category spending data' },
      { status: 500 }
    );
  }
}
