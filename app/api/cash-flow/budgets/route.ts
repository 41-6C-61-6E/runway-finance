import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { logger } from '@/lib/logger';
import { budgets, categorySpendingSummary, categoryIncomeSummary, categories, userSettings } from '@/lib/db/schema';
import { eq, and, inArray } from 'drizzle-orm';
import { getSessionDEK } from '@/lib/crypto-context';
import { decryptField } from '@/lib/crypto';
import { formatInTimezone } from '@/lib/utils/timeframe';
import { isExcludedFromReports } from '@/lib/finance/cash-flow-classify';

function parsePeriodRange(keyOrDate: string | null | undefined): { start: string; end: string } {
  if (!keyOrDate) {
    return { start: '1970-01-01', end: '9999-12-31' };
  }
  const s = keyOrDate.trim();
  if (s.includes('-Q')) {
    const [y, q] = s.split('-Q').map(Number);
    const startMonth = (q - 1) * 3 + 1;
    const endMonth = q * 3;
    const start = `${y}-${String(startMonth).padStart(2, '0')}-01`;
    const lastDay = new Date(Date.UTC(y, endMonth, 0)).getUTCDate();
    const end = `${y}-${String(endMonth).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    return { start, end };
  }
  if (/^\d{4}-\d{2}$/.test(s)) {
    const [y, m] = s.split('-').map(Number);
    const start = `${y}-${String(m).padStart(2, '0')}-01`;
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const end = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    return { start, end };
  }
  if (/^\d{4}$/.test(s)) {
    const y = Number(s);
    return { start: `${y}-01-01`, end: `${y}-12-31` };
  }
  return { start: '1970-01-01', end: '9999-12-31' };
}

export async function GET(request: Request) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

  const dek = await getSessionDEK();
  const userId = session.user.id;
  const { searchParams } = new URL(request.url);
  const db = getDb();
  const [settingRow] = await db
    .select({ timezone: userSettings.timezone })
    .from(userSettings)
    .where(eq(userSettings.userId, userId))
    .limit(1);
  const userTz = settingRow?.timezone || 'America/New_York';
  const now = new Date();
  const month = searchParams.get('month') || formatInTimezone(now, userTz).slice(0, 7);
  const targetRange = parsePeriodRange(month);

  try {
    const [allUserBudgets, allUserCategories] = await Promise.all([
      db
        .select({
          budgetId: budgets.id,
          categoryId: budgets.categoryId,
          amount: budgets.amount,
          periodType: budgets.periodType,
          isRecurring: budgets.isRecurring,
          yearMonth: budgets.yearMonth,
          effectiveFrom: budgets.effectiveFrom,
          effectiveTo: budgets.effectiveTo,
          categoryName: categories.name,
          categoryColor: categories.color,
          isIncome: categories.isIncome,
          categoryType: categories.categoryType,
        })
        .from(budgets)
        .leftJoin(categories, eq(budgets.categoryId, categories.id))
        .where(eq(budgets.userId, userId)),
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

    const catMap = new Map(allUserCategories.map((c) => [c.id, c]));

    const budgetRows = allUserBudgets.filter((b) => {
      if (b.categoryType === 'transfer') return false;
      if (isExcludedFromReports(catMap.get(b.categoryId), catMap)) return false;
      if (!b.isRecurring) {
        const oneOff = b.yearMonth || b.effectiveFrom;
        if (!oneOff) return false;
        const oneOffRange = parsePeriodRange(oneOff);
        return oneOffRange.start <= targetRange.end && oneOffRange.end >= targetRange.start;
      }
      const fromDate = b.effectiveFrom ? parsePeriodRange(b.effectiveFrom).start : '1970-01-01';
      const toDate = b.effectiveTo ? parsePeriodRange(b.effectiveTo).end : '9999-12-31';
      return fromDate <= targetRange.end && toDate >= targetRange.start;
    });

    const expenseIds = budgetRows.filter((b) => !b.isIncome).map((b) => b.categoryId);
    const incomeIds = budgetRows.filter((b) => b.isIncome).map((b) => b.categoryId);

    async function fetchActuals(
      table: typeof categorySpendingSummary | typeof categoryIncomeSummary,
      catIds: string[],
    ) {
      if (catIds.length === 0) return new Map<string, number>();
      const idCol = 'categoryId' in table ? table.categoryId : categorySpendingSummary.categoryId;
      const rows = await db
        .select({
          categoryId: idCol,
          amount: table.amount,
        })
        .from(table)
        .where(
          and(
            eq(table.userId, userId),
            eq(table.yearMonth, month),
            inArray(idCol, catIds)
          )
        );
      const map = new Map<string, number>();
      for (const row of rows) {
        try {
          const decrypted = await decryptField(row.amount, dek);
          const val = parseFloat(decrypted);
          if (Number.isFinite(val)) {
            map.set(row.categoryId, (map.get(row.categoryId) || 0) + val);
          }
        } catch { /* skip unparseable */ }
      }
      return map;
    }

    const [expenseActualMap, incomeActualMap] = await Promise.all([
      fetchActuals(categorySpendingSummary, expenseIds),
      fetchActuals(categoryIncomeSummary, incomeIds),
    ]);

    const data = await Promise.all(budgetRows.map(async (row) => {
      const rawBudgeted = parseFloat(await decryptField(row.amount, dek));
      const budgeted = row.periodType === 'quarterly'
        ? rawBudgeted / 3
        : row.periodType === 'yearly'
        ? rawBudgeted / 12
        : rawBudgeted;
      const isIncome = row.isIncome ?? false;
      const actual = isIncome
        ? incomeActualMap.get(row.categoryId) || 0
        : expenseActualMap.get(row.categoryId) || 0;
      const remaining = isIncome ? actual - budgeted : budgeted - actual;
      const percentUsed = budgeted > 0 ? (actual / budgeted) * 100 : 0;
      const decryptedName = row.categoryName
        ? await decryptField(row.categoryName, dek)
        : 'Uncategorized';

      return {
        categoryId: row.categoryId,
        categoryName: decryptedName || 'Uncategorized',
        categoryColor: row.categoryColor || '#6366f1',
        budgeted,
        actual,
        remaining,
        percentUsed,
        type: isIncome ? 'income' : 'expense',
      };
    }));

    return NextResponse.json(data);
  } catch (error) {
    logger.error('Error fetching budgets for cash flow', { error });
    return NextResponse.json(
      { error: 'internal_error', message: 'Failed to fetch budget data' },
      { status: 500 }
    );
  }
}
