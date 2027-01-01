'use client';

import { useState, useEffect, useMemo, useRef, useId } from 'react';
import { usePersistentState } from '@/lib/hooks/use-persistent-state';
import { Card, CardContent } from '@/components/ui/card';
import { CollapsibleCardHeader } from '@/components/ui/collapsible-card-header';
import { useCardCollapsed } from '@/lib/hooks/use-card-collapsed';
import {
  ComposedChart,
  Area,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  ReferenceLine,
  ReferenceDot,
  Tooltip as RechartsTooltip,
  ResponsiveContainer,
} from 'recharts';
import { ChartTooltip, TooltipRow, TooltipHeader } from '@/components/charts/chart-tooltip';
import {
  TrendingUp,
  Minus,
  Plus,
  Target,
  Check,
  ArrowDownRight,
  GitBranch,
  CornerDownRight,
} from 'lucide-react';
import { Spinner } from '@/components/ui/loading-spinner';
import { formatChartYAxisCurrency, formatChartXAxisDate, getChartXTicksUnified } from '@/lib/utils/chart-format';
import { cn } from '@/lib/utils';
import { IconButton } from '@/components/ui/icon-button';
import { formatCurrency } from '@/lib/utils/format';
import { addMonthsYM, calcGoalProgress, formatMonthYearUTC, getMonthsUntilDate } from '@/lib/utils/goals';
import { useGoalInflow } from './goal-inflow-context';
import { useGoalProjectionsQuery } from '@/lib/queries/goals';
import { Select } from '@/components/ui/select';
import { SegPill } from '@/components/ui/seg-pill';
import type { AccountProjection, GoalProjection, ProjectionFundingDetail } from '@/lib/types/goal';

const CHART_COLOR_VARS = [
  'var(--color-chart-1)',
  'var(--color-chart-2)',
  'var(--color-chart-3)',
  'var(--color-chart-4)',
  'var(--color-chart-5)',
];

const CHART_BG_CLASSES = [
  'bg-chart-1',
  'bg-chart-2',
  'bg-chart-3',
  'bg-chart-4',
  'bg-chart-5',
];

type ChartViewMode = 'timeline' | 'cashflow';
type HorizonOption = 'auto' | '1y' | '3y' | '5y' | '10y';

const HORIZON_OPTIONS: Array<{ id: HorizonOption; label: string }> = [
  { id: 'auto', label: 'Auto' },
  { id: '1y', label: '1Y' },
  { id: '3y', label: '3Y' },
  { id: '5y', label: '5Y' },
  { id: '10y', label: '10Y' },
];

interface CashflowChartRow {
  month: number;
  date: string;
  accountBalance: number;
  reserveFloor: number;
  reserveBand: number;
  freeCash: number;
  spendOutflow: number;
  postSpendBalance: number;
  fundingDetails: ProjectionFundingDetail[];
  [key: string]: number | string | ProjectionFundingDetail[];
}

interface TooltipPayloadEntry {
  dataKey?: string;
  name?: string;
  value?: number;
  color?: string;
  payload?: CashflowChartRow;
}

interface CustomTooltipProps {
  active?: boolean;
  payload?: TooltipPayloadEntry[];
  goals: GoalProjection[];
  accountName: string;
  isPayoffOnly: boolean;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function formatDateLabel(dateStr: string): string {
  return formatChartXAxisDate(`${dateStr}-01`, 'all', { isMonthly: true });
}

function CashflowChartTooltip({ active, payload, goals, accountName, isPayoffOnly }: CustomTooltipProps) {
  if (!active || !payload || payload.length === 0) return null;
  const point = payload[0]?.payload;
  if (!point) return null;

  const spendDetails = (point.fundingDetails ?? []).filter((d) => d.spendOnCompletion);
  const earmarkedDetails = (point.fundingDetails ?? []).filter((d) => !d.spendOnCompletion);

  return (
    <ChartTooltip>
      <TooltipHeader>{formatMonthYearUTC(point.date, 'long')}</TooltipHeader>
      <TooltipRow
        label={isPayoffOnly ? 'Remaining Debt' : 'Projected Balance'}
        value={formatCurrency(point.accountBalance)}
        color={isPayoffOnly ? 'var(--color-destructive)' : 'var(--color-foreground)'}
      />
      {!isPayoffOnly && point.reserveFloor > 0 && (
        <TooltipRow
          label="Safety Reserve"
          value={formatCurrency(point.reserveBand)}
          color="var(--color-muted-foreground)"
        />
      )}
      {!isPayoffOnly &&
        goals.map((g, idx) => {
          const val = Number(point[`goal_${g.goalId}`] ?? 0);
          if (val <= 0) return null;
          return (
            <TooltipRow
              key={g.goalId}
              label={g.goalName}
              value={formatCurrency(val)}
              color={CHART_COLOR_VARS[idx % CHART_COLOR_VARS.length]}
            />
          );
        })}
      {!isPayoffOnly && point.freeCash > 0 && (
        <TooltipRow
          label="Free / Unallocated"
          value={formatCurrency(point.freeCash)}
          color="var(--color-primary)"
        />
      )}

      {spendDetails.length > 0 && (
        <div className="mt-2 pt-2 border-t border-border/50 space-y-1.5">
          <div className="text-micro font-bold text-amber-500 uppercase tracking-wider flex items-center gap-1">
            <ArrowDownRight className="w-3 h-3" />
            Spend Event
          </div>
          {spendDetails.map((detail) => (
            <div
              key={detail.goalId}
              className="text-micro space-y-0.5 bg-amber-500/10 p-1.5 rounded border border-amber-500/20"
            >
              <div className="font-semibold text-foreground">{detail.goalName}</div>
              <div className="text-muted-foreground">
                Outflow: <span className="font-semibold text-amber-500">-{formatCurrency(detail.targetAmount)}</span>
              </div>
            </div>
          ))}
          <div className="text-micro text-muted-foreground">
            Balance after spend:{' '}
            <span className="font-semibold text-foreground">{formatCurrency(point.postSpendBalance)}</span>
          </div>
        </div>
      )}

      {earmarkedDetails.length > 0 && (
        <div className="mt-2 pt-2 border-t border-border/50 space-y-1.5">
          <div className="text-micro font-bold text-status-positive uppercase tracking-wider">
            {isPayoffOnly ? 'Payoff Reached' : 'Goal Funded (Earmarked)'}
          </div>
          {earmarkedDetails.map((detail) => {
            const matchedGoal = goals.find((g) => g.goalId === detail.goalId);
            return (
              <div
                key={detail.goalId}
                className="text-micro space-y-0.5 bg-status-positive/5 p-1.5 rounded border border-status-positive/10"
              >
                <div className="font-semibold text-foreground flex items-center gap-1">
                  <Target className="w-3 h-3 text-status-positive shrink-0" />
                  <span>{detail.goalName}</span>
                </div>
                <div className="text-muted-foreground">
                  Account: <span className="font-medium text-foreground">{accountName}</span>
                </div>
                <div className="text-muted-foreground">
                  Target: <span className="font-medium text-foreground">{formatCurrency(detail.targetAmount)}</span>
                  {matchedGoal?.monthsToFund !== null && matchedGoal?.monthsToFund !== undefined && (
                    <> · {matchedGoal.monthsToFund === 0 ? 'Now' : `${matchedGoal.monthsToFund}mo`}</>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </ChartTooltip>
  );
}

function getGoalAchievedInfo(goal: GoalProjection, refDate = new Date()): {
  isCompleted: boolean;
  isAchieved: boolean;
  achievedYM: string | null;
  achievedMonths: number | null;
} {
  const isCompleted = goal.status === 'completed';
  const isAchieved = isCompleted || goal.isFunded;
  const fallbackYM = addMonthsYM(refDate.getUTCFullYear(), refDate.getUTCMonth() + 1, 0);
  let achievedYM: string | null = null;
  if (goal.achievedDate) {
    achievedYM = goal.achievedDate.slice(0, 7);
  } else if (isAchieved && goal.targetDate && (getMonthsUntilDate(goal.targetDate, refDate) ?? 1) <= 0) {
    achievedYM = goal.targetDate.slice(0, 7);
  } else if (isAchieved) {
    achievedYM = fallbackYM;
  }
  const achievedMonths = achievedYM
    ? Math.min(0, getMonthsUntilDate(achievedYM, refDate) ?? 0)
    : null;
  return { isCompleted, isAchieved, achievedYM, achievedMonths };
}

function getPaceStatus(goal: GoalProjection, refDate = new Date()): {
  label: string;
  tone: 'positive' | 'warning' | 'neutral';
  isBehindTarget: boolean;
  targetMonths: number | null;
} {
  const targetMonths = getMonthsUntilDate(goal.targetDate, refDate);
  if (goal.status === 'completed') {
    return { label: 'Achieved', tone: 'positive', isBehindTarget: false, targetMonths };
  }
  if (goal.isFunded) {
    return { label: 'Funded', tone: 'positive', isBehindTarget: false, targetMonths };
  }
  if (goal.willFund && goal.monthsToFund !== null) {
    if (targetMonths !== null) {
      const delta = targetMonths - goal.monthsToFund;
      if (delta > 0) {
        return { label: `${delta}mo early`, tone: 'positive', isBehindTarget: false, targetMonths };
      }
      if (delta === 0) {
        return { label: 'On target', tone: 'positive', isBehindTarget: false, targetMonths };
      }
      return { label: `${Math.abs(delta)}mo behind`, tone: 'warning', isBehindTarget: true, targetMonths };
    }
    return {
      label: formatMonthYearUTC(goal.projectedFundDate),
      tone: 'neutral',
      isBehindTarget: false,
      targetMonths,
    };
  }
  if (!goal.linkedAccountId && goal.monthlyContribution <= 0) {
    return { label: 'Set $/mo', tone: 'warning', isBehindTarget: true, targetMonths };
  }
  return { label: '10+ yrs', tone: 'warning', isBehindTarget: true, targetMonths };
}

const HEADER_H = 36;
const GROUP_HEADER_H = 32;
const GOAL_ROW_H = 50;
const BAR_H = 20;

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

function formatCompactMonthYear(ym: string | null | undefined): string {
  if (!ym) return '';
  const yr = parseInt(ym.slice(0, 4), 10);
  const mo = parseInt(ym.slice(5, 7), 10);
  if (isNaN(yr) || isNaN(mo) || mo < 1 || mo > 12) return formatMonthYearUTC(ym, 'short');
  return `${SHORT_MONTHS[mo - 1]} '${String(yr).slice(-2)}`;
}

function buildSmoothOrthogonalPath(points: Array<{ x: number; y: number }>, radius = 4): string {
  if (points.length < 2) return '';
  let d = `M ${round2(points[0].x)} ${round2(points[0].y)}`;
  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const next = points[i + 1];
    const dx1 = curr.x - prev.x;
    const dy1 = curr.y - prev.y;
    const dx2 = next.x - curr.x;
    const dy2 = next.y - curr.y;
    const len1 = Math.hypot(dx1, dy1);
    const len2 = Math.hypot(dx2, dy2);
    const r = Math.min(radius, len1 / 2, len2 / 2);
    if (r < 0.5) {
      d += ` L ${round2(curr.x)} ${round2(curr.y)}`;
      continue;
    }
    const sx = curr.x - (dx1 / len1) * r;
    const sy = curr.y - (dy1 / len1) * r;
    const ex = curr.x + (dx2 / len2) * r;
    const ey = curr.y + (dy2 / len2) * r;
    d += ` L ${round2(sx)} ${round2(sy)} Q ${round2(curr.x)} ${round2(curr.y)} ${round2(ex)} ${round2(ey)}`;
  }
  const last = points[points.length - 1];
  d += ` L ${round2(last.x)} ${round2(last.y)}`;
  return d;
}

function getBarTooltipText(
  goal: GoalProjection,
  pctFunded: number,
  startYear: number,
  startMonth: number,
  refDate: Date
): string {
  const parts: string[] = [
    goal.goalName,
    `${formatCurrency(goal.allocatedAmount)} / ${formatCurrency(goal.targetAmount)} (${pctFunded.toFixed(0)}%)`,
  ];
  const { isCompleted, isAchieved, achievedYM, achievedMonths } = getGoalAchievedInfo(goal, refDate);
  if (isCompleted) {
    parts.push(achievedYM ? `Achieved: ${formatMonthYearUTC(achievedYM)}` : 'Status: Achieved');
  } else if (isAchieved) {
    parts.push(
      achievedYM && achievedMonths !== null && achievedMonths < 0
        ? `Funded: ${formatMonthYearUTC(achievedYM)}`
        : 'Status: Funded'
    );
  } else if (goal.fundingStartMonth !== null) {
    const startLabel =
      goal.fundingStartMonth === 0
        ? 'Today'
        : formatMonthYearUTC(addMonthsYM(startYear, startMonth, goal.fundingStartMonth));
    const endLabel = goal.projectedFundDate ? formatMonthYearUTC(goal.projectedFundDate) : '10+ yrs';
    parts.push(`Window: ${startLabel} → ${endLabel}`);
  }
  if (goal.targetDate && !isCompleted) {
    parts.push(`Target: ${formatMonthYearUTC(goal.targetDate.slice(0, 7))}`);
  }
  if (goal.type !== 'payoff' && goal.linkedAccountId) {
    parts.push(goal.spendOnCompletion ? 'Spends on completion' : 'Stays earmarked');
  }
  if (goal.expectedAnnualReturn > 0) {
    parts.push(`${goal.expectedAnnualReturn}%/yr return`);
  }
  return parts.join(' · ');
}

interface GanttGroup {
  key: string;
  label: string;
  sublabel: string | null;
  allFundedBy: string | null;
  isAccountGroup: boolean;
  hasMultipleActiveGoals: boolean;
  goals: GoalProjection[];
}

type GanttRenderRow =
  | {
      kind: 'group';
      key: string;
      group: GanttGroup;
      yTop: number;
      height: number;
    }
  | {
      kind: 'goal';
      key: string;
      groupKey: string;
      isAccountGroup: boolean;
      hasMultipleActiveGoals: boolean;
      priorityIndex: number | null;
      colorIndex: number;
      goal: GoalProjection;
      rowIndex: number;
      yTop: number;
      height: number;
      centerY: number;
    };

interface GoalBarGeometry {
  goal: GoalProjection;
  centerY: number;
  startX: number;
  endX: number;
  barW: number;
  hasCompletedSpanBar: boolean;
  isCompleted: boolean;
  isAchieved: boolean;
  achievedYM: string | null;
  achievedMonths: number | null;
  isBeforeView: boolean;
  isBeyondView: boolean;
  progressW: number;
  hasTargetPin: boolean;
  targetX: number;
  isOverdue: boolean;
  hasOverrun: boolean;
  accentColor: string;
  dotColor: string;
  pace: ReturnType<typeof getPaceStatus>;
  pctFunded: number;
}

function getPacePillClass(tone: 'positive' | 'warning' | 'neutral'): string {
  const toneClass =
    tone === 'positive'
      ? 'bg-status-positive/10 text-status-positive border-status-positive/20'
      : tone === 'warning'
        ? 'bg-amber-500/10 text-amber-500 border-amber-500/20'
        : 'bg-primary/10 text-primary border-primary/20';
  return `text-micro font-semibold px-2 py-0.5 rounded-full border shrink-0 whitespace-nowrap leading-none ${toneClass}`;
}

function getTimelineStepMonths(viewMonths: number, isNarrow: boolean): number {
  if (viewMonths <= 6) return 1;
  if (viewMonths <= 12) return isNarrow ? 3 : 2;
  if (viewMonths <= 24) return isNarrow ? 6 : 3;
  if (viewMonths <= 36) return isNarrow ? 12 : 6;
  if (viewMonths <= 60) return 12;
  return 24;
}

function GoalTimelineGantt({
  accounts,
  unlinkedGoals,
  completedGoals,
  selectedAccountId,
  horizon,
  isMobile,
}: {
  accounts: AccountProjection[];
  unlinkedGoals: GoalProjection[];
  completedGoals: GoalProjection[];
  selectedAccountId: string;
  horizon: HorizonOption;
  isMobile: boolean;
}) {
  const uid = useId().replace(/:/g, '');
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [trackWidth, setTrackWidth] = useState(520);
  const [hoveredGoalId, setHoveredGoalId] = useState<string | null>(null);

  useEffect(() => {
    const el = trackRef.current;
    if (!el) return undefined;
    const updateWidth = () => {
      const w = el.clientWidth;
      if (w > 0) setTrackWidth(Math.round(w));
    };
    updateWidth();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect?.width ?? el.clientWidth;
      if (w > 0) setTrackWidth(Math.round(w));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [isMobile]);

  const now = useMemo(() => new Date(), []);
  const startYear = now.getUTCFullYear();
  const startMonth = now.getUTCMonth() + 1;

  const { groups, allGoals } = useMemo(() => {
    const rawGroups: GanttGroup[] = [];
    const shownAccounts =
      selectedAccountId === 'all'
        ? accounts
        : accounts.filter((a) => a.accountId === selectedAccountId);

    const trackableCompleted = completedGoals.filter((g) => {
      if (!(g.targetAmount > 0 || g.type === 'payoff')) return false;
      if (selectedAccountId !== 'all' && g.linkedAccountId !== selectedAccountId) return false;
      return true;
    });
    const usedCompletedIds = new Set<string>();
    const sortByAchievedAsc = (a: GoalProjection, b: GoalProjection) => {
      const aM = getGoalAchievedInfo(a, now).achievedMonths ?? 0;
      const bM = getGoalAchievedInfo(b, now).achievedMonths ?? 0;
      return aM - bM || a.sortOrder - b.sortOrder;
    };

    for (const acct of shownAccounts) {
      const acctActiveGoals = acct.goals.filter((g) => g.targetAmount > 0 || g.type === 'payoff');
      const acctCompleted = trackableCompleted
        .filter((g) => g.linkedAccountId === acct.accountId)
        .sort(sortByAchievedAsc);
      acctCompleted.forEach((g) => usedCompletedIds.add(g.goalId));

      const combinedGoals = [...acctCompleted, ...acctActiveGoals];
      if (combinedGoals.length > 0) {
        const allAcctFunded = acctActiveGoals.every((g) => g.isFunded);
        const sublabel = acct.monthlyInflow <= 0 && allAcctFunded ? null : `${formatCurrency(acct.monthlyInflow)}/mo`;
        rawGroups.push({
          key: `acct_${acct.accountId}`,
          label: acct.accountName,
          sublabel,
          allFundedBy: acct.allFundedBy,
          isAccountGroup: true,
          hasMultipleActiveGoals: acctActiveGoals.length > 1,
          goals: combinedGoals,
        });
      }
    }

    if (selectedAccountId === 'all') {
      const manual = unlinkedGoals.filter((g) => g.targetAmount > 0 || g.type === 'payoff');
      if (manual.length > 0) {
        rawGroups.push({
          key: 'unlinked',
          label: 'Manual Goals',
          sublabel: null,
          allFundedBy: null,
          isAccountGroup: false,
          hasMultipleActiveGoals: manual.length > 1,
          goals: manual,
        });
      }

      const remainingCompleted = trackableCompleted
        .filter((g) => !usedCompletedIds.has(g.goalId))
        .sort(sortByAchievedAsc);
      if (remainingCompleted.length > 0) {
        rawGroups.push({
          key: 'achieved',
          label: 'Achieved Goals',
          sublabel: null,
          allFundedBy: null,
          isAccountGroup: false,
          hasMultipleActiveGoals: false,
          goals: remainingCompleted,
        });
      }
    }

    return {
      groups: rawGroups,
      allGoals: rawGroups.flatMap((grp) => grp.goals),
    };
  }, [accounts, unlinkedGoals, completedGoals, selectedAccountId, now]);

  const { viewStartMonth, viewEndMonth, rawAxisTicks } = useMemo(() => {
    let computedEnd = 36;
    if (horizon === '1y') computedEnd = 12;
    else if (horizon === '3y') computedEnd = 36;
    else if (horizon === '5y') computedEnd = 60;
    else if (horizon === '10y') computedEnd = 120;
    else {
      let highestFutureMonth = 0;
      for (const g of allGoals) {
        if (g.status === 'completed') continue;
        if (g.willFund && g.monthsToFund !== null && g.monthsToFund > 0) {
          highestFutureMonth = Math.max(highestFutureMonth, g.monthsToFund);
          const tm = getMonthsUntilDate(g.targetDate, now);
          if (tm !== null && tm > 0 && tm <= 120) {
            highestFutureMonth = Math.max(highestFutureMonth, tm);
          }
        }
      }
      if (highestFutureMonth <= 0) {
        computedEnd = 36;
      } else {
        const padded = Math.ceil(highestFutureMonth * 1.2);
        const presets = [6, 9, 12, 18, 24, 36, 48, 60, 84, 120];
        computedEnd = presets.find((p) => p >= padded) ?? 120;
      }
    }

    // Extend timeline into the past when achieved goals or in-progress active goals have past dates
    let earliestPastMonth = 0;
    for (const g of allGoals) {
      const { isAchieved, achievedMonths } = getGoalAchievedInfo(g, now);
      if (isAchieved) {
        if (achievedMonths !== null && achievedMonths < 0) {
          earliestPastMonth = Math.min(earliestPastMonth, achievedMonths);
        }
      } else {
        const pct = calcGoalProgress(g.targetAmount, g.allocatedAmount, g.type, g.initialAmount);
        if ((g.fundingStartMonth ?? 0) === 0 && pct > 0 && g.createdAt) {
          const createdMonths = getMonthsUntilDate(g.createdAt, now);
          if (createdMonths !== null && createdMonths < 0) {
            earliestPastMonth = Math.min(earliestPastMonth, Math.max(-12, createdMonths));
          }
        }
      }
    }

    let computedStart = 0;
    if (earliestPastMonth < 0) {
      const absPast = Math.abs(earliestPastMonth);
      const neededPast = absPast + Math.max(2, Math.ceil(absPast * 0.15));
      const maxPast = horizon === 'auto' ? 60 : Math.min(60, Math.ceil(computedEnd * 1.2));
      computedStart = -Math.min(neededPast, maxPast);
      if (horizon === 'auto') {
        computedEnd = Math.max(computedEnd, Math.min(24, Math.abs(computedStart)));
      }
    }

    const totalSpan = Math.max(1, computedEnd - computedStart);
    const isNarrow = trackWidth < 360;
    const ticks: Array<{ month: number; label: string }> = [];

    if (totalSpan >= 48) {
      const yearStep = totalSpan > 72 || isNarrow ? 2 : 1;
      ticks.push({ month: 0, label: 'Today' });
      for (let m = computedStart; m <= computedEnd; m++) {
        if (m === 0) continue;
        const ym = addMonthsYM(startYear, startMonth, m);
        const yr = parseInt(ym.slice(0, 4), 10);
        const mo = parseInt(ym.slice(5, 7), 10);
        if (mo === 1 && yr % yearStep === 0) {
          ticks.push({ month: m, label: String(yr) });
        }
      }
      ticks.sort((a, b) => a.month - b.month);
    } else {
      const step = getTimelineStepMonths(totalSpan, isNarrow);
      const monthPositions: number[] = [];
      for (let m = -step; m >= computedStart; m -= step) {
        monthPositions.push(m);
      }
      monthPositions.push(0);
      for (let m = step; m <= computedEnd; m += step) {
        monthPositions.push(m);
      }
      monthPositions.sort((a, b) => a - b);

      let lastYear: number | null = null;
      for (const m of monthPositions) {
        if (m === 0) {
          ticks.push({ month: 0, label: 'Today' });
          continue;
        }
        const ym = addMonthsYM(startYear, startMonth, m);
        const yr = parseInt(ym.slice(0, 4), 10);
        const mo = parseInt(ym.slice(5, 7), 10);
        const showYear = lastYear === null || yr !== lastYear;
        lastYear = yr;
        const mon = SHORT_MONTHS[mo - 1] ?? '';
        ticks.push({
          month: m,
          label: showYear ? `${mon} '${String(yr).slice(-2)}` : mon,
        });
      }
    }

    return { viewStartMonth: computedStart, viewEndMonth: computedEnd, rawAxisTicks: ticks };
  }, [horizon, allGoals, now, startYear, startMonth, trackWidth]);

  const { rows, totalBodyHeight, goalById } = useMemo(() => {
    const renderRows: GanttRenderRow[] = [];
    const byId = new Map<string, GoalProjection>();
    let yCursor = 0;
    let rowIdx = 0;
    let colorIdx = 0;
    const useGroupHeaders = groups.length > 1 || (groups[0]?.isAccountGroup ?? false);

    for (const grp of groups) {
      if (useGroupHeaders) {
        renderRows.push({
          kind: 'group',
          key: grp.key,
          group: grp,
          yTop: yCursor,
          height: GROUP_HEADER_H,
        });
        yCursor += GROUP_HEADER_H;
      }

      let activePriorityIdx = 0;
      grp.goals.forEach((goal) => {
        byId.set(goal.goalId, goal);
        const isCompleted = goal.status === 'completed';
        const priorityIndex = !isCompleted ? ++activePriorityIdx : null;
        renderRows.push({
          kind: 'goal',
          key: goal.goalId,
          groupKey: grp.key,
          isAccountGroup: grp.isAccountGroup,
          hasMultipleActiveGoals: grp.hasMultipleActiveGoals,
          priorityIndex,
          colorIndex: colorIdx,
          goal,
          rowIndex: rowIdx,
          yTop: yCursor,
          height: GOAL_ROW_H,
          centerY: yCursor + GOAL_ROW_H / 2,
        });
        yCursor += GOAL_ROW_H;
        rowIdx += 1;
        colorIdx += 1;
      });
    }

    return { rows: renderRows, totalBodyHeight: yCursor, goalById: byId };
  }, [groups]);

  if (allGoals.length === 0) {
    return (
      <div className="py-8 text-center text-xs text-muted-foreground">
        No goals match the selected filter.
      </div>
    );
  }

  const padLeft = 16;
  const padRight = 16;
  const innerW = Math.max(120, trackWidth - padLeft - padRight);
  const totalSpanMonths = Math.max(1, viewEndMonth - viewStartMonth);
  const monthToX = (m: number): number => {
    const clamped = Math.max(viewStartMonth, Math.min(viewEndMonth, m));
    return round2(padLeft + ((clamped - viewStartMonth) / totalSpanMonths) * innerW);
  };
  const todayX = monthToX(0);

  const goalGeometryById = new Map<string, GoalBarGeometry>();
  for (const row of rows) {
    if (row.kind !== 'goal') continue;
    const g = row.goal;
    const pace = getPaceStatus(g, now);
    const { isCompleted, isAchieved, achievedYM, achievedMonths } = getGoalAchievedInfo(g, now);
    const pctFunded = isCompleted
      ? 100
      : calcGoalProgress(g.targetAmount, g.allocatedAmount, g.type, g.initialAmount);
    const createdMonths = g.createdAt ? getMonthsUntilDate(g.createdAt, now) : null;

    if (isAchieved) {
      const targetAchievedM = achievedMonths ?? 0;
      const isBeforeView = targetAchievedM < viewStartMonth;
      const endX = isBeforeView ? padLeft + 10 : monthToX(targetAchievedM);
      const hasCompletedSpanBar =
        createdMonths !== null && createdMonths < targetAchievedM && !isBeforeView;
      const startX = hasCompletedSpanBar
        ? monthToX(Math.max(viewStartMonth, createdMonths!))
        : endX;
      const barW = hasCompletedSpanBar ? Math.max(0, endX - startX) : 0;

      goalGeometryById.set(g.goalId, {
        goal: g,
        centerY: row.centerY,
        startX,
        endX,
        barW,
        hasCompletedSpanBar,
        isCompleted,
        isAchieved: true,
        achievedYM,
        achievedMonths: targetAchievedM,
        isBeforeView,
        isBeyondView: false,
        progressW: barW,
        hasTargetPin: false,
        targetX: 0,
        isOverdue: false,
        hasOverrun: false,
        accentColor: 'var(--color-status-positive)',
        dotColor: 'var(--color-status-positive)',
        pace,
        pctFunded,
      });
      continue;
    }

    const isBeyondView = !g.willFund || (g.monthsToFund !== null && g.monthsToFund > viewEndMonth);
    const rawStartM = g.fundingStartMonth ?? 0;
    const stretchIntoPast =
      viewStartMonth < 0 &&
      rawStartM === 0 &&
      pctFunded > 0 &&
      createdMonths !== null &&
      createdMonths < 0;
    const startM = stretchIntoPast
      ? Math.max(viewStartMonth, createdMonths!)
      : Math.min(viewEndMonth, Math.max(viewStartMonth, rawStartM));
    const endM =
      g.willFund && g.monthsToFund !== null
        ? Math.min(viewEndMonth, g.monthsToFund)
        : viewEndMonth;

    const minBarW = 24;
    const rawStartX = monthToX(startM);
    const startX = Math.min(trackWidth - padRight - minBarW, rawStartX);
    const rawEndX = monthToX(endM);
    const endX = Math.min(trackWidth - padRight, Math.max(startX + minBarW, rawEndX));
    const barW = Math.max(0, endX - startX);
    const progressW = stretchIntoPast
      ? Math.min(barW, Math.max(6, round2(todayX - startX)))
      : pctFunded > 0
        ? Math.min(barW, Math.max(6, round2((pctFunded / 100) * barW)))
        : 0;

    const hasTargetPin =
      pace.targetMonths !== null &&
      pace.targetMonths >= viewStartMonth &&
      pace.targetMonths <= viewEndMonth;
    const targetX = hasTargetPin && pace.targetMonths !== null ? monthToX(pace.targetMonths) : 0;
    const isOverdue = pace.targetMonths !== null && pace.targetMonths < viewStartMonth;
    const hasOverrun =
      hasTargetPin &&
      pace.targetMonths !== null &&
      !isBeyondView &&
      endM > pace.targetMonths &&
      targetX < endX;

    const accentColor = CHART_COLOR_VARS[row.colorIndex % CHART_COLOR_VARS.length];
    const dotColor = pace.isBehindTarget
      ? 'var(--color-status-warning)'
      : g.spendOnCompletion
        ? 'var(--color-chart-4)'
        : 'var(--color-status-positive)';

    goalGeometryById.set(g.goalId, {
      goal: g,
      centerY: row.centerY,
      startX,
      endX,
      barW,
      hasCompletedSpanBar: false,
      isCompleted: false,
      isAchieved: false,
      achievedYM: null,
      achievedMonths: null,
      isBeforeView: false,
      isBeyondView,
      progressW,
      hasTargetPin,
      targetX,
      isOverdue,
      hasOverrun,
      accentColor,
      dotColor,
      pace,
      pctFunded,
    });
  }

  const dependencyEdges: Array<{
    key: string;
    fromId: string;
    toId: string;
    pathD: string;
    isHighlighted: boolean;
  }> = [];

  for (const row of rows) {
    if (row.kind !== 'goal') continue;
    const g = row.goal;
    if (!g.dependsOnGoalId) continue;
    const predGeom = goalGeometryById.get(g.dependsOnGoalId);
    const currGeom = goalGeometryById.get(g.goalId);
    if (!predGeom || !currGeom || predGeom.isAchieved) continue;

    const x1 = predGeom.endX + 2;
    const y1 = predGeom.centerY;
    const x2 = currGeom.startX - 3;
    const y2 = currGeom.centerY;
    const isHighlighted =
      hoveredGoalId === g.goalId || hoveredGoalId === g.dependsOnGoalId;

    let pathPoints: Array<{ x: number; y: number }>;
    if (currGeom.startX >= predGeom.endX + 16) {
      const turnX = round2(predGeom.endX + Math.min(14, (currGeom.startX - predGeom.endX) / 2));
      pathPoints = [
        { x: x1, y: y1 },
        { x: turnX, y: y1 },
        { x: turnX, y: y2 },
        { x: x2, y: y2 },
      ];
    } else {
      const exitX = round2(Math.min(trackWidth - 6, predGeom.endX + 9));
      const midY = round2((y1 + y2) / 2);
      const entryX = round2(Math.max(4, currGeom.startX - 11));
      pathPoints = [
        { x: x1, y: y1 },
        { x: exitX, y: y1 },
        { x: exitX, y: midY },
        { x: entryX, y: midY },
        { x: entryX, y: y2 },
        { x: x2, y: y2 },
      ];
    }
    const pathD = buildSmoothOrthogonalPath(pathPoints, 4.5);

    dependencyEdges.push({
      key: `dep_${g.dependsOnGoalId}_${g.goalId}`,
      fromId: g.dependsOnGoalId,
      toId: g.goalId,
      pathD,
      isHighlighted,
    });
  }

  // Pixel-spacing collision filter expanding outward from Today so Today is never dropped
  const minGapLeft = isMobile ? 42 : 44;
  const minGapRight = viewStartMonth < 0 ? (isMobile ? 42 : 44) : isMobile ? 46 : 52;
  const minTickGap = isMobile ? 44 : 52;
  const todayTick = { month: 0, label: 'Today', x: todayX };
  const pastKept: Array<{ month: number; label: string; x: number }> = [];
  let prevLeftX = todayX;
  for (let i = rawAxisTicks.length - 1; i >= 0; i--) {
    const tick = rawAxisTicks[i];
    if (tick.month >= 0) continue;
    const x = monthToX(tick.month);
    if (x < padLeft) continue;
    const minRequired = pastKept.length === 0 ? minGapLeft : minTickGap;
    if (prevLeftX - x >= minRequired) {
      pastKept.push({ ...tick, x });
      prevLeftX = x;
    }
  }
  pastKept.reverse();

  const futureKept: Array<{ month: number; label: string; x: number }> = [];
  let prevRightX = todayX;
  for (const tick of rawAxisTicks) {
    if (tick.month <= 0) continue;
    const x = monthToX(tick.month);
    if (x > trackWidth - padRight) continue;
    const minRequired = futureKept.length === 0 ? minGapRight : minTickGap;
    if (x - prevRightX >= minRequired) {
      futureKept.push({ ...tick, x });
      prevRightX = x;
    }
  }

  const axisTicks = [...pastKept, todayTick, ...futureKept];
  const getTickAnchor = (x: number, isToday: boolean): 'start' | 'middle' | 'end' => {
    const threshold = isToday ? 24 : 20;
    if (x < padLeft + threshold) return 'start';
    if (x > trackWidth - padRight - threshold) return 'end';
    return 'middle';
  };

  const hasAnyTargetPin = Array.from(goalGeometryById.values()).some((geom) => geom.hasTargetPin);
  const hasAnyBehindTarget = Array.from(goalGeometryById.values()).some(
    (geom) => geom.hasOverrun || geom.isBeyondView
  );

  return (
    <div className="space-y-3">
      {/* Desktop: Unified Two-Pane Bar Gantt Chart | Mobile: Full-Width Stacked Gantt Cards */}
      {isMobile ? (
        <div className="rounded-xl border border-border/60 bg-card overflow-hidden">
          <div className="px-3 py-2 border-b border-border/60 bg-muted/25">
            <div ref={trackRef} className="w-full">
              <svg
                width={trackWidth}
                height={24}
                viewBox={`0 0 ${trackWidth} 24`}
                className="block w-full select-none"
                aria-hidden="true"
              >
                {axisTicks.map((tick) => {
                  const anchor = getTickAnchor(tick.x, tick.month === 0);
                  return (
                    <text
                      key={`mob_tick_${tick.month}`}
                      x={tick.x}
                      y={16}
                      fontSize={10}
                      fontWeight={tick.month === 0 ? 700 : 500}
                      fill={
                        tick.month === 0 ? 'var(--color-primary)' : 'var(--color-muted-foreground)'
                      }
                      textAnchor={anchor}
                    >
                      {tick.label}
                    </text>
                  );
                })}
              </svg>
            </div>
          </div>

          {groups.map((grp) => (
            <div key={`mob_${grp.key}`}>
              {(groups.length > 1 || grp.isAccountGroup) && (
                <div className="px-3 py-1.5 bg-muted/35 border-b border-border/50 flex items-center justify-between gap-2 text-micro">
                  <span className="font-bold uppercase tracking-wider text-foreground truncate">
                    {grp.label}
                  </span>
                  {grp.sublabel && (
                    <span className="text-muted-foreground font-medium tabular-nums blur-number shrink-0">
                      {grp.hasMultipleActiveGoals ? `${grp.sublabel} · Waterfall priority` : grp.sublabel}
                    </span>
                  )}
                </div>
              )}

              {grp.goals.map((g, idx) => {
                const geom = goalGeometryById.get(g.goalId);
                if (!geom) return null;
                const depGoal = g.dependsOnGoalId ? goalById.get(g.dependsOnGoalId) : null;
                const matchedRow = rows.find((r) => r.kind === 'goal' && r.goal.goalId === g.goalId);
                const priorityIndex =
                  matchedRow && matchedRow.kind === 'goal' ? matchedRow.priorityIndex : null;
                const dotClass = geom.isAchieved
                  ? 'bg-status-positive'
                  : CHART_BG_CLASSES[
                      (matchedRow && matchedRow.kind === 'goal' ? matchedRow.colorIndex : idx) %
                        CHART_BG_CLASSES.length
                    ];
                const completionLabel = geom.isAchieved
                  ? geom.achievedMonths !== null && geom.achievedMonths < 0 && geom.achievedYM
                    ? formatCompactMonthYear(geom.achievedYM)
                    : geom.pace.label
                  : geom.isBeyondView
                    ? geom.pace.label
                    : g.projectedFundDate
                      ? formatCompactMonthYear(g.projectedFundDate)
                      : geom.pace.label;
                const tooltipText = getBarTooltipText(g, geom.pctFunded, startYear, startMonth, now);
                const mobClipId = `${uid}-mob-${g.goalId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
                const approxW = completionLabel.length * 6.2 + 8;
                const showAchievedDate =
                  geom.isAchieved && geom.achievedMonths !== null && geom.achievedMonths < 0 && Boolean(geom.achievedYM);
                const achievedDateRight = showAchievedDate && geom.endX + approxW + 14 <= trackWidth - 4;
                const canPlaceRight =
                  !geom.isAchieved && !geom.isBeyondView && geom.endX + approxW + 14 <= trackWidth - 4;
                const canPlaceInside =
                  !geom.isAchieved &&
                  !geom.isBeyondView &&
                  !canPlaceRight &&
                  geom.barW >= approxW + 18 &&
                  geom.endX - (geom.startX + geom.progressW) >= approxW + 10;

                return (
                  <div
                    key={`mob_row_${g.goalId}`}
                    className="w-full px-3 py-2.5 border-b border-border/35 last:border-b-0 text-left space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2 min-w-0">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className={cn('w-2 h-2 rounded-full shrink-0', dotClass)} />
                        {grp.isAccountGroup && grp.hasMultipleActiveGoals && priorityIndex !== null && (
                          <span className="text-micro font-bold text-muted-foreground bg-muted px-1 rounded shrink-0">
                            #{priorityIndex}
                          </span>
                        )}
                        <span className="text-xs font-semibold text-foreground truncate">
                          {g.goalName}
                        </span>
                      </div>
                      <span className={getPacePillClass(geom.pace.tone)}>{geom.pace.label}</span>
                    </div>

                    <div className="flex items-center justify-between gap-2 text-micro text-muted-foreground min-w-0">
                      <span className="tabular-nums blur-number truncate">
                        {formatCurrency(g.allocatedAmount)} / {formatCurrency(g.targetAmount)} ·{' '}
                        {geom.pctFunded.toFixed(0)}%
                      </span>
                      {depGoal && (
                        <span className="inline-flex items-center gap-0.5 text-primary/90 truncate shrink-0">
                          <CornerDownRight className="w-3 h-3 shrink-0" />
                          <span className="truncate">After: {depGoal.goalName}</span>
                        </span>
                      )}
                    </div>

                    <svg
                      width={trackWidth}
                      height={26}
                      viewBox={`0 0 ${trackWidth} 26`}
                      className="block w-full select-none"
                      role="img"
                      data-testid="gantt-bar"
                      aria-label={`${g.goalName}: ${completionLabel}`}
                    >
                      <title>{tooltipText}</title>
                      <defs>
                        <clipPath id={mobClipId}>
                          <rect x={geom.startX} y={4} width={geom.barW} height={18} rx={5} />
                        </clipPath>
                      </defs>
                      {viewStartMonth < 0 && todayX > padLeft && (
                        <rect
                          x={0}
                          y={0}
                          width={todayX}
                          height={26}
                          fill="var(--color-muted)"
                          fillOpacity={0.14}
                        />
                      )}
                      {axisTicks.map((tick) => (
                        <line
                          key={`mob_grid_${g.goalId}_${tick.month}`}
                          x1={tick.x}
                          y1={0}
                          x2={tick.x}
                          y2={26}
                          stroke={
                            tick.month === 0 ? 'var(--color-primary)' : 'var(--color-border)'
                          }
                          strokeWidth={tick.month === 0 ? 1.5 : 1}
                          opacity={tick.month === 0 ? 0.65 : 0.28}
                        />
                      ))}
                      {!geom.isAchieved && geom.startX > todayX + 4 && (
                        <line
                          x1={todayX}
                          y1={13}
                          x2={geom.startX}
                          y2={13}
                          stroke="var(--color-muted-foreground)"
                          strokeWidth={1.25}
                          strokeDasharray="3 3"
                          opacity={0.55}
                        />
                      )}
                      {geom.isAchieved ? (
                        <g>
                          {geom.hasCompletedSpanBar && (
                            <rect
                              x={geom.startX}
                              y={4}
                              width={geom.barW}
                              height={18}
                              rx={5}
                              fill="var(--color-status-positive)"
                              fillOpacity={0.78}
                            />
                          )}
                          {geom.isBeforeView && (
                            <polygon
                              points={`${padLeft + 2},9 ${padLeft - 4},13 ${padLeft + 2},17`}
                              fill="var(--color-status-positive)"
                              opacity={0.85}
                            />
                          )}
                          <circle
                            cx={geom.endX}
                            cy={13}
                            r={8}
                            fill="var(--color-status-positive)"
                          />
                          <path
                            d={`M ${geom.endX - 3.5} 13 L ${geom.endX - 1} 15.5 L ${geom.endX + 3.8} 10.5`}
                            fill="none"
                            stroke="white"
                            strokeWidth={1.75}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                          {showAchievedDate && (
                            <text
                              x={achievedDateRight ? geom.endX + 12 : geom.endX - 12}
                              y={16.5}
                              fontSize={10}
                              fontWeight={600}
                              fill="var(--color-status-positive)"
                              textAnchor={achievedDateRight ? 'start' : 'end'}
                            >
                              {completionLabel}
                            </text>
                          )}
                        </g>
                      ) : (
                        <g>
                          <rect
                            x={geom.startX}
                            y={4}
                            width={geom.barW}
                            height={18}
                            rx={5}
                            fill={geom.isBeyondView ? 'var(--color-status-warning)' : geom.accentColor}
                            fillOpacity={geom.isBeyondView ? 0.1 : 0.16}
                            stroke={geom.isBeyondView ? 'var(--color-status-warning)' : geom.accentColor}
                            strokeOpacity={geom.isBeyondView ? 0.45 : 0.4}
                            strokeWidth={1}
                            strokeDasharray={geom.isBeyondView ? '4 3' : undefined}
                          />
                          <g clipPath={`url(#${mobClipId})`}>
                            {geom.progressW > 0 && (
                              <rect
                                x={geom.startX}
                                y={4}
                                width={geom.progressW}
                                height={18}
                                fill={geom.accentColor}
                                fillOpacity={0.85}
                              />
                            )}
                            {geom.hasOverrun && (
                              <rect
                                x={Math.max(geom.startX, geom.targetX)}
                                y={4}
                                width={Math.max(2, geom.endX - Math.max(geom.startX, geom.targetX))}
                                height={18}
                                fill="var(--color-status-warning)"
                                fillOpacity={0.32}
                              />
                            )}
                          </g>
                          {geom.isBeyondView ? (
                            <polygon
                              points={`${geom.endX - 9},9 ${geom.endX - 3},13 ${geom.endX - 9},17`}
                              fill="var(--color-status-warning)"
                              opacity={0.85}
                            />
                          ) : (
                            <circle
                              cx={geom.endX}
                              cy={13}
                              r={4}
                              fill={geom.dotColor}
                              stroke="var(--color-card)"
                              strokeWidth={1.5}
                            />
                          )}
                          {canPlaceRight && (
                            <text
                              x={geom.endX + 8}
                              y={16.5}
                              fontSize={10}
                              fontWeight={600}
                              fill="var(--color-foreground)"
                            >
                              {completionLabel}
                            </text>
                          )}
                          {canPlaceInside && (
                            <text
                              x={geom.endX - 8}
                              y={16.5}
                              fontSize={10}
                              fontWeight={600}
                              fill="var(--color-foreground)"
                              textAnchor="end"
                            >
                              {completionLabel}
                            </text>
                          )}
                        </g>
                      )}
                      {geom.hasTargetPin && (
                        <g>
                          <line
                            x1={geom.targetX}
                            y1={2}
                            x2={geom.targetX}
                            y2={24}
                            stroke="var(--color-foreground)"
                            strokeWidth={1.25}
                            strokeDasharray="2 2"
                            opacity={0.7}
                          />
                          <polygon
                            points={`${geom.targetX},1 ${geom.targetX + 3.5},4.5 ${geom.targetX},8 ${geom.targetX - 3.5},4.5`}
                            fill="var(--color-card)"
                            stroke="var(--color-foreground)"
                            strokeWidth={1.25}
                          />
                        </g>
                      )}
                    </svg>
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      ) : (
        <div className="rounded-xl border border-border/60 bg-card overflow-x-auto">
          <div className="min-w-[660px]">
            {/* Aligned Single-Row Column Header */}
            <div className="flex border-b border-border/60 bg-muted/25">
              <div className="w-[248px] lg:w-[292px] shrink-0 h-9 px-3 border-r border-border/60 flex items-center justify-between text-micro font-semibold uppercase tracking-wider text-muted-foreground">
                <span>Goal</span>
                <span>Status</span>
              </div>
              <div ref={trackRef} className="flex-1 min-w-0 h-9">
                <svg
                  width={trackWidth}
                  height={HEADER_H}
                  viewBox={`0 0 ${trackWidth} ${HEADER_H}`}
                  className="block w-full select-none"
                  aria-hidden="true"
                >
                  {axisTicks.map((tick) => {
                    const anchor = getTickAnchor(tick.x, tick.month === 0);
                    if (tick.month === 0) {
                      return (
                        <g key="tick_today">
                          <text
                            x={tick.x}
                            y={22}
                            fontSize={10}
                            fontWeight={700}
                            fill="var(--color-primary)"
                            textAnchor={anchor}
                          >
                            {tick.label}
                          </text>
                          <circle
                            cx={todayX}
                            cy={HEADER_H - 2}
                            r={2.5}
                            fill="var(--color-primary)"
                          />
                        </g>
                      );
                    }
                    return (
                      <text
                        key={`tick_${tick.month}`}
                        x={tick.x}
                        y={22}
                        fontSize={10}
                        fontWeight={500}
                        fill="var(--color-muted-foreground)"
                        textAnchor={anchor}
                      >
                        {tick.label}
                      </text>
                    );
                  })}
                </svg>
              </div>
            </div>

            {/* Synchronized Left Goal List + Right Continuous Dependency SVG Canvas */}
            <div className="flex">
              {/* Left Goal & Progress Pane */}
              <div className="w-[248px] lg:w-[292px] shrink-0 border-r border-border/60 bg-card">
                {rows.map((row) => {
                  if (row.kind === 'group') {
                    return (
                      <div
                        key={row.key}
                        className="h-8 box-border px-3 border-b border-border/50 bg-muted/35 flex items-center justify-between gap-2"
                      >
                        <span
                          className="text-micro font-bold uppercase tracking-wider text-foreground truncate"
                          title={row.group.label}
                        >
                          {row.group.label}
                        </span>
                      </div>
                    );
                  }

                  const g = row.goal;
                  const geom = goalGeometryById.get(g.goalId);
                  const isHovered = hoveredGoalId === g.goalId;
                  const pct = geom?.pctFunded ?? 0;
                  const pace = geom?.pace ?? getPaceStatus(g, now);
                  const depGoal = g.dependsOnGoalId ? goalById.get(g.dependsOnGoalId) : null;
                  const dotClass = geom?.isAchieved
                    ? 'bg-status-positive'
                    : CHART_BG_CLASSES[row.colorIndex % CHART_BG_CLASSES.length];

                  return (
                    <div
                      key={row.key}
                      onMouseEnter={() => setHoveredGoalId(g.goalId)}
                      onMouseLeave={() => setHoveredGoalId(null)}
                      className={cn(
                        'w-full h-[50px] box-border px-3 border-b border-border/35 flex flex-col justify-center gap-0.5 text-left text-xs transition-colors',
                        isHovered && 'bg-muted/25'
                      )}
                    >
                      <div className="flex items-center justify-between gap-1.5 min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span
                            className={cn('w-2 h-2 rounded-full shrink-0', dotClass)}
                            aria-hidden="true"
                          />
                          {row.isAccountGroup && row.hasMultipleActiveGoals && row.priorityIndex !== null && (
                            <span className="text-micro font-bold text-muted-foreground bg-muted px-1 rounded shrink-0">
                              #{row.priorityIndex}
                            </span>
                          )}
                          <span
                            className="text-xs font-semibold text-foreground truncate"
                            title={g.goalName}
                          >
                            {g.goalName}
                          </span>
                        </div>
                        <span className={getPacePillClass(pace.tone)}>{pace.label}</span>
                      </div>

                      <div className="flex items-center justify-between gap-1.5 min-w-0 text-micro text-muted-foreground">
                        <span className="truncate tabular-nums blur-number">
                          {formatCurrency(g.allocatedAmount)} / {formatCurrency(g.targetAmount)} ·{' '}
                          {pct.toFixed(0)}%
                        </span>
                        {depGoal && (
                          <span
                            className="inline-flex items-center gap-0.5 text-micro text-primary/90 truncate max-w-[108px] shrink-0"
                            title={`Queued after ${depGoal.goalName}`}
                          >
                            <CornerDownRight className="w-3 h-3 shrink-0" />
                            <span className="truncate">After: {depGoal.goalName}</span>
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* Right Continuous Gantt Timeline Canvas */}
              <div className="flex-1 min-w-0 bg-card">
                <svg
                  width={trackWidth}
                  height={Math.max(GOAL_ROW_H, totalBodyHeight)}
                  viewBox={`0 0 ${trackWidth} ${Math.max(GOAL_ROW_H, totalBodyHeight)}`}
                  className="block w-full select-none"
                  role="img"
                  aria-label="Goals funding roadmap Gantt chart with dependencies"
                >
                  <defs>
                    <marker
                      id={`${uid}-dep-arrow`}
                      viewBox="0 0 8 8"
                      refX="6"
                      refY="4"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--color-muted-foreground)" />
                    </marker>
                    <marker
                      id={`${uid}-dep-arrow-active`}
                      viewBox="0 0 8 8"
                      refX="6"
                      refY="4"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--color-primary)" />
                    </marker>
                    {rows.map((row) => {
                      if (row.kind !== 'goal') return null;
                      const geom = goalGeometryById.get(row.goal.goalId);
                      if (!geom || geom.isAchieved) return null;
                      const barY = row.centerY - BAR_H / 2;
                      return (
                        <clipPath key={`clip_${row.goal.goalId}`} id={`${uid}-clip-${row.goal.goalId.replace(/[^a-zA-Z0-9_-]/g, '_')}`}>
                          <rect x={geom.startX} y={barY} width={geom.barW} height={BAR_H} rx={5} />
                        </clipPath>
                      );
                    })}
                  </defs>

                  {/* Layer 0: Subtle Past-Region Shading */}
                  {viewStartMonth < 0 && todayX > padLeft && (
                    <rect
                      x={0}
                      y={0}
                      width={todayX}
                      height={totalBodyHeight}
                      fill="var(--color-muted)"
                      fillOpacity={0.14}
                    />
                  )}

                  {/* Layer 1: Group Bands & Horizontal Dividers */}
                  {rows.map((row) => {
                    if (row.kind === 'group') {
                      const activeGoalsInGroup = row.group.goals.filter((g) => g.status !== 'completed');
                      const summaryText = row.group.hasMultipleActiveGoals
                        ? activeGoalsInGroup.every((g) => g.isFunded)
                          ? 'Funded today'
                          : row.group.allFundedBy
                            ? `All funded ${formatCompactMonthYear(row.group.allFundedBy)}`
                            : row.group.isAccountGroup
                              ? 'Long-term horizon'
                              : ''
                        : '';
                      return (
                        <g key={`band_${row.key}`}>
                          <rect
                            x={0}
                            y={row.yTop}
                            width={trackWidth}
                            height={row.height}
                            fill="var(--color-muted)"
                            fillOpacity={0.35}
                          />
                          {row.group.sublabel && (
                            <text
                              x={padLeft}
                              y={row.yTop + 20}
                              fontSize={10}
                              fontWeight={500}
                              fill="var(--color-muted-foreground)"
                            >
                              {row.group.hasMultipleActiveGoals
                                ? `${row.group.sublabel} · Waterfall priority`
                                : row.group.sublabel}
                            </text>
                          )}
                          {summaryText && (
                            <text
                              x={trackWidth - padRight}
                              y={row.yTop + 20}
                              fontSize={10}
                              fontWeight={600}
                              fill="var(--color-muted-foreground)"
                              textAnchor="end"
                            >
                              {summaryText}
                            </text>
                          )}
                          <line
                            x1={0}
                            y1={row.yTop + row.height}
                            x2={trackWidth}
                            y2={row.yTop + row.height}
                            stroke="var(--color-border)"
                            strokeOpacity={0.6}
                            strokeWidth={1}
                          />
                        </g>
                      );
                    }

                    const isHovered = hoveredGoalId === row.goal.goalId;
                    return (
                      <g key={`band_${row.key}`}>
                        {isHovered && (
                          <rect
                            x={0}
                            y={row.yTop}
                            width={trackWidth}
                            height={row.height}
                            fill="var(--color-muted)"
                            fillOpacity={0.25}
                          />
                        )}
                        <line
                          x1={0}
                          y1={row.yTop + row.height}
                          x2={trackWidth}
                          y2={row.yTop + row.height}
                          stroke="var(--color-border)"
                          strokeOpacity={0.35}
                          strokeWidth={1}
                        />
                      </g>
                    );
                  })}

                  {/* Layer 2: Continuous Vertical Gridlines & Today Reference Line */}
                  {axisTicks.map((tick) => (
                    <line
                      key={`vline_${tick.month}`}
                      x1={tick.x}
                      y1={0}
                      x2={tick.x}
                      y2={totalBodyHeight}
                      stroke={tick.month === 0 ? 'var(--color-primary)' : 'var(--color-border)'}
                      strokeWidth={tick.month === 0 ? 1.5 : 1}
                      opacity={tick.month === 0 ? 0.65 : 0.28}
                    />
                  ))}

                  {/* Layer 3: Cross-Row Finish-to-Start Dependency Arrows */}
                  {dependencyEdges.map((edge) => (
                    <path
                      key={edge.key}
                      data-testid="gantt-dependency-arrow"
                      d={edge.pathD}
                      fill="none"
                      stroke={
                        edge.isHighlighted ? 'var(--color-primary)' : 'var(--color-muted-foreground)'
                      }
                      strokeWidth={edge.isHighlighted ? 1.75 : 1.35}
                      opacity={edge.isHighlighted ? 0.95 : 0.45}
                      markerEnd={
                        edge.isHighlighted
                          ? `url(#${uid}-dep-arrow-active)`
                          : `url(#${uid}-dep-arrow)`
                      }
                    />
                  ))}

                  {/* Layer 4: Horizontal Gantt Bars, Progress Fills, Target Pins & Date Labels */}
                  {rows.map((row) => {
                    if (row.kind !== 'goal') return null;
                    const g = row.goal;
                    const geom = goalGeometryById.get(g.goalId);
                    if (!geom) return null;

                    const barY = row.centerY - BAR_H / 2;
                    const clipId = `${uid}-clip-${g.goalId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
                    const completionLabel = geom.isAchieved
                      ? geom.achievedMonths !== null && geom.achievedMonths < 0 && geom.achievedYM
                        ? formatCompactMonthYear(geom.achievedYM)
                        : geom.pace.label
                      : geom.isBeyondView
                        ? geom.pace.label
                        : g.projectedFundDate
                          ? formatCompactMonthYear(g.projectedFundDate)
                          : geom.pace.label;
                    const tooltipText = getBarTooltipText(g, geom.pctFunded, startYear, startMonth, now);

                    const approxLabelW = completionLabel.length * 6.2 + 8;
                    const showAchievedDate =
                      geom.isAchieved && geom.achievedMonths !== null && geom.achievedMonths < 0 && Boolean(geom.achievedYM);
                    const achievedDateRight = showAchievedDate && geom.endX + approxLabelW + 16 <= trackWidth - 4;
                    const canPlaceRight = !geom.isAchieved && !geom.isBeyondView && geom.endX + approxLabelW + 18 <= trackWidth - 4;
                    const canPlaceInside =
                      !geom.isAchieved &&
                      !geom.isBeyondView &&
                      !canPlaceRight &&
                      geom.barW >= approxLabelW + 22 &&
                      geom.endX - (geom.startX + geom.progressW) >= approxLabelW + 14;
                    const canPlaceLeft =
                      !geom.isAchieved && !geom.isBeyondView && !canPlaceRight && !canPlaceInside && geom.startX >= approxLabelW + 14;

                    return (
                      <g
                        key={`bar_${g.goalId}`}
                        data-testid="gantt-bar"
                        aria-label={`${g.goalName}: ${completionLabel}`}
                        onMouseEnter={() => setHoveredGoalId(g.goalId)}
                        onMouseLeave={() => setHoveredGoalId(null)}
                      >
                        <title>{tooltipText}</title>
                        {/* Full-row transparent hit target */}
                        <rect x={0} y={row.yTop} width={trackWidth} height={row.height} fill="transparent" />

                        {geom.isAchieved ? (
                          <g>
                            {geom.hasCompletedSpanBar && (
                              <rect
                                x={geom.startX}
                                y={barY}
                                width={geom.barW}
                                height={BAR_H}
                                rx={5}
                                fill="var(--color-status-positive)"
                                fillOpacity={0.78}
                              />
                            )}
                            {geom.isBeforeView && (
                              <polygon
                                points={`${padLeft + 2},${row.centerY - 4} ${padLeft - 4},${row.centerY} ${padLeft + 2},${row.centerY + 4}`}
                                fill="var(--color-status-positive)"
                                opacity={0.85}
                              />
                            )}
                            <circle
                              cx={geom.endX}
                              cy={row.centerY}
                              r={8}
                              fill="var(--color-status-positive)"
                            />
                            <path
                              d={`M ${geom.endX - 3.5} ${row.centerY} L ${geom.endX - 1} ${row.centerY + 2.5} L ${geom.endX + 3.8} ${row.centerY - 2.5}`}
                              fill="none"
                              stroke="white"
                              strokeWidth={1.75}
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                            {showAchievedDate && (
                              <text
                                x={achievedDateRight ? geom.endX + 12 : geom.endX - 12}
                                y={row.centerY + 3.5}
                                fontSize={10}
                                fontWeight={600}
                                fill="var(--color-status-positive)"
                                textAnchor={achievedDateRight ? 'start' : 'end'}
                              >
                                {completionLabel}
                              </text>
                            )}
                          </g>
                        ) : (
                          <g>
                            {/* Bar Runway Base */}
                            <rect
                              x={geom.startX}
                              y={barY}
                              width={geom.barW}
                              height={BAR_H}
                              rx={5}
                              fill={geom.isBeyondView ? 'var(--color-status-warning)' : geom.accentColor}
                              fillOpacity={geom.isBeyondView ? 0.1 : 0.16}
                              stroke={geom.isBeyondView ? 'var(--color-status-warning)' : geom.accentColor}
                              strokeOpacity={geom.isBeyondView ? 0.45 : 0.4}
                              strokeWidth={1}
                              strokeDasharray={geom.isBeyondView ? '4 3' : undefined}
                            />

                            {/* Clipped Current Funded Fill + Overrun Shading */}
                            <g clipPath={`url(#${clipId})`}>
                              {geom.progressW > 0 && (
                                <rect
                                  x={geom.startX}
                                  y={barY}
                                  width={geom.progressW}
                                  height={BAR_H}
                                  fill={geom.accentColor}
                                  fillOpacity={0.85}
                                />
                              )}
                              {geom.hasOverrun && (
                                <rect
                                  x={Math.max(geom.startX, geom.targetX)}
                                  y={barY}
                                  width={Math.max(2, geom.endX - Math.max(geom.startX, geom.targetX))}
                                  height={BAR_H}
                                  fill="var(--color-status-warning)"
                                  fillOpacity={0.3}
                                />
                              )}
                            </g>

                            {/* Endpoint Completion Dot or Beyond-Horizon Chevron */}
                            {!geom.isBeyondView ? (
                              <circle
                                cx={geom.endX}
                                cy={row.centerY}
                                r={4.5}
                                fill={geom.dotColor}
                                stroke="var(--color-card)"
                                strokeWidth={1.75}
                              />
                            ) : (
                              <polygon
                                points={`${geom.endX - 9},${row.centerY - 4} ${geom.endX - 3},${row.centerY} ${geom.endX - 9},${row.centerY + 4}`}
                                fill="var(--color-status-warning)"
                                opacity={0.85}
                              />
                            )}

                            {/* Non-overlapping Completion Label */}
                            {canPlaceRight && (
                              <text
                                x={geom.endX + 12}
                                y={row.centerY + 3.5}
                                fontSize={10}
                                fontWeight={600}
                                fill="var(--color-foreground)"
                              >
                                {completionLabel}
                              </text>
                            )}
                            {canPlaceInside && (
                              <text
                                x={geom.endX - 10}
                                y={row.centerY + 3.5}
                                fontSize={10}
                                fontWeight={600}
                                fill="var(--color-foreground)"
                                textAnchor="end"
                              >
                                {completionLabel}
                              </text>
                            )}
                            {canPlaceLeft && (
                              <text
                                x={geom.startX - 10}
                                y={row.centerY + 3.5}
                                fontSize={10}
                                fontWeight={600}
                                fill="var(--color-foreground)"
                                textAnchor="end"
                              >
                                {completionLabel}
                              </text>
                            )}
                          </g>
                        )}

                        {/* Target Deadline Vertical Marker */}
                        {geom.hasTargetPin && (
                          <g>
                            <line
                              x1={geom.targetX}
                              y1={row.yTop + 5}
                              x2={geom.targetX}
                              y2={row.yTop + row.height - 5}
                              stroke="var(--color-foreground)"
                              strokeWidth={1.25}
                              strokeDasharray="3 2"
                              opacity={0.7}
                            />
                            <polygon
                              points={`${geom.targetX},${row.yTop + 2} ${geom.targetX + 4},${row.yTop + 6} ${geom.targetX},${row.yTop + 10} ${geom.targetX - 4},${row.yTop + 6}`}
                              fill="var(--color-card)"
                              stroke="var(--color-foreground)"
                              strokeWidth={1.25}
                            />
                          </g>
                        )}

                        {/* Overdue Target Alert Dot */}
                        {geom.isOverdue && (
                          <circle
                            cx={todayX}
                            cy={row.yTop + 9}
                            r={3.5}
                            fill="var(--color-destructive)"
                          />
                        )}
                      </g>
                    );
                  })}
                </svg>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Contextual Gantt Legend */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-micro text-muted-foreground">
        <div className="flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-sm bg-chart-1 inline-block" />
          <span>Funded</span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-sm bg-primary/20 border border-primary/40 inline-block" />
          <span>Projected</span>
        </div>
        {hasAnyTargetPin && (
          <div className="flex items-center gap-1.5">
            <span className="w-2 h-2 rotate-45 border border-foreground bg-card inline-block" />
            <span>Target</span>
          </div>
        )}
        {hasAnyBehindTarget && (
          <div className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-sm bg-amber-500/40 border border-amber-500/70 inline-block" />
            <span>Behind target</span>
          </div>
        )}
        {dependencyEdges.length > 0 && (
          <div className="flex items-center gap-1.5">
            <GitBranch className="w-3 h-3 text-muted-foreground" />
            <span>Dependency</span>
          </div>
        )}
      </div>
    </div>
  );
}

export function MilestonesProjections() {
  const [collapsed, setCollapsed] = useCardCollapsed('milestonesProjections');
  const [viewMode, setViewMode] = usePersistentState<ChartViewMode>(
    'finance:goals:projections:viewMode',
    'timeline'
  );
  const [horizon, setHorizon] = usePersistentState<HorizonOption>(
    'finance:goals:projections:horizon',
    'auto'
  );
  const [selectedAccountId, setSelectedAccountId] = usePersistentState<string>(
    'finance:goals:projections:selectedAccountId',
    'all'
  );
  const [draftInputs, setDraftInputs] = useState<Record<string, string>>({});
  const [isMobile, setIsMobile] = useState(false);

  useEffect(() => {
    const handleResize = () => setIsMobile(window.innerWidth < 768);
    handleResize();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const { savedInflows, setSavedInflow } = useGoalInflow();
  const debounceTimers = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  useEffect(() => {
    const timers = debounceTimers.current;
    return () => {
      for (const t of Object.values(timers)) {
        clearTimeout(t);
      }
    };
  }, []);

  const { data, isLoading, isFetching, error } = useGoalProjectionsQuery({
    accountInflows: savedInflows,
    enabled: savedInflows !== undefined,
  });

  const adjustInflowForAccount = (acct: AccountProjection, delta: number) => {
    const base = savedInflows?.[acct.accountId] ?? acct.calculatedMonthlyInflow;
    const current = parseFloat(draftInputs[acct.accountId] ?? String(base)) || 0;
    const newVal = Math.max(0, Math.round((current + delta) * 100) / 100);
    setDraftInputs((prev) => {
      const next = { ...prev };
      delete next[acct.accountId];
      return next;
    });
    setSavedInflow(acct.accountId, newVal);
  };

  const resetInflowForAccount = (accountId: string) => {
    if (debounceTimers.current[accountId]) {
      clearTimeout(debounceTimers.current[accountId]);
      delete debounceTimers.current[accountId];
    }
    setDraftInputs((prev) => {
      const next = { ...prev };
      delete next[accountId];
      return next;
    });
    setSavedInflow(accountId, null);
  };

  const activeCashflowAccount = useMemo(() => {
    if (!data || data.accounts.length === 0) return null;
    if (selectedAccountId === 'all') return data.accounts[0];
    return data.accounts.find((a) => a.accountId === selectedAccountId) ?? data.accounts[0];
  }, [data, selectedAccountId]);

  const visibleInflowAccounts = useMemo(() => {
    if (!data) return [];
    if (viewMode === 'cashflow' && activeCashflowAccount) {
      return [activeCashflowAccount];
    }
    if (selectedAccountId !== 'all') {
      const match = data.accounts.find((a) => a.accountId === selectedAccountId);
      if (match) return [match];
    }
    return data.accounts;
  }, [data, viewMode, selectedAccountId, activeCashflowAccount]);

  const {
    cashflowData,
    cashflowGoals,
    cashflowReserve,
    cashflowTicks,
    cashflowYMax,
    isPayoffOnly,
    spendEventCount,
    earmarkedEventCount,
  } = useMemo(() => {
    if (!activeCashflowAccount) {
      return {
        cashflowData: [] as CashflowChartRow[],
        cashflowGoals: [] as GoalProjection[],
        cashflowReserve: 0,
        cashflowTicks: [] as string[],
        cashflowYMax: 0,
        isPayoffOnly: false,
        spendEventCount: 0,
        earmarkedEventCount: 0,
      };
    }

    const goals = activeCashflowAccount.goals.filter((g) => g.targetAmount > 0 || g.type === 'payoff');
    const payoffOnly = goals.length > 0 && goals.every((g) => g.type === 'payoff');
    let maxVal = 0;
    let maxReserve = 0;
    let spendCount = 0;
    let earmarkedCount = 0;

    const rows: CashflowChartRow[] = activeCashflowAccount.points.map((pt) => {
      const reserveBand = payoffOnly ? 0 : round2(Math.min(pt.accountBalance, pt.reserveFloor));
      let goalSum = 0;
      const row: CashflowChartRow = {
        month: pt.month,
        date: pt.date,
        accountBalance: pt.accountBalance,
        reserveFloor: pt.reserveFloor,
        reserveBand,
        freeCash: 0,
        spendOutflow: pt.spendOutflow ?? 0,
        postSpendBalance: pt.postSpendBalance ?? pt.accountBalance,
        fundingDetails: pt.fundingDetails ?? [],
      };
      maxVal = Math.max(maxVal, pt.accountBalance, pt.reserveFloor);
      maxReserve = Math.max(maxReserve, pt.reserveFloor);
      if ((pt.spendOutflow ?? 0) > 0) {
        spendCount += (pt.fundingDetails ?? []).filter((d) => d.spendOnCompletion).length || 1;
      }
      earmarkedCount += (pt.fundingDetails ?? []).filter((d) => !d.spendOnCompletion).length;

      for (const g of goals) {
        const val = pt.goalAllocations[g.goalId] ?? 0;
        row[`goal_${g.goalId}`] = val;
        goalSum = round2(goalSum + val);
        maxVal = Math.max(maxVal, val);
      }

      row.freeCash = payoffOnly
        ? 0
        : round2(Math.max(0, pt.accountBalance - reserveBand - goalSum));
      return row;
    });

    const ticks = rows.length > 0 ? getChartXTicksUnified(rows, 'all', isMobile, 'date') : [];
    return {
      cashflowData: rows,
      cashflowGoals: goals,
      cashflowReserve: maxReserve,
      cashflowTicks: ticks,
      cashflowYMax: maxVal,
      isPayoffOnly: payoffOnly,
      spendEventCount: spendCount,
      earmarkedEventCount: earmarkedCount,
    };
  }, [activeCashflowAccount, isMobile]);

  if (isLoading && !data) {
    return (
      <Card>
        <CardContent className="p-5">
          <div className="h-4 bg-muted rounded w-44 mb-6 animate-pulse" />
          <div className="space-y-3">
            <div className="h-8 bg-muted rounded animate-pulse" />
            <div className="h-48 bg-muted rounded animate-pulse" />
          </div>
        </CardContent>
      </Card>
    );
  }

  if (error) {
    return (
      <Card>
        <CardContent className="p-5 text-center">
          <div className="text-4xl mb-3">⚠️</div>
          <p className="text-sm font-semibold text-foreground mb-1">Error loading projections</p>
          <p className="text-xs text-muted-foreground">
            {error instanceof Error ? error.message : 'Unknown error'}
          </p>
        </CardContent>
      </Card>
    );
  }

  const hasAnyLinked = (data?.accounts.length ?? 0) > 0;
  const hasAnyUnlinked = (data?.unlinkedGoals?.length ?? 0) > 0;
  const hasAnyCompleted = (data?.completedGoals?.length ?? 0) > 0;

  if (!data || (!hasAnyLinked && !hasAnyUnlinked && !hasAnyCompleted)) {
    return (
      <Card>
        <CollapsibleCardHeader
          isCollapsed={collapsed}
          onToggle={setCollapsed}
          title={
            <div className="flex items-center gap-2">
              <TrendingUp className="w-4 h-4 text-primary shrink-0" />
              <span>Milestones &amp; Projections</span>
            </div>
          }
        />
        {!collapsed && (
          <CardContent className="p-6">
            <div className="flex flex-col items-center text-center gap-3 py-4">
              <div className="w-10 h-10 rounded-full bg-muted flex items-center justify-center">
                <TrendingUp className="w-5 h-5 text-muted-foreground" />
              </div>
              <div>
                <p className="text-sm font-semibold text-foreground mb-1">No projections yet</p>
                <p className="text-xs text-muted-foreground max-w-xs">
                  Link a savings account or set a monthly contribution on an active goal to see funding timelines and milestone tracking here.
                </p>
              </div>
            </div>
          </CardContent>
        )}
      </Card>
    );
  }

  return (
    <Card>
      <CollapsibleCardHeader
        isCollapsed={collapsed}
        onToggle={setCollapsed}
        title={
          <div className="flex items-center gap-2">
            <TrendingUp className="w-4 h-4 text-primary shrink-0" />
            <span>Milestones &amp; Projections</span>
          </div>
        }
      />
      {!collapsed && (
        <CardContent className="space-y-5">
          {/* Controls Header: View Switcher + Account Filter + Horizon Zoom */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              {hasAnyLinked && (
                <SegPill<ChartViewMode>
                  options={[
                    { id: 'timeline', label: 'Timeline' },
                    { id: 'cashflow', label: 'Account Cashflow' },
                  ]}
                  value={viewMode}
                  onChange={setViewMode}
                  aria-label="Timeline chart view"
                />
              )}

              {data.accounts.length > 1 && (
                <Select
                  wrapperClassName="w-auto"
                  className="h-9 text-xs font-medium border-border"
                  value={
                    viewMode === 'cashflow' && selectedAccountId === 'all'
                      ? (data.accounts[0]?.accountId ?? 'all')
                      : selectedAccountId
                  }
                  onChange={(e) => setSelectedAccountId(e.target.value)}
                >
                  {viewMode === 'timeline' && <option value="all">All Goals</option>}
                  {data.accounts.map((a) => (
                    <option key={a.accountId} value={a.accountId}>
                      {a.accountName}
                    </option>
                  ))}
                </Select>
              )}
            </div>

            {viewMode === 'timeline' && (
              <div className="min-w-0 max-w-full overflow-x-auto no-scrollbar">
                <SegPill<HorizonOption>
                  options={HORIZON_OPTIONS}
                  value={horizon}
                  onChange={setHorizon}
                  aria-label="Gantt timeline horizon"
                />
              </div>
            )}
          </div>

          {/* View 1: Hybrid 3-Column Gantt Waterfall Timeline */}
          {viewMode === 'timeline' && (
            <GoalTimelineGantt
              accounts={data.accounts}
              unlinkedGoals={data.unlinkedGoals ?? []}
              completedGoals={data.completedGoals ?? []}
              selectedAccountId={selectedAccountId}
              horizon={horizon}
              isMobile={isMobile}
            />
          )}

          {/* View 2: Single-Account Stacked Goal Allocation & Cashflow Chart */}
          {viewMode === 'cashflow' && activeCashflowAccount && (
            <div className="space-y-3">
              {/* Legend */}
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-micro text-muted-foreground">
                <div className="flex items-center gap-1.5">
                  <span
                    className={cn(
                      'w-3 h-0.5 rounded inline-block',
                      isPayoffOnly ? 'bg-destructive' : 'bg-foreground'
                    )}
                  />
                  <span>{isPayoffOnly ? 'Remaining debt' : 'Projected balance'}</span>
                </div>
                {!isPayoffOnly && cashflowReserve > 0 && (
                  <div className="flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-sm bg-muted-foreground/30 border border-dashed border-muted-foreground inline-block" />
                    <span>Safety reserve</span>
                  </div>
                )}
                {!isPayoffOnly &&
                  cashflowGoals.map((g, i) => (
                    <div key={g.goalId} className="flex items-center gap-1.5">
                      <span
                        className={cn(
                          'w-2.5 h-2.5 rounded-sm inline-block',
                          CHART_BG_CLASSES[i % CHART_BG_CLASSES.length]
                        )}
                      />
                      <span className="truncate max-w-40">{g.goalName}</span>
                    </div>
                  ))}
                {!isPayoffOnly && (
                  <div className="flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-sm bg-primary/15 border border-primary/30 inline-block" />
                    <span>Free cash</span>
                  </div>
                )}
                {spendEventCount > 0 && (
                  <div className="flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-full bg-amber-500 inline-block" />
                    <span>Spend event</span>
                  </div>
                )}
                {(isPayoffOnly || earmarkedEventCount > 0) && (
                  <div className="flex items-center gap-1.5">
                    <span className="w-2.5 h-2.5 rounded-full bg-status-positive inline-block" />
                    <span>{isPayoffOnly ? 'Payoff reached' : 'Earmarked milestone'}</span>
                  </div>
                )}
              </div>

              <div className="h-52 sm:h-72 w-full">
                {cashflowData.length > 0 && (
                  <ResponsiveContainer
                    width="100%"
                    height="100%"
                    minWidth={0}
                    minHeight={0}
                    initialDimension={{ width: 100, height: 100 }}
                  >
                    <ComposedChart data={cashflowData} margin={{ top: 16, right: 12, left: -8, bottom: 0 }}>
                      <CartesianGrid
                        strokeDasharray="3 3"
                        stroke="var(--color-border)"
                        vertical={false}
                        opacity={0.25}
                      />
                      <XAxis
                        dataKey="date"
                        tickLine={false}
                        axisLine={{ stroke: 'var(--color-border)' }}
                        tick={{ fill: 'var(--color-muted-foreground)', fontSize: 11 }}
                        ticks={cashflowTicks}
                        tickFormatter={formatDateLabel}
                        minTickGap={30}
                      />
                      <YAxis
                        tickLine={false}
                        axisLine={false}
                        tick={{ fill: 'var(--color-muted-foreground)', fontSize: 11 }}
                        width={55}
                        tickFormatter={(v: number) => formatChartYAxisCurrency(v, 0, cashflowYMax)}
                      />
                      <RechartsTooltip
                        content={
                          <CashflowChartTooltip
                            goals={cashflowGoals}
                            accountName={activeCashflowAccount.accountName}
                            isPayoffOnly={isPayoffOnly}
                          />
                        }
                        cursor={{
                          stroke: 'var(--color-chart-1)',
                          strokeWidth: 1,
                          strokeDasharray: '2 2',
                          opacity: 0.4,
                        }}
                      />

                      {!isPayoffOnly && cashflowReserve > 0 && (
                        <>
                          <Area
                            type="linear"
                            stackId="cashflow"
                            dataKey="reserveBand"
                            name="Safety Reserve"
                            stroke="var(--color-muted-foreground)"
                            strokeDasharray="3 3"
                            fill="var(--color-muted-foreground)"
                            fillOpacity={0.14}
                            strokeWidth={1}
                            isAnimationActive={false}
                          />
                          <ReferenceLine
                            y={cashflowReserve}
                            stroke="var(--color-muted-foreground)"
                            strokeDasharray="4 4"
                            strokeWidth={1}
                            label={{
                              value: 'Reserve',
                              position: 'insideTopRight',
                              fontSize: 10,
                              fill: 'var(--color-muted-foreground)',
                            }}
                          />
                        </>
                      )}

                      {!isPayoffOnly &&
                        cashflowGoals.map((g, i) => {
                          const color = CHART_COLOR_VARS[i % CHART_COLOR_VARS.length];
                          return (
                            <Area
                              key={g.goalId}
                              type="linear"
                              stackId="cashflow"
                              dataKey={`goal_${g.goalId}`}
                              name={g.goalName}
                              stroke={color}
                              fill={color}
                              fillOpacity={0.24}
                              strokeWidth={1.5}
                              isAnimationActive={false}
                            />
                          );
                        })}

                      {!isPayoffOnly && (
                        <Area
                          type="linear"
                          stackId="cashflow"
                          dataKey="freeCash"
                          name="Free Cash"
                          stroke="var(--color-primary)"
                          strokeOpacity={0.3}
                          fill="var(--color-primary)"
                          fillOpacity={0.08}
                          strokeWidth={1}
                          isAnimationActive={false}
                        />
                      )}

                      {isPayoffOnly && cashflowGoals[0] && (
                        <ReferenceLine
                          y={cashflowGoals[0].targetAmount}
                          stroke="var(--color-status-positive)"
                          strokeDasharray="4 4"
                          strokeWidth={1}
                        />
                      )}

                      {isPayoffOnly ? (
                        <Area
                          type="linear"
                          dataKey="accountBalance"
                          name="Remaining Debt"
                          stroke="var(--color-destructive)"
                          fill="var(--color-destructive)"
                          fillOpacity={0.14}
                          strokeWidth={2}
                          dot={false}
                          isAnimationActive={false}
                          activeDot={{
                            r: 3,
                            fill: 'var(--color-destructive)',
                            stroke: 'var(--color-card)',
                          }}
                        />
                      ) : (
                        <Line
                          type="linear"
                          dataKey="accountBalance"
                          name="Projected Balance"
                          stroke="var(--color-foreground)"
                          strokeWidth={2}
                          dot={false}
                          isAnimationActive={false}
                          activeDot={{
                            r: 3,
                            fill: 'var(--color-foreground)',
                            stroke: 'var(--color-card)',
                          }}
                        />
                      )}

                      {/* Vertical ReferenceLines + Peak/Post-Spend Dots */}
                      {cashflowData
                        .filter((pt) => pt.fundingDetails.length > 0)
                        .map((pt) => {
                          const isSpend = pt.spendOutflow > 0;
                          const color = isSpend
                            ? 'var(--color-status-warning)'
                            : 'var(--color-status-positive)';
                          return (
                            <ReferenceLine
                              key={`vline_${pt.month}`}
                              x={pt.date}
                              stroke={color}
                              strokeDasharray="3 3"
                              strokeWidth={1}
                              opacity={0.6}
                            />
                          );
                        })}
                      {cashflowData
                        .filter((pt) => pt.fundingDetails.length > 0)
                        .map((pt) => {
                          const isSpend = pt.spendOutflow > 0;
                          const color = isSpend
                            ? 'var(--color-status-warning)'
                            : 'var(--color-status-positive)';
                          return (
                            <ReferenceDot
                              key={`fund_${pt.month}`}
                              x={pt.date}
                              y={pt.accountBalance}
                              r={5}
                              fill={color}
                              stroke="var(--color-card)"
                              strokeWidth={2}
                            />
                          );
                        })}
                      {cashflowData
                        .filter((pt) => pt.spendOutflow > 0)
                        .map((pt) => (
                          <ReferenceDot
                            key={`postspend_${pt.month}`}
                            x={pt.date}
                            y={pt.postSpendBalance}
                            r={4}
                            fill="var(--color-card)"
                            stroke="var(--color-status-warning)"
                            strokeWidth={2}
                          />
                        ))}
                    </ComposedChart>
                  </ResponsiveContainer>
                )}
              </div>

              {/* Milestone Chips Strip */}
              {cashflowGoals.length > 0 && (
                <div className="flex flex-wrap gap-2 pt-1">
                  {cashflowGoals.map((g, i) => (
                    <div
                      key={g.goalId}
                      className="flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-muted/40 border border-border/50 text-micro"
                    >
                      <span
                        className={cn(
                          'w-2 h-2 rounded-full shrink-0',
                          CHART_BG_CLASSES[i % CHART_BG_CLASSES.length]
                        )}
                      />
                      <span className="font-medium text-foreground">{g.goalName}</span>
                      <span className="text-muted-foreground">·</span>
                      <span className="text-muted-foreground">
                        {g.isFunded
                          ? 'Funded'
                          : g.willFund && g.projectedFundDate
                            ? formatMonthYearUTC(g.projectedFundDate)
                            : '10+ yrs'}
                      </span>
                      {g.type !== 'payoff' && (
                        <span className="text-muted-foreground/75">
                          (
                          {g.spendOnCompletion
                            ? `Spends -${formatCurrency(g.targetAmount)}`
                            : 'Stays earmarked'}
                          )
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Monthly Inflow What-If Controls (positioned directly below the chart) */}
          {visibleInflowAccounts.length > 0 && (
            <div className="bg-muted/20 rounded-lg border border-border/50 p-3 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-foreground">Monthly Inflow</span>
                {isFetching && (
                  <span className="flex items-center gap-1 text-micro text-muted-foreground animate-pulse">
                    <Spinner size="xs" />
                    Updating...
                  </span>
                )}
              </div>
              {visibleInflowAccounts.map((acct) => {
                const isSaved = savedInflows?.[acct.accountId] !== undefined;
                const displayVal =
                  draftInputs[acct.accountId] ??
                  String(savedInflows?.[acct.accountId] ?? acct.calculatedMonthlyInflow);
                const sourceLabel = isSaved
                  ? 'Custom'
                  : acct.inflowSource === 'snapshots'
                    ? `Auto (${data.lookbackMonths}mo)`
                    : acct.inflowSource === 'history'
                      ? 'From history'
                      : 'Default';

                return (
                  <div key={acct.accountId} className="flex flex-row items-center gap-2 flex-wrap sm:flex-nowrap">
                    <div className="flex items-center gap-1.5 min-w-0 flex-1">
                      <span className="text-xs text-muted-foreground truncate" title={acct.accountName}>
                        {acct.accountName}
                      </span>
                      <span className="text-micro text-muted-foreground/70 shrink-0 tabular-nums blur-number">
                        {formatCurrency(acct.accountBalance)}
                      </span>
                      <span className="text-micro px-1.5 py-0.5 rounded bg-muted text-muted-foreground shrink-0 hidden sm:inline">
                        {sourceLabel}
                      </span>
                      {isSaved && (
                        <button
                          type="button"
                          onClick={() => resetInflowForAccount(acct.accountId)}
                          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center text-[10px] text-muted-foreground hover:text-primary underline underline-offset-2 transition-colors shrink-0"
                          title={`Reset to calculated default (${formatCurrency(acct.calculatedMonthlyInflow)}/mo)`}
                        >
                          reset
                        </button>
                      )}
                    </div>
                    <div className="flex items-center gap-1">
                      <IconButton
                        size="sm"
                        variant="outline"
                        label="Decrease inflow by $500"
                        className="min-h-[44px] min-w-[44px] sm:min-h-0 sm:min-w-0 sm:h-6 sm:w-6 p-0 rounded-md border-border/50 hover:bg-muted hover:text-foreground flex items-center justify-center"
                        onClick={() => adjustInflowForAccount(acct, -500)}
                      >
                        <Minus className="w-3.5 h-3.5" />
                      </IconButton>
                      <input
                        type="text"
                        inputMode="decimal"
                        aria-label={`Monthly inflow for ${acct.accountName}`}
                        value={displayVal}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setDraftInputs((prev) => ({ ...prev, [acct.accountId]: raw }));
                          const parsed = parseFloat(raw);
                          if (!isNaN(parsed) && parsed >= 0) {
                            if (debounceTimers.current[acct.accountId]) {
                              clearTimeout(debounceTimers.current[acct.accountId]);
                            }
                            debounceTimers.current[acct.accountId] = setTimeout(() => {
                              setSavedInflow(acct.accountId, parsed);
                              setDraftInputs((prev) => {
                                const next = { ...prev };
                                delete next[acct.accountId];
                                return next;
                              });
                            }, 500);
                          }
                        }}
                        className="w-28 px-2.5 py-1.5 rounded-lg border border-border bg-background text-foreground text-sm font-semibold text-center tabular-nums"
                      />
                      <IconButton
                        size="sm"
                        variant="outline"
                        label="Increase inflow by $500"
                        className="min-h-[44px] min-w-[44px] sm:min-h-0 sm:min-w-0 sm:h-6 sm:w-6 p-0 rounded-md border-border/50 hover:bg-muted hover:text-foreground flex items-center justify-center"
                        onClick={() => adjustInflowForAccount(acct, 500)}
                      >
                        <Plus className="w-3.5 h-3.5" />
                      </IconButton>
                      {isSaved && (
                        <span className="flex items-center gap-0.5 text-micro text-emerald-600 dark:text-emerald-500 ml-1">
                          <Check className="w-3 h-3" />
                          Saved
                        </span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      )}
    </Card>
  );
}
