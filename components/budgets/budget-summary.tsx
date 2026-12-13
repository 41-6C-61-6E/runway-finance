'use client';

import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { useBudgetPeriod, isValidPeriodKey, convertPeriodKeyForType, type PeriodType } from './budget-period-selector';
import { getPeriodDateRange } from './budget-transactions-tooltip';
import { formatCurrency, formatPlainPercent } from '@/lib/utils/format';
import { useCardCollapsed } from '@/lib/hooks/use-card-collapsed';
import { SidebarCollapseButton } from '@/components/ui/sidebar-collapse-button';
import { Card, CardContent } from '@/components/ui/card';
import { TrendingUp, TrendingDown, AlertTriangle, ShieldCheck, Sparkles, ChevronRight, ChevronDown, Layers, BarChart3, HelpCircle, PiggyBank, Info } from 'lucide-react';
import { cn } from '@/lib/utils';
import { PieChart, Pie, Cell, ResponsiveContainer } from 'recharts';
import { ChartHoverTooltip } from '@/components/charts/chart-hover-tooltip';
import { TooltipRow, TooltipHeader } from '@/components/charts/chart-tooltip';
import { Tooltip, TooltipTrigger, TooltipContent, TooltipProvider } from '@/components/ui/tooltip';
import { useUserSettings } from '@/components/user-settings-provider';
import { useMemo } from 'react';
import { isEnvelopeRow, type EnvelopeBudgetRow } from '@/lib/utils/budget-envelope';
import { buildTransactionsLink } from '@/lib/utils/deep-links';

interface BudgetData {
  id: string;
  categoryId: string;
  categoryName: string;
  budgeted: number;
  availableBudget?: number;
  actual: number;
  remaining: number;
  percentUsed: number;
  type: 'income' | 'expense';
  isDiscretionary?: boolean;
  nativePeriodType?: 'monthly' | 'quarterly' | 'yearly' | null;
  nativeAmount?: number | null;
  prorated?: boolean;
  envelopeSpent?: number | null;
  envelopeRemaining?: number | null;
  envelopeStatus?: 'within' | 'nearlyUsed' | 'exceeded' | null;
}

function getPeriodConfig(periodType: string) {
  if (periodType === 'quarterly') {
    return {
      noun: 'quarter',
      title: 'Quarter',
      adjective: 'quarterly',
      endNoun: 'quarter-end',
      multiplier: 3,
    };
  }
  if (periodType === 'yearly') {
    return {
      noun: 'year',
      title: 'Year',
      adjective: 'yearly',
      endNoun: 'year-end',
      multiplier: 12,
    };
  }
  return {
    noun: 'month',
    title: 'Month',
    adjective: 'monthly',
    endNoun: 'month-end',
    multiplier: 1,
  };
}

function getPeriodPacingInfo(periodType: string, periodKey: string) {
  const safeType = (periodType as PeriodType) || 'monthly';
  const safeKey = isValidPeriodKey(safeType, periodKey)
    ? periodKey
    : convertPeriodKeyForType(periodKey, safeType);

  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonth = now.getMonth() + 1;
  const currentDay = now.getDate();

  let daysElapsed = 1;
  let totalDays = 30;
  let isPast = false;
  let isFuture = false;

  if (safeType === 'monthly') {
    const parts = safeKey.split('-').map(Number);
    const y = parts[0] || currentYear;
    const m = parts[1] || currentMonth;
    totalDays = new Date(y, m, 0).getDate();
    if (y < currentYear || (y === currentYear && m < currentMonth)) {
      daysElapsed = totalDays;
      isPast = true;
    } else if (y === currentYear && m === currentMonth) {
      daysElapsed = Math.min(Math.max(currentDay, 1), totalDays);
    } else {
      daysElapsed = 0;
      isFuture = true;
    }
  } else if (safeType === 'quarterly') {
    const parts = safeKey.split('-Q').map(Number);
    const y = parts[0] || currentYear;
    const q = parts[1] || 1;
    const startMonth = (q - 1) * 3 + 1;
    const endMonth = q * 3;
    const startDate = new Date(y, startMonth - 1, 1, 0, 0, 0, 0);
    const endDate = new Date(y, endMonth, 0, 23, 59, 59, 999);

    // Exact days in the 3 months of the quarter
    const m1Days = new Date(y, startMonth, 0).getDate();
    const m2Days = new Date(y, startMonth + 1, 0).getDate();
    const m3Days = new Date(y, startMonth + 2, 0).getDate();
    totalDays = m1Days + m2Days + m3Days;

    if (now < startDate) {
      daysElapsed = 0;
      isFuture = true;
    } else if (now > endDate) {
      daysElapsed = totalDays;
      isPast = true;
    } else {
      const todayStart = new Date(currentYear, now.getMonth(), currentDay);
      daysElapsed = Math.round((todayStart.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24)) + 1;
      daysElapsed = Math.min(Math.max(daysElapsed, 1), totalDays);
    }
  } else {
    // yearly
    const y = Number(safeKey) || currentYear;
    const isLeapYear = (y % 4 === 0 && y % 100 !== 0) || (y % 400 === 0);
    totalDays = isLeapYear ? 366 : 365;
    const startDate = new Date(y, 0, 1, 0, 0, 0, 0);
    const endDate = new Date(y, 11, 31, 23, 59, 59, 999);

    if (now < startDate) {
      daysElapsed = 0;
      isFuture = true;
    } else if (now > endDate) {
      daysElapsed = totalDays;
      isPast = true;
    } else {
      const todayStart = new Date(currentYear, now.getMonth(), currentDay);
      daysElapsed = Math.round((todayStart.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24)) + 1;
      daysElapsed = Math.min(Math.max(daysElapsed, 1), totalDays);
    }
  }

  const timePercent = totalDays > 0 ? (daysElapsed / totalDays) * 100 : 0;
  return { daysElapsed, totalDays, timePercent, isPast, isFuture };
}

export function BudgetSummary() {
  const { periodType, periodKey } = useBudgetPeriod();
  const [collapsed, setCollapsed] = useCardCollapsed('budgetSummary');
  const [isPacingCollapsed, setIsPacingCollapsed] = useCardCollapsed('budgetPacingDetails', true);
  const settingsContext = useUserSettings();
  const budgetExclusions = settingsContext?.settings?.budgetExclusions || {};
  const excludedTagIds = useMemo(() => (Array.isArray(budgetExclusions.tagIds) ? budgetExclusions.tagIds : []), [budgetExclusions.tagIds]);
  const excludedCategoryIds = useMemo(() => (Array.isArray(budgetExclusions.categoryIds) ? budgetExclusions.categoryIds : []), [budgetExclusions.categoryIds]);

  const { data, isLoading: loading } = useQuery({
    queryKey: ['budgets', periodType, periodKey],
    queryFn: async () => {
      const res = await fetch(`/api/budgets?periodType=${periodType}&periodKey=${periodKey}&includeCategories=true`, { credentials: 'include' });
      if (!res.ok) throw new Error('Failed to load budgets');
      return await res.json();
    },
  });

  const budgets = (data?.budgets ?? []) as BudgetData[];

  if (loading) {
    return (
      <Card className="animate-pulse bg-sidebar border border-sidebar-border rounded-2xl">
        <CardContent className="p-5 space-y-4">
          <div className="h-5 bg-muted/60 rounded w-36 mb-2" />
          <div className="h-32 bg-card rounded-xl" />
          <div className="h-20 bg-card rounded-xl" />
        </CardContent>
      </Card>
    );
  }

  const incomeBudgets = budgets.filter((b) => b.type === 'income');
  const expenseBudgets = budgets.filter((b) => b.type === 'expense');

  // Envelope budgets (quarterly/yearly budgets shown in a shorter period) have
  // an AVERAGE per-period figure, not a separate spendable budget. They are excluded
  // from period totals, pace math, and the donut so lumpy spending (e.g. a
  // $6,000 vacation month under a $12,000/yr budget) doesn't look like an
  // over-budget state. They are tracked separately over their full native period.
  const isEnvelope = (b: BudgetData) => isEnvelopeRow(b as EnvelopeBudgetRow);
  const envelopeExpenseBudgets = expenseBudgets.filter(isEnvelope);
  const coreExpenseBudgets = expenseBudgets.filter((b) => !isEnvelope(b));

  const totalIncomeBudgeted = incomeBudgets.filter((b) => !isEnvelope(b)).reduce((s, b) => s + b.budgeted, 0);
  const totalIncomeActual = incomeBudgets.filter((b) => !isEnvelope(b)).reduce((s, b) => s + b.actual, 0);
  const incomePercent = totalIncomeBudgeted > 0 ? (totalIncomeActual / totalIncomeBudgeted) * 100 : 0;

  const totalExpenseBudgeted = coreExpenseBudgets.reduce((s, b) => s + (b.availableBudget ?? b.budgeted), 0);
  const totalExpenseActual = coreExpenseBudgets.reduce((s, b) => s + b.actual, 0);
  const expenseRemaining = coreExpenseBudgets.reduce((s, b) => s + b.remaining, 0);
  const expensePercent = totalExpenseBudgeted > 0 ? (totalExpenseActual / totalExpenseBudgeted) * 100 : 0;

  const hasIncome = incomeBudgets.length > 0;
  const hasExpenses = expenseBudgets.length > 0;

  if (!hasIncome && !hasExpenses) {
    return (
      <Card>
        <CardContent className="p-6 text-center text-muted-foreground text-sm">
          No budgets set for this period
        </CardContent>
      </Card>
    );
  }

  const netActual = totalIncomeActual - totalExpenseActual;
  const isSurplus = netActual >= 0;

  // Period Config & Pacing
  const periodConfig = getPeriodConfig(periodType);
  const pacingInfo = getPeriodPacingInfo(periodType, periodKey);
  const { daysElapsed, totalDays, timePercent, isPast, isFuture } = pacingInfo;

  // Fixed vs Variable expense splitting for smart pacing
  const fixedExpenseBudgets = coreExpenseBudgets.filter((b) => b.isDiscretionary === false);
  const variableExpenseBudgets = coreExpenseBudgets.filter((b) => b.isDiscretionary !== false);

  const fixedBudgeted = fixedExpenseBudgets.reduce((s, b) => s + (b.availableBudget ?? b.budgeted), 0);
  const fixedActual = fixedExpenseBudgets.reduce((s, b) => s + b.actual, 0);

  const variableBudgeted = variableExpenseBudgets.reduce((s, b) => s + (b.availableBudget ?? b.budgeted), 0);
  const variableActual = variableExpenseBudgets.reduce((s, b) => s + b.actual, 0);

  // Variable daily rate & period projection with proportional warmup dampener
  const warmupDays = Math.max(4, Math.ceil(totalDays * 0.1));
  let variableDailyRate = daysElapsed > 0 ? variableActual / daysElapsed : 0;
  if (daysElapsed > 0 && daysElapsed < warmupDays && variableBudgeted > 0) {
    const expectedDailyBudget = variableBudgeted / totalDays;
    const weight = daysElapsed / warmupDays;
    variableDailyRate = weight * variableDailyRate + (1 - weight) * expectedDailyBudget;
  }

  const projectedVariableTotal = daysElapsed === totalDays
    ? variableActual
    : isFuture
      ? variableBudgeted
      : variableDailyRate * totalDays;

  // Fixed expenses (Rent, Mortgage, Utilities, Insurance, Subscriptions) are committed amounts evaluated per category
  const fixedEffectiveProjection = fixedExpenseBudgets.reduce(
    (s, b) => s + Math.max(b.actual, b.availableBudget ?? b.budgeted),
    0
  );
  const projectedExpenseTotal = fixedEffectiveProjection + projectedVariableTotal;

  const totalExpenseCushion = Math.max(0, totalExpenseBudgeted - totalExpenseActual);
  const projectedSurplusOrDeficit = totalExpenseBudgeted - projectedExpenseTotal;

  // Budgeted vs Actual Savings Rate (preserve negative deficit rates)
  const budgetedSavingsRate = totalIncomeBudgeted > 0
    ? ((totalIncomeBudgeted - totalExpenseBudgeted) / totalIncomeBudgeted) * 100
    : 0;
  const actualSavingsRate = totalIncomeActual > 0
    ? ((totalIncomeActual - totalExpenseActual) / totalIncomeActual) * 100
    : 0;

  // Period-scaled thresholds
  const overBudgetThreshold = 500 * periodConfig.multiplier;
  const toleranceBuffer = 25 * periodConfig.multiplier;

  // Categories over budget
  const allOverBudgets = coreExpenseBudgets.filter((b) => b.remaining < -0.01);
  const significantOverBudgets = coreExpenseBudgets.filter(
    (b) => b.remaining < -0.01 && (b.percentUsed > 200 || Math.abs(b.remaining) > overBudgetThreshold)
  );
  const minorOverBudgets = coreExpenseBudgets.filter(
    (b) => b.remaining < -0.01 && !significantOverBudgets.includes(b)
  );

  // Envelope budgets (longer-period) are tracked row-level and excluded from
  // this period's status (Opt A: longer -> shorter does not influence status).
  // Kept here only for potential footnote/info; not used for healthStatus/alert.
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const envelopeExceeded = envelopeExpenseBudgets.filter((b) => b.envelopeStatus === 'exceeded');

  const finishLabel = isPast ? 'Final finish' : `Projected ${periodConfig.endNoun} finish`;
  const finishTotal = isPast ? totalExpenseActual : projectedExpenseTotal;
  const surplusOrDeficit = isPast ? (totalExpenseBudgeted - totalExpenseActual) : projectedSurplusOrDeficit;
  const isProjectedOver = !isPast && !isFuture && projectedExpenseTotal > totalExpenseBudgeted + toleranceBuffer;

  const onTrackDescription = minorOverBudgets.length > 0 && totalExpenseCushion > 0
    ? `${minorOverBudgets.length} small over-budget categor${minorOverBudgets.length === 1 ? 'y is' : 'ies are'} absorbed by remaining budget cushion. ${finishLabel}: ${formatCurrency(finishTotal)} (${surplusOrDeficit >= 0 ? `+${formatCurrency(surplusOrDeficit)} surplus` : `${formatCurrency(Math.abs(surplusOrDeficit))} projected deficit`}).`
    : isFuture
      ? `Overall budget is planned and on track for upcoming ${periodConfig.noun}.`
      : isProjectedOver
        ? `Current actual spending is within budget (${formatCurrency(totalExpenseCushion)} cushion remaining). Variable pace projects a ${formatCurrency(Math.abs(surplusOrDeficit))} deficit by end of ${periodConfig.noun} if current rate continues.`
        : `Overall budget is healthy. ${finishLabel}: ${formatCurrency(finishTotal)} (${surplusOrDeficit >= 0 ? `+${formatCurrency(surplusOrDeficit)} surplus` : `${formatCurrency(Math.abs(surplusOrDeficit))} deficit`}).`;

  let healthStatus = {
    label: 'On Track',
    badgeClass: 'bg-constructive/10 text-constructive border-constructive/20',
    icon: ShieldCheck,
    description: onTrackDescription,
  };

  // Rule 1: Actual Over Budget (Red) — core budgets only.
  // Longer-period envelope budgets (yearly/quarterly viewed in a shorter period)
  // are intentionally excluded here: they are shown row-level and in the
  // "Excludes X envelope" footnote, but must not influence this period's status.
  if (totalExpenseActual > totalExpenseBudgeted || significantOverBudgets.length > 0) {
    healthStatus = {
      label: totalExpenseActual > totalExpenseBudgeted ? 'Over Budget' : 'Major Over Budget',
      badgeClass: 'bg-destructive/10 text-destructive border-destructive/20',
      icon: AlertTriangle,
      description: totalExpenseActual > totalExpenseBudgeted
        ? `Total actual spending (${formatCurrency(totalExpenseActual)}) has exceeded total expense budget (${formatCurrency(totalExpenseBudgeted)}).`
        : `${significantOverBudgets.length} expense ${significantOverBudgets.length === 1 ? 'budget is' : 'budgets are'} more than 200% used or more than ${formatCurrency(overBudgetThreshold)} over budget.`,
    };
  }
  // Rule 2: Watch Budget Pace (Amber) — discretionary spending is pacing ahead of schedule
  else if (!isPast && !isFuture && daysElapsed >= warmupDays && daysElapsed < totalDays && (variableBudgeted > 0 ? (variableActual / variableBudgeted) * 100 > timePercent + 15 : false)) {
    healthStatus = {
      label: 'Watch Budget Pace',
      badgeClass: 'bg-amber-500/10 text-amber-500 border-amber-500/20',
      icon: AlertTriangle,
      description: `Discretionary spending is pacing ahead of schedule (${((variableActual / (variableBudgeted || 1)) * 100).toFixed(0)}% spent vs ${timePercent.toFixed(0)}% of ${periodConfig.noun}). Actual spending is currently within budget with ${formatCurrency(totalExpenseCushion)} cushion remaining.`,
    };
  }

  const { startDate, endDate } = getPeriodDateRange(periodType, periodKey);
  const getTxUrl = (catIds?: string[], catId?: string) => {
    return buildTransactionsLink({
      categoryId: catIds && catIds.length > 0 ? undefined : catId,
      categoryIds: catIds && catIds.length > 0 ? catIds : undefined,
      excludeTagIds: excludedTagIds,
      excludeCategoryIds: excludedCategoryIds,
      startDate,
      endDate,
      ignored: false,
    });
  };

  let alertHref: string | null = null;
  let alertText: string | null = null;
  let alertClass = '';

  // Envelope budgets (longer-period) are excluded from status/alerts here.
  // They are visible row-level and via the "Excludes X envelope" footnote.
  if (totalExpenseActual > totalExpenseBudgeted) {
    alertText = `Overall spending has exceeded total budget by ${formatCurrency(totalExpenseActual - totalExpenseBudgeted)}`;
    alertHref = buildTransactionsLink({
      startDate,
      endDate,
      type: 'expense',
      excludeTagIds: excludedTagIds,
      excludeCategoryIds: excludedCategoryIds,
      ignored: false,
    });
    alertClass = 'text-destructive bg-destructive/10 border-destructive/20 hover:bg-destructive/15';
  } else if (significantOverBudgets.length === 1) {
    alertText = `1 category over budget (${significantOverBudgets[0].categoryName})`;
    alertHref = getTxUrl(undefined, significantOverBudgets[0].categoryId);
    alertClass = 'text-destructive bg-destructive/10 border-destructive/20 hover:bg-destructive/15';
  } else if (significantOverBudgets.length > 1) {
    alertText = `${significantOverBudgets.length} categories over budget`;
    alertHref = getTxUrl(significantOverBudgets.map((b) => b.categoryId));
    alertClass = 'text-destructive bg-destructive/10 border-destructive/20 hover:bg-destructive/15';
  } else if (healthStatus.label === 'Watch Budget Pace') {
    alertText = `Discretionary spending is ahead of its budget pace`;
    const discretionaryCatIds = variableExpenseBudgets.map((b) => b.categoryId).filter(Boolean);
    alertHref = buildTransactionsLink({
      categoryIds: discretionaryCatIds.length > 0 ? discretionaryCatIds : undefined,
      startDate,
      endDate,
      type: 'expense',
      excludeTagIds: excludedTagIds,
      excludeCategoryIds: excludedCategoryIds,
      ignored: false,
    });
    alertClass = 'text-amber-500 bg-amber-500/10 border-amber-500/20 hover:bg-amber-500/15';
  }

  const spentAmount = Math.max(0, totalExpenseActual);
  const remainingAmount = Math.max(0, totalExpenseBudgeted - totalExpenseActual);
  const chartData = (spentAmount === 0 && remainingAmount === 0)
    ? [{ name: 'Empty', value: 1, color: 'var(--muted)' }]
    : [
        { name: 'Spent', value: spentAmount, color: expensePercent > 100 ? 'var(--destructive)' : 'var(--chart-1)' },
        { name: 'Remaining', value: remainingAmount, color: 'var(--muted)' },
      ];

  // Fixed vs Discretionary calculation (Metric 1.2)
  const discretionaryExpenseBudgets = variableExpenseBudgets;
  const discretionaryBudgeted = variableBudgeted;
  const totalExpBud = fixedBudgeted + discretionaryBudgeted;
  const fixedPct = totalExpBud > 0 ? (fixedBudgeted / totalExpBud) * 100 : 0;
  const discretionaryPct = totalExpBud > 0 ? (discretionaryBudgeted / totalExpBud) * 100 : 0;

  // Category Risk / Variance Distribution (Metric 1.3)
  const totalCatCount = coreExpenseBudgets.length;
  const underBudgetCount = coreExpenseBudgets.filter((b) => b.percentUsed <= 85).length;
  const nearBudgetCount = coreExpenseBudgets.filter((b) => b.percentUsed > 85 && b.percentUsed <= 100).length;
  const overBudgetCount = coreExpenseBudgets.filter((b) => b.percentUsed > 100).length;

  const underPct = totalCatCount > 0 ? (underBudgetCount / totalCatCount) * 100 : 0;
  const nearPct = totalCatCount > 0 ? (nearBudgetCount / totalCatCount) * 100 : 0;
  const overPct = totalCatCount > 0 ? (overBudgetCount / totalCatCount) * 100 : 0;

  const isPacingExpanded = !isPacingCollapsed;
  const togglePacingExpanded = (e?: React.MouseEvent) => {
    e?.stopPropagation();
    setIsPacingCollapsed(!isPacingCollapsed);
  };

  const pacingDetailsContent = (
    <>
      <div className="flex items-center justify-between border-b border-border/60 pb-1.5">
        <span className="font-bold text-foreground flex items-center gap-1.5">
          <healthStatus.icon className={cn("w-3.5 h-3.5", healthStatus.badgeClass.split(' ')[1])} />
          Budget Status Analysis
        </span>
        <span className={cn("text-[10px] font-semibold px-1.5 py-0.5 rounded border font-mono", healthStatus.badgeClass)}>
          {healthStatus.label}
        </span>
      </div>

      <p className="text-muted-foreground text-[11px] leading-relaxed">
        {healthStatus.description}
      </p>

      {/* Smart Forecast Card */}
      <div className="bg-muted/40 p-2.5 rounded-lg border border-border/50 space-y-1 text-[11px]">
        <div className="flex justify-between items-center text-muted-foreground">
          <span>{periodConfig.title} Pacing:</span>
          <span className="font-medium text-foreground">
            {isFuture
              ? `Upcoming (0 of ${totalDays} days)`
              : `Day ${daysElapsed} of ${totalDays} (${timePercent.toFixed(0)}% elapsed)`}
          </span>
        </div>
        <div className="flex justify-between items-center text-muted-foreground">
          <span>Fixed Expenses (Essential):</span>
          <span className="font-mono text-foreground">{formatCurrency(fixedActual)} paid</span>
        </div>
        <div className="flex justify-between items-center text-muted-foreground">
          <span>Variable Pace:</span>
          <span className="font-mono text-foreground">{formatCurrency(variableDailyRate)}/day</span>
        </div>
        <div className="flex justify-between items-center pt-1 border-t border-border/40 font-semibold">
          <span className="text-foreground">{isPast ? 'Final Result:' : `Projected ${periodConfig.title} Finish:`}</span>
          <span className={cn("font-mono", surplusOrDeficit >= 0 ? "text-constructive" : "text-destructive")}>
            {formatCurrency(finishTotal)} ({surplusOrDeficit >= 0 ? `+${formatCurrency(surplusOrDeficit)}` : `-${formatCurrency(Math.abs(surplusOrDeficit))}`})
          </span>
        </div>
        {isProjectedOver && (
          <div className="flex items-start gap-1.5 pt-1.5 border-t border-border/40 text-[10px] text-muted-foreground leading-relaxed">
            <Info className="w-3.5 h-3.5 text-amber-500 shrink-0 mt-0.5" />
            <span>
              <strong className="text-foreground font-semibold">Pacing Note:</strong> At current variable rate ({formatCurrency(variableDailyRate)}/day), spending is projected to exceed budget by {formatCurrency(Math.abs(projectedSurplusOrDeficit))}. Actual spending is currently within budget ({formatCurrency(totalExpenseCushion)} cushion remaining).
            </span>
          </div>
        )}
      </div>

      <div className="flex justify-between items-center text-[11px] font-mono pt-0.5">
        <span className="text-muted-foreground">Remaining Budget Cushion:</span>
        <span className="font-bold text-constructive">{formatCurrency(totalExpenseCushion)}</span>
      </div>

      {minorOverBudgets.length > 0 && (
        <div className="pt-1 space-y-1 text-[11px]">
          <span className="font-semibold text-amber-500 block">Small Over-Budget Categories:</span>
          <div className="max-h-24 overflow-y-auto space-y-1 pl-2 border-l-2 border-amber-500/40">
            {minorOverBudgets.map((b) => (
              <div key={b.id} className="flex justify-between text-[10px]">
                <span className="truncate max-w-[170px] text-foreground font-medium">{b.categoryName}</span>
                <span className="font-mono text-amber-500 font-semibold">+{formatCurrency(Math.abs(b.remaining))}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {significantOverBudgets.length > 0 && (
        <div className="pt-1 space-y-1 text-[11px]">
          <span className="font-semibold text-destructive block">Major Over-Budget Categories (&gt;200% or &gt;{formatCurrency(overBudgetThreshold)}):</span>
          <div className="max-h-24 overflow-y-auto space-y-1 pl-2 border-l-2 border-destructive/40">
            {significantOverBudgets.map((b) => (
              <div key={b.id} className="flex justify-between text-[10px]">
                <span className="truncate max-w-[170px] text-foreground font-medium">{b.categoryName}</span>
                <span className="font-mono text-destructive font-semibold">+{formatCurrency(Math.abs(b.remaining))}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {alertHref && alertText && (
        <div className="pt-1">
          <Link
            href={alertHref}
            className={cn(
              "flex items-center justify-between p-2 rounded-lg text-[11px] font-medium border transition-colors group",
              alertClass
            )}
          >
            <span className="truncate">{alertText}</span>
            <ChevronRight className="w-3.5 h-3.5 shrink-0 opacity-70 group-hover:opacity-100 group-hover:translate-x-0.5 transition-all" />
          </Link>
        </div>
      )}
    </>
  );

  return (
    <div className="relative bg-sidebar border border-sidebar-border rounded-2xl shadow-sm overflow-hidden text-sidebar-foreground">
      <SidebarCollapseButton
        onClick={() => setCollapsed(true)}
        label="Collapse overview"
      />
      {!collapsed && (
        <div className="p-4 sm:p-5 divide-y divide-sidebar-border/50">
        {/* Section 1: Header Status & Net Position */}
          <div className="py-4 first:pt-0 last:pb-0 space-y-3">
            <div className="flex items-center justify-between sm:pr-8">
              <div className="space-y-0.5">
                <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Status</span>
                <div className="flex items-center gap-1.5 pt-0.5">
                  <TooltipProvider delayDuration={100}>
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          onClick={togglePacingExpanded}
                          className="focus:outline-none select-none text-left cursor-pointer group"
                          aria-expanded={isPacingExpanded}
                          aria-label={isPacingExpanded ? 'Collapse budget pacing details' : 'Expand budget pacing details'}
                        >
                          <span
                            className={cn(
                              'px-2.5 py-0.5 rounded-full text-[11px] font-bold border flex items-center gap-1.5 transition-all hover:opacity-90 font-mono select-none',
                              healthStatus.badgeClass,
                              isPacingExpanded && 'ring-1 ring-primary/30 shadow-sm'
                            )}
                          >
                            <healthStatus.icon className="w-3 h-3 shrink-0" />
                            <span>{healthStatus.label}</span>
                            <ChevronDown
                              className={cn(
                                'w-3 h-3 shrink-0 transition-transform duration-200 opacity-75 group-hover:opacity-100',
                                isPacingExpanded && 'rotate-180'
                              )}
                            />
                          </span>
                        </button>
                      </TooltipTrigger>
                      {!isPacingExpanded && (
                        <TooltipContent
                          side="bottom"
                          align="start"
                          className="w-72 sm:w-84 p-3.5 bg-popover/95 backdrop-blur border border-border shadow-xl rounded-xl space-y-2.5 text-xs z-50"
                        >
                          {pacingDetailsContent}
                        </TooltipContent>
                      )}
                    </Tooltip>
                  </TooltipProvider>
                </div>
              </div>
              <div className="text-right">
                <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">Net Position</span>
                <p className={cn('text-lg font-bold font-mono blur-number', isSurplus ? 'text-constructive' : 'text-destructive')}>
                  {isSurplus ? '+' : ''}{formatCurrency(netActual)}
                </p>
              </div>
            </div>

            {/* Persistent Expanded Pacing Details in Sidebar */}
            {isPacingExpanded && (
              <div className="animate-in fade-in-50 slide-in-from-top-1 duration-200 pt-1">
                <div className="p-3.5 bg-muted/20 border border-sidebar-border/80 rounded-xl space-y-2.5 text-xs shadow-sm">
                  {pacingDetailsContent}
                </div>
              </div>
            )}
          </div>

          {/* Section 2: Donut Chart & Progress Section */}
          <div className="py-4 first:pt-0 last:pb-0 space-y-4">
            {hasExpenses && (
              <>
              <div className="flex items-center justify-center relative py-1">
                <div className="w-36 h-36 relative flex items-center justify-center">
                  <ResponsiveContainer width="100%" height="100%" minWidth={0} minHeight={0} initialDimension={{ width: 144, height: 144 }}>
                    <PieChart>
                      <Pie
                        data={chartData}
                        cx="50%"
                        cy="50%"
                        innerRadius={44}
                        outerRadius={58}
                        startAngle={90}
                        endAngle={-270}
                        dataKey="value"
                        strokeWidth={0}
                      >
                        {chartData.map((entry, index) => (
                          <Cell key={`cell-${index}`} fill={entry.color} />
                        ))}
                      </Pie>
                    </PieChart>
                  </ResponsiveContainer>
                  <div className="absolute inset-0 flex flex-col items-center justify-center text-center pointer-events-none">
                    <span className="text-2xl font-extrabold font-mono text-foreground leading-none blur-number">
                      {expensePercent.toFixed(0)}%
                    </span>
                    <span className="text-[10px] text-muted-foreground font-semibold uppercase tracking-wider mt-1">used</span>
                  </div>
                </div>
              </div>
                {envelopeExpenseBudgets.length > 0 && (
                  <p className="text-[10px] text-muted-foreground/70 text-center mt-1">
                    Excludes <span className="font-semibold text-muted-foreground">{envelopeExpenseBudgets.length} envelope budget{envelopeExpenseBudgets.length === 1 ? '' : 's'}</span> (tracked over their full year/quarter)
                  </p>
                )}
              </>
            )}

            {/* Expense & Income Progress Bars */}
            <div className="space-y-3">
              {hasExpenses && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs font-medium">
                    <span className="flex items-center gap-1 text-foreground font-semibold">
                      <TrendingDown className="w-3.5 h-3.5 text-chart-1 shrink-0" />
                      Expenses
                    </span>
                    <span className="font-mono text-xs text-foreground">
                      <span className="blur-number font-bold">{formatCurrency(totalExpenseActual)}</span> / <span className="text-muted-foreground blur-number">{formatCurrency(totalExpenseBudgeted)}</span>
                    </span>
                  </div>
                  <div className="w-full h-2.5 bg-muted/50 rounded-full overflow-hidden flex">
                    <div
                      className={cn(
                        'h-full transition-all duration-500 rounded-full',
                        expensePercent > 100 ? 'bg-destructive' : expensePercent > 85 ? 'bg-amber-500' : 'bg-chart-1'
                      )}
                      style={{ width: `${Math.min(expensePercent, 100)}%` }}
                    />
                  </div>
                  <div className="flex justify-end">
                    <span className={cn('text-[11px] font-mono blur-number font-medium', expenseRemaining < 0 ? 'text-destructive' : 'text-muted-foreground')}>
                      {expenseRemaining >= 0 ? `${formatCurrency(expenseRemaining)} remaining` : `${formatCurrency(Math.abs(expenseRemaining))} over budget`}
                    </span>
                  </div>
                </div>
              )}

              {hasIncome && (
                <div className="space-y-1.5 pt-1">
                  <div className="flex items-center justify-between text-xs font-medium">
                    <span className="flex items-center gap-1 text-foreground font-semibold">
                      <TrendingUp className="w-3.5 h-3.5 text-chart-1 shrink-0" />
                    Income Budget
                    </span>
                    <span className="font-mono text-xs text-foreground">
                      <span className="blur-number font-bold">{formatCurrency(totalIncomeActual)}</span> / <span className="text-muted-foreground blur-number">{formatCurrency(totalIncomeBudgeted)}</span>
                    </span>
                  </div>
                  <div className="w-full h-2.5 bg-muted/50 rounded-full overflow-hidden flex">
                    <div
                      className={cn(
                        'h-full transition-all duration-500 rounded-full',
                        incomePercent >= 100 ? 'bg-chart-1' : 'bg-amber-500'
                      )}
                      style={{ width: `${Math.min(incomePercent, 100)}%` }}
                    />
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Section 4: Fixed vs Discretionary Allocation */}
          {hasExpenses && totalExpBud > 0 && (
            <div className="py-4 first:pt-0 last:pb-0">
              <ChartHoverTooltip
                content={
                  <>
                    <TooltipHeader>Fixed vs. Discretionary Expenses</TooltipHeader>
                    <TooltipRow label="Fixed (Essential)" value={`${formatCurrency(fixedBudgeted)} (${formatPlainPercent(fixedPct)})`} color="var(--color-chart-1)" />
                    <TooltipRow label="Discretionary" value={`${formatCurrency(discretionaryBudgeted)} (${formatPlainPercent(discretionaryPct)})`} color="var(--color-chart-4)" />
                    <div className="mt-2 border-t border-border/40 pt-1.5 space-y-1 text-[10px] text-muted-foreground">
                      <div>Fixed: Rent, Utilities, Insurance, Debt</div>
                      <div>Discretionary: Dining, Entertainment, Shopping</div>
                    </div>
                  </>
                }
              >
                <div className="space-y-2 cursor-help">
                  <div className="flex items-center justify-between text-xs font-bold">
                    <span className="text-foreground flex items-center gap-1">
                      <Layers className="w-3.5 h-3.5 text-chart-1 shrink-0" />
                      Fixed vs. Discretionary
                      <HelpCircle className="w-3 h-3 text-muted-foreground/50 hover:text-muted-foreground transition-colors shrink-0" />
                    </span>
                    <span className="text-muted-foreground font-mono text-[11px]">
                      {fixedPct.toFixed(0)}% / {discretionaryPct.toFixed(0)}%
                    </span>
                  </div>
                  <div className="h-2.5 w-full bg-muted/50 rounded-full overflow-hidden flex">
                    <div
                      className="h-full bg-chart-1 transition-all duration-500 rounded-l-full"
                      style={{ width: `${fixedPct}%` }}
                    />
                    <div
                      className="h-full bg-chart-4 transition-all duration-500 rounded-r-full"
                      style={{ width: `${discretionaryPct}%` }}
                    />
                  </div>
                </div>
              </ChartHoverTooltip>
            </div>
          )}

          {/* Section 5: Category Risk / Variance Distribution */}
          {hasExpenses && totalCatCount > 0 && (
            <div className="py-4 first:pt-0 last:pb-0">
              <ChartHoverTooltip
                content={
                  <>
                    <TooltipHeader>Category Budget Risk Breakdown</TooltipHeader>
                    <TooltipRow label="On Track (<=85%)" value={`${underBudgetCount} categories (${underPct.toFixed(0)}%)`} color="var(--color-chart-1)" />
                    <TooltipRow label="Near Budget (85-100%)" value={`${nearBudgetCount} categories (${nearPct.toFixed(0)}%)`} color="var(--color-status-warning)" />
                    <TooltipRow label="Over Budget (>100%)" value={`${overBudgetCount} categories (${overPct.toFixed(0)}%)`} color="var(--color-destructive)" />
                  </>
                }
              >
                <div className="space-y-2 cursor-help">
                  <div className="flex items-center justify-between text-xs font-bold">
                    <span className="text-foreground flex items-center gap-1">
                      <BarChart3 className="w-3.5 h-3.5 text-chart-1 shrink-0" />
                      Budget Compliance
                      <HelpCircle className="w-3 h-3 text-muted-foreground/50 hover:text-muted-foreground transition-colors shrink-0" />
                    </span>
                    <span className="text-muted-foreground font-mono text-[11px]">
                      {totalCatCount} categories
                    </span>
                  </div>
                  <div className="h-2.5 w-full bg-muted/50 rounded-full overflow-hidden flex">
                    {underPct > 0 && (
                      <div
                        className="h-full bg-chart-1 transition-all duration-500"
                        style={{ width: `${underPct}%` }}
                      />
                    )}
                    {nearPct > 0 && (
                      <div
                        className="h-full bg-amber-500 transition-all duration-500"
                        style={{ width: `${nearPct}%` }}
                      />
                    )}
                    {overPct > 0 && (
                      <div
                        className="h-full bg-destructive transition-all duration-500"
                        style={{ width: `${overPct}%` }}
                      />
                    )}
                  </div>
                  <div className="flex justify-between text-[11px] font-mono font-medium text-muted-foreground">
                    <span className="text-chart-1 font-semibold">{underBudgetCount} On Track</span>
                    {nearBudgetCount > 0 && <span className="text-amber-500 font-semibold">{nearBudgetCount} Near</span>}
                    {overBudgetCount > 0 && <span className="text-destructive font-semibold">{overBudgetCount} Over</span>}
                  </div>
                </div>
              </ChartHoverTooltip>
            </div>
          )}

          {/* Section 6: Budgeted vs. Actual Savings Rate */}
          {hasIncome && totalIncomeBudgeted > 0 && (
            <div className="py-4 first:pt-0 last:pb-0">
              <ChartHoverTooltip
                content={
                  <>
                    <TooltipHeader>Budgeted vs. Actual Savings Rate</TooltipHeader>
                    <TooltipRow label="Planned Savings Rate" value={`${formatPlainPercent(budgetedSavingsRate)} (${formatCurrency(Math.max(0, totalIncomeBudgeted - totalExpenseBudgeted))})`} color="var(--color-chart-1)" />
                    <TooltipRow label="Actual Savings Rate" value={`${formatPlainPercent(actualSavingsRate)} (${formatCurrency(Math.max(0, totalIncomeActual - totalExpenseActual))})`} color={actualSavingsRate >= budgetedSavingsRate ? 'var(--color-status-success)' : 'var(--color-status-warning)'} />
                    <div className="mt-2 border-t border-border/40 pt-1.5 space-y-1 text-[10px] text-muted-foreground">
                      <div>Planned: (Budgeted Income - Budgeted Expenses) / Budgeted Income</div>
                      <div>Actual: (Actual Income - Actual Expenses) / Actual Income</div>
                    </div>
                  </>
                }
              >
                <div className="space-y-2 cursor-help">
                  <div className="flex items-center justify-between text-xs font-bold">
                    <span className="text-foreground flex items-center gap-1">
                      <PiggyBank className="w-3.5 h-3.5 text-chart-1 shrink-0" />
                      Target Savings Rate
                      <HelpCircle className="w-3 h-3 text-muted-foreground/50 hover:text-muted-foreground transition-colors shrink-0" />
                    </span>
                    <span className="font-mono text-[11px] font-bold">
                      <span className={cn(actualSavingsRate >= budgetedSavingsRate ? 'text-constructive' : 'text-amber-500')}>
                        {actualSavingsRate.toFixed(0)}%
                      </span>
                      <span className="text-muted-foreground font-normal"> / {budgetedSavingsRate.toFixed(0)}% target</span>
                    </span>
                  </div>
                  <div className="h-2.5 w-full bg-muted/50 rounded-full overflow-hidden flex">
                    <div
                      className={cn(
                        'h-full transition-all duration-500 rounded-full',
                        actualSavingsRate >= budgetedSavingsRate ? 'bg-chart-1' : 'bg-amber-500'
                      )}
                      style={{ width: `${Math.min(Math.max(actualSavingsRate, 0), 100)}%` }}
                    />
                  </div>
                </div>
              </ChartHoverTooltip>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
