import { z } from 'zod';
import { getDb } from '@/lib/db';
import { budgets, categories } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import { decryptRows, decryptField } from '@/lib/crypto';
import { getCategorySpending } from '@/lib/finance/categories';
import { isExcludedFromReports } from '@/lib/finance/cash-flow-classify';
import { getDaysInYearMonth } from '@/lib/utils/date';
import { formatDollar, formatPercent } from '../redact';
import type { FinanceContext } from '@/lib/finance/context';
import type { AskPack } from './index';

export const BudgetsParams = z.object({
  month: z.string().regex(/^\d{4}-\d{2}$/).optional(),
}).default({});

export type BudgetsParams = z.infer<typeof BudgetsParams>;

function toPeriodDateRange(key: string): { start: string; end: string } {
  if (/^\d{4}-\d{2}-\d{2}$/.test(key)) return { start: key, end: key };
  if (/^\d{4}-\d{2}$/.test(key)) {
    const days = getDaysInYearMonth(key);
    return { start: `${key}-01`, end: `${key}-${String(days).padStart(2, '0')}` };
  }
  const qMatch = key.match(/^(\d{4})-Q([1-4])$/);
  if (qMatch) {
    const y = Number(qMatch[1]);
    const q = Number(qMatch[2]);
    const sm = String((q - 1) * 3 + 1).padStart(2, '0');
    const em = String(q * 3).padStart(2, '0');
    const endYm = `${y}-${em}`;
    return { start: `${y}-${sm}-01`, end: `${endYm}-${String(getDaysInYearMonth(endYm)).padStart(2, '0')}` };
  }
  if (/^\d{4}$/.test(key)) return { start: `${key}-01-01`, end: `${key}-12-31` };
  return { start: key, end: key };
}

function isBudgetActiveForMonth(
  b: {
    isRecurring?: boolean | null;
    yearMonth?: string | null;
    periodKey?: string | null;
    effectiveFrom?: string | null;
    effectiveTo?: string | null;
  },
  monthRange: { start: string; end: string }
): boolean {
  if (b.isRecurring) {
    const fromDate = b.effectiveFrom ? toPeriodDateRange(b.effectiveFrom).start : '1970-01-01';
    const toDate = b.effectiveTo ? toPeriodDateRange(b.effectiveTo).end : '9999-12-31';
    return fromDate <= monthRange.end && toDate >= monthRange.start;
  }
  const oneOffKey = b.yearMonth || b.periodKey || b.effectiveFrom;
  if (!oneOffKey) return false;
  const r = toPeriodDateRange(oneOffKey);
  return r.start <= monthRange.end && r.end >= monthRange.start;
}

export const budgetsPack: AskPack<BudgetsParams> = {
  id: 'budgets',
  label: 'Category Budgets',
  href: (p) => (p.month ? `/budgets?month=${p.month}` : '/budgets'),
  paramsSchema: BudgetsParams,
  describe: 'Category budget limits vs actual spending and variance for a month',
  maxTokens: 600,
  async build(ctx: FinanceContext, params: BudgetsParams) {
    const db = getDb();
    const now = ctx.now;
    const targetMonth = params.month || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const monthRange = toPeriodDateRange(targetMonth);

    const [budgetList, allCats, actualSpending] = await Promise.all([
      db.select().from(budgets).where(eq(budgets.userId, ctx.userId)),
      db.select().from(categories).where(eq(categories.userId, ctx.userId)),
      getCategorySpending(ctx, { startMonth: targetMonth, endMonth: targetMonth, groupBy: 'total' }),
    ]);

    const decCats = await decryptRows('categories', allCats, ctx.dek);
    const catById = new Map(decCats.map((c) => [c.id, c]));
    const actualMap = new Map(actualSpending.map((s) => [s.categoryId, s.amount]));

    if (budgetList.length === 0) {
      return { text: 'No category budgets have been configured.', period: targetMonth };
    }

    // Filter relevant budgets active for targetMonth and normalize quarterly/yearly limits to monthly equivalent
    const activeBudgets: Array<{ categoryName: string; budgeted: number; actual: number; variance: number }> = [];
    let totalBudgeted = 0;
    let totalActual = 0;

    for (const b of budgetList) {
      if (!isBudgetActiveForMonth(b as any, monthRange)) continue;
      const cat = b.categoryId ? catById.get(b.categoryId) : undefined;
      if (cat && (cat.categoryType === 'transfer' || isExcludedFromReports(cat, catById))) continue;

      const amtStr = await decryptField(b.amount, ctx.dek).catch(() => '0');
      const rawBudgeted = parseFloat(amtStr) || 0;
      const periodType = (b as any).periodType || 'monthly';
      const budgeted =
        periodType === 'quarterly'
          ? rawBudgeted / 3
          : periodType === 'yearly'
            ? rawBudgeted / 12
            : rawBudgeted;

      const actual = actualMap.get(b.categoryId) || 0;
      const variance = budgeted - actual; // positive = under budget, negative = over budget
      const categoryName = cat?.name || 'Uncategorized';

      totalBudgeted += budgeted;
      totalActual += actual;

      activeBudgets.push({
        categoryName,
        budgeted,
        actual,
        variance,
      });
    }

    const lines: string[] = [];
    lines.push(`### Category Budgets vs Actual Spending (${targetMonth})`);
    lines.push(
      `- Total Budget: **${formatDollar(totalBudgeted)}** | Actual Spent: **${formatDollar(totalActual)}** | Remaining: **${formatDollar(totalBudgeted - totalActual)}**`
    );

    lines.push('\n| Category | Budgeted | Actual | Variance | Status |');
    lines.push('|---|---|---|---|---|');

    // Sort by largest over-budget first
    activeBudgets.sort((a, b) => a.variance - b.variance);

    for (const b of activeBudgets) {
      const status = b.variance < 0 ? 'Over Budget ⚠️' : 'On Track';
      const varStr = b.variance < 0 ? `-${formatDollar(Math.abs(b.variance))}` : `+${formatDollar(b.variance)}`;
      lines.push(
        `| ${b.categoryName} | ${formatDollar(b.budgeted)} | ${formatDollar(b.actual)} | ${varStr} | ${status} |`
      );
    }

    return { text: lines.join('\n'), period: targetMonth };
  },
};
