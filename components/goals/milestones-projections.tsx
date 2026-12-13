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
  CheckCircle2,
  AlertCircle,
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

function getPaceStatus(goal: GoalProjection, refDate = new Date()): {
  label: string;
  tone: 'positive' | 'warning' | 'neutral';
  isBehindTarget: boolean;
  targetMonths: number | null;
} {
  const targetMonths = getMonthsUntilDate(goal.targetDate, refDate);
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

const HEADER_H = 44;
const GROUP_HEADER_H = 36;
const GOAL_ROW_H = 56;
const BAR_H = 26;

interface GanttGroup {
  key: string;
  label: string;
  sublabel: string | null;
  allFundedBy: string | null;
  isAccountGroup: boolean;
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
      priorityIndex: number;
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
  selectedAccountId,
  horizon,
  isMobile,
}: {
  accounts: AccountProjection[];
  unlinkedGoals: GoalProjection[];
  selectedAccountId: string;
  horizon: HorizonOption;
  isMobile: boolean;
}) {
  const uid = useId().replace(/:/g, '');
  const trackRef = useRef<HTMLDivElement | null>(null);
  const [trackWidth, setTrackWidth] = useState(520);
  const [selectedGoalId, setSelectedGoalId] = useState<string | null>(null);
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

  const { groups, allGoals, summary } = useMemo(() => {
    const rawGroups: GanttGroup[] = [];
    const shownAccounts =
      selectedAccountId === 'all'
        ? accounts
        : accounts.filter((a) => a.accountId === selectedAccountId);

    let monthlyInflowSum = 0;
    for (const acct of shownAccounts) {
      const acctGoals = acct.goals.filter((g) => g.targetAmount > 0 || g.type === 'payoff');
      if (acctGoals.length > 0) {
        monthlyInflowSum += acct.monthlyInflow;
        rawGroups.push({
          key: `acct_${acct.accountId}`,
          label: acct.accountName,
          sublabel: `${formatCurrency(acct.monthlyInflow)}/mo`,
          allFundedBy: acct.allFundedBy,
          isAccountGroup: true,
          goals: acctGoals,
        });
      }
    }

    if (selectedAccountId === 'all') {
      const manual = unlinkedGoals.filter((g) => g.targetAmount > 0 || g.type === 'payoff');
      if (manual.length > 0) {
        for (const mg of manual) {
          monthlyInflowSum += mg.monthlyContribution;
        }
        rawGroups.push({
          key: 'unlinked',
          label: 'Manual Goals',
          sublabel: null,
          allFundedBy: null,
          isAccountGroup: false,
          goals: manual,
        });
      }
    }

    const flatGoals = rawGroups.flatMap((grp) => grp.goals);
    const totalTarget = flatGoals.reduce((s, g) => {
      if (g.type === 'payoff') {
        const payoffTarget = g.initialAmount > g.targetAmount ? g.initialAmount - g.targetAmount : g.initialAmount;
        return s + Math.max(0, payoffTarget);
      }
      return s + g.targetAmount;
    }, 0);
    const totalCurrent = flatGoals.reduce((s, g) => {
      if (g.type === 'payoff') {
        const payoffTarget = g.initialAmount > g.targetAmount ? g.initialAmount - g.targetAmount : g.initialAmount;
        return s + Math.max(0, Math.min(payoffTarget, g.initialAmount - g.allocatedAmount));
      }
      return s + Math.min(g.targetAmount, g.allocatedAmount);
    }, 0);
    const pct = totalTarget > 0 ? Math.min(100, (totalCurrent / totalTarget) * 100) : 0;
    const fundedNowCount = flatGoals.filter((g) => g.isFunded).length;
    const willFundCount = flatGoals.filter((g) => g.willFund).length;
    const allWillFund = flatGoals.length > 0 && flatGoals.every((g) => g.willFund);
    const allFundedNow = allWillFund && flatGoals.every((g) => g.isFunded);
    let maxMonths: number | null = null;
    let finalDate: string | null = null;
    if (allWillFund) {
      maxMonths = 0;
      for (const g of flatGoals) {
        if ((g.monthsToFund ?? 0) > maxMonths) {
          maxMonths = g.monthsToFund ?? 0;
        }
        if (g.projectedFundDate && (!finalDate || g.projectedFundDate > finalDate)) {
          finalDate = g.projectedFundDate;
        }
      }
    }

    return {
      groups: rawGroups,
      allGoals: flatGoals,
      summary: {
        totalCount: flatGoals.length,
        accountCount: shownAccounts.length,
        fundedNowCount,
        willFundCount,
        totalTarget,
        totalCurrent,
        pct,
        allWillFund,
        allFundedNow,
        maxMonths,
        finalDate,
        monthlyInflow: round2(monthlyInflowSum),
      },
    };
  }, [accounts, unlinkedGoals, selectedAccountId]);

  useEffect(() => {
    if (allGoals.length === 0) {
      setSelectedGoalId(null);
      return;
    }
    if (!selectedGoalId || !allGoals.some((g) => g.goalId === selectedGoalId)) {
      setSelectedGoalId(allGoals[0].goalId);
    }
  }, [allGoals, selectedGoalId]);

  const { viewMonths, monthTicks, yearMarkers } = useMemo(() => {
    let computedMonths = 36;
    if (horizon === '1y') computedMonths = 12;
    else if (horizon === '3y') computedMonths = 36;
    else if (horizon === '5y') computedMonths = 60;
    else if (horizon === '10y') computedMonths = 120;
    else {
      let highestMonth = 0;
      for (const g of allGoals) {
        if (g.willFund && g.monthsToFund !== null && g.monthsToFund > 0) {
          highestMonth = Math.max(highestMonth, g.monthsToFund);
          const tm = getMonthsUntilDate(g.targetDate, now);
          if (tm !== null && tm > 0 && tm <= 120) {
            highestMonth = Math.max(highestMonth, tm);
          }
        }
      }
      if (highestMonth <= 0) {
        computedMonths = 36;
      } else {
        const padded = Math.ceil(highestMonth * 1.2);
        const presets = [6, 9, 12, 18, 24, 36, 48, 60, 84, 120];
        computedMonths = presets.find((p) => p >= padded) ?? 120;
      }
    }

    const isNarrow = trackWidth < 360;
    const step = getTimelineStepMonths(computedMonths, isNarrow);
    const mTicks: Array<{ month: number; label: string }> = [{ month: 0, label: 'Today' }];
    for (let m = step; m < computedMonths; m += step) {
      mTicks.push({
        month: m,
        label: formatMonthYearUTC(addMonthsYM(startYear, startMonth, m), 'short'),
      });
    }
    const lastAdded = mTicks[mTicks.length - 1]?.month ?? 0;
    if (computedMonths - lastAdded >= Math.max(1, Math.floor(step * 0.55))) {
      mTicks.push({
        month: computedMonths,
        label: formatMonthYearUTC(addMonthsYM(startYear, startMonth, computedMonths), 'short'),
      });
    }

    const yMarkers: Array<{ month: number; year: number }> = [];
    const seenYears = new Set<number>();
    yMarkers.push({ month: 0, year: startYear });
    seenYears.add(startYear);
    for (let m = 1; m <= computedMonths; m++) {
      const ym = addMonthsYM(startYear, startMonth, m);
      const yr = parseInt(ym.slice(0, 4), 10);
      const mo = parseInt(ym.slice(5, 7), 10);
      if (mo === 1 && !seenYears.has(yr)) {
        seenYears.add(yr);
        yMarkers.push({ month: m, year: yr });
      }
    }

    return { viewMonths: computedMonths, monthTicks: mTicks, yearMarkers: yMarkers };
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

      grp.goals.forEach((goal, idx) => {
        byId.set(goal.goalId, goal);
        renderRows.push({
          kind: 'goal',
          key: goal.goalId,
          groupKey: grp.key,
          isAccountGroup: grp.isAccountGroup,
          priorityIndex: idx + 1,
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
        No active goals match the selected filter.
      </div>
    );
  }

  const padLeft = 16;
  const padRight = 16;
  const innerW = Math.max(120, trackWidth - padLeft - padRight);
  const monthToX = (m: number): number => {
    const clamped = Math.max(0, Math.min(viewMonths, m));
    return round2(padLeft + (clamped / viewMonths) * innerW);
  };
  const todayX = monthToX(0);

  const goalGeometryById = new Map<string, GoalBarGeometry>();
  for (const row of rows) {
    if (row.kind !== 'goal') continue;
    const g = row.goal;
    const pace = getPaceStatus(g, now);
    const pctFunded = calcGoalProgress(g.targetAmount, g.allocatedAmount, g.type, g.initialAmount);
    const isBeyondView =
      !g.isFunded && (!g.willFund || (g.monthsToFund !== null && g.monthsToFund > viewMonths));
    const rawStartM = g.fundingStartMonth ?? 0;
    const startM = Math.min(viewMonths, Math.max(0, rawStartM));
    const endM = g.isFunded
      ? 0
      : g.willFund && g.monthsToFund !== null
        ? Math.min(viewMonths, g.monthsToFund)
        : viewMonths;

    const minBarW = 24;
    const rawStartX = monthToX(startM);
    const startX = g.isFunded
      ? todayX
      : Math.min(trackWidth - padRight - minBarW, rawStartX);
    const rawEndX = monthToX(endM);
    const endX = g.isFunded
      ? todayX
      : Math.min(trackWidth - padRight, Math.max(startX + minBarW, rawEndX));
    const barW = Math.max(0, endX - startX);
    const progressW =
      pctFunded > 0 ? Math.min(barW, Math.max(6, round2((pctFunded / 100) * barW))) : 0;

    const hasTargetPin =
      pace.targetMonths !== null && pace.targetMonths >= 0 && pace.targetMonths <= viewMonths;
    const targetX = hasTargetPin && pace.targetMonths !== null ? monthToX(pace.targetMonths) : 0;
    const isOverdue = pace.targetMonths !== null && pace.targetMonths < 0 && !g.isFunded;
    const hasOverrun =
      hasTargetPin &&
      pace.targetMonths !== null &&
      !isBeyondView &&
      endM > pace.targetMonths &&
      targetX < endX;

    const accentColor = g.isFunded
      ? 'var(--color-status-positive)'
      : CHART_COLOR_VARS[row.colorIndex % CHART_COLOR_VARS.length];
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
    if (!predGeom || !currGeom || predGeom.goal.isFunded) continue;

    const x1 = predGeom.endX + 2;
    const y1 = predGeom.centerY;
    const x2 = currGeom.startX - 3;
    const y2 = currGeom.centerY;
    const isHighlighted =
      selectedGoalId === g.goalId ||
      selectedGoalId === g.dependsOnGoalId ||
      hoveredGoalId === g.goalId ||
      hoveredGoalId === g.dependsOnGoalId;

    let pathD: string;
    if (currGeom.startX >= predGeom.endX + 16) {
      const turnX = round2(predGeom.endX + Math.min(14, (currGeom.startX - predGeom.endX) / 2));
      pathD = `M ${x1} ${y1} L ${turnX} ${y1} L ${turnX} ${y2} L ${x2} ${y2}`;
    } else {
      const exitX = round2(Math.min(trackWidth - 6, predGeom.endX + 9));
      const midY = round2((y1 + y2) / 2);
      const entryX = round2(Math.max(4, currGeom.startX - 11));
      pathD = `M ${x1} ${y1} L ${exitX} ${y1} L ${exitX} ${midY} L ${entryX} ${midY} L ${entryX} ${y2} L ${x2} ${y2}`;
    }

    dependencyEdges.push({
      key: `dep_${g.dependsOnGoalId}_${g.goalId}`,
      fromId: g.dependsOnGoalId,
      toId: g.goalId,
      pathD,
      isHighlighted,
    });
  }

  // Filter year markers so adjacent year labels never overlap
  const visibleYearMarkers: Array<{ month: number; year: number; x: number }> = [];
  let lastYearX = -100;
  for (const ym of yearMarkers) {
    const x = monthToX(ym.month);
    if (x - lastYearX >= 44) {
      visibleYearMarkers.push({ ...ym, x });
      lastYearX = x;
    }
  }

  const activeGoal = allGoals.find((g) => g.goalId === selectedGoalId) ?? allGoals[0];
  const activePace = getPaceStatus(activeGoal, now);
  const activePct = calcGoalProgress(
    activeGoal.targetAmount,
    activeGoal.allocatedAmount,
    activeGoal.type,
    activeGoal.initialAmount
  );
  const activeDependsOnGoal = activeGoal.dependsOnGoalId
    ? (goalById.get(activeGoal.dependsOnGoalId) ?? null)
    : null;

  return (
    <div className="space-y-3">
      {/* Timeline 4-KPI Summary Strip */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        <div className="rounded-lg border border-border/50 bg-muted/20 px-3 py-2">
          <div className="text-micro text-muted-foreground">Roadmap Goals</div>
          <div className="text-sm font-bold text-foreground tabular-nums">
            {summary.totalCount} active
          </div>
          <div className="text-micro text-muted-foreground">
            {summary.fundedNowCount > 0
              ? `${summary.fundedNowCount} already funded`
              : `${summary.willFundCount} projected to fund`}
          </div>
        </div>
        <div className="rounded-lg border border-border/50 bg-muted/20 px-3 py-2">
          <div className="text-micro text-muted-foreground">Current Progress</div>
          <div className="text-sm font-bold text-foreground tabular-nums">
            {summary.pct.toFixed(0)}%
          </div>
          <div className="text-micro text-muted-foreground truncate tabular-nums blur-number">
            {formatCurrency(summary.totalCurrent)} / {formatCurrency(summary.totalTarget)}
          </div>
        </div>
        <div className="rounded-lg border border-border/50 bg-muted/20 px-3 py-2">
          <div className="text-micro text-muted-foreground">Final Completion</div>
          <div className="text-sm font-bold text-foreground tabular-nums">
            {summary.allFundedNow
              ? 'Funded'
              : summary.allWillFund && summary.finalDate
                ? formatMonthYearUTC(summary.finalDate, 'short')
                : '10+ yrs'}
          </div>
          <div className="text-micro text-muted-foreground">
            {summary.allFundedNow
              ? 'All funded today'
              : summary.allWillFund && summary.maxMonths !== null
                ? `${summary.maxMonths}mo from today`
                : 'Extend savings or horizon'}
          </div>
        </div>
        <div className="rounded-lg border border-border/50 bg-muted/20 px-3 py-2">
          <div className="text-micro text-muted-foreground">Monthly Savings</div>
          <div className="text-sm font-bold text-foreground tabular-nums blur-number">
            +{formatCurrency(summary.monthlyInflow)}/mo
          </div>
          <div className="text-micro text-muted-foreground">
            Across {Math.max(1, summary.accountCount)}{' '}
            {summary.accountCount === 1 ? 'account' : 'accounts'}
          </div>
        </div>
      </div>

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
                {monthTicks.map((tick, idx) => {
                  const x = monthToX(tick.month);
                  const anchor =
                    idx === 0 ? 'start' : idx === monthTicks.length - 1 ? 'end' : 'middle';
                  return (
                    <text
                      key={`mob_tick_${tick.month}`}
                      x={x}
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
                      {grp.sublabel} · Waterfall priority
                    </span>
                  )}
                </div>
              )}

              {grp.goals.map((g, idx) => {
                const geom = goalGeometryById.get(g.goalId);
                if (!geom) return null;
                const isSelected = activeGoal.goalId === g.goalId;
                const depGoal = g.dependsOnGoalId ? goalById.get(g.dependsOnGoalId) : null;
                const dotClass = g.isFunded
                  ? 'bg-status-positive'
                  : CHART_BG_CLASSES[
                      (rows.find((r) => r.kind === 'goal' && r.goal.goalId === g.goalId)?.kind ===
                      'goal'
                        ? (
                            rows.find(
                              (r) => r.kind === 'goal' && r.goal.goalId === g.goalId
                            ) as Extract<GanttRenderRow, { kind: 'goal' }>
                          ).colorIndex
                        : idx) % CHART_BG_CLASSES.length
                    ];
                const completionLabel = g.isFunded
                  ? 'Funded'
                  : geom.isBeyondView
                    ? geom.pace.label
                    : g.projectedFundDate
                      ? g.monthsToFund !== null && g.monthsToFund > 0
                        ? `${formatMonthYearUTC(g.projectedFundDate, 'short')} · ${g.monthsToFund}mo`
                        : formatMonthYearUTC(g.projectedFundDate, 'short')
                      : geom.pace.label;
                const mobClipId = `${uid}-mob-${g.goalId.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
                const approxW = completionLabel.length * 6.2 + 8;
                const canPlaceRight =
                  !g.isFunded && !geom.isBeyondView && geom.endX + approxW + 14 <= trackWidth - 4;
                const canPlaceInside =
                  !g.isFunded &&
                  !geom.isBeyondView &&
                  !canPlaceRight &&
                  geom.barW >= approxW + 18 &&
                  geom.endX - (geom.startX + geom.progressW) >= approxW + 10;

                return (
                  <button
                    key={`mob_row_${g.goalId}`}
                    type="button"
                    onClick={() => setSelectedGoalId(g.goalId)}
                    className={cn(
                      'w-full px-3 py-2.5 border-b border-border/40 last:border-b-0 text-left space-y-1.5 transition-colors cursor-pointer',
                      isSelected ? 'bg-primary/[0.06]' : 'hover:bg-muted/30'
                    )}
                  >
                    <div className="flex items-center justify-between gap-2 min-w-0">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className={cn('w-2 h-2 rounded-full shrink-0', dotClass)} />
                        {grp.isAccountGroup && (
                          <span className="text-micro font-bold text-muted-foreground bg-muted px-1 rounded shrink-0">
                            #{idx + 1}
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
                      height={28}
                      viewBox={`0 0 ${trackWidth} 28`}
                      className="block w-full select-none"
                      role="img"
                      data-testid="gantt-bar"
                      aria-label={`${g.goalName}: ${completionLabel}`}
                    >
                      <defs>
                        <clipPath id={mobClipId}>
                          <rect x={geom.startX} y={5} width={geom.barW} height={18} rx={5} />
                        </clipPath>
                      </defs>
                      {monthTicks.map((tick) => {
                        const x = monthToX(tick.month);
                        return (
                          <line
                            key={`mob_grid_${g.goalId}_${tick.month}`}
                            x1={x}
                            y1={0}
                            x2={x}
                            y2={28}
                            stroke={
                              tick.month === 0 ? 'var(--color-primary)' : 'var(--color-border)'
                            }
                            strokeWidth={tick.month === 0 ? 1.5 : 1}
                            strokeDasharray={tick.month === 0 ? undefined : '3 3'}
                            opacity={0.5}
                          />
                        );
                      })}
                      {!g.isFunded && geom.startX > todayX + 4 && (
                        <line
                          x1={todayX}
                          y1={14}
                          x2={geom.startX}
                          y2={14}
                          stroke="var(--color-muted-foreground)"
                          strokeWidth={1.25}
                          strokeDasharray="3 3"
                          opacity={0.65}
                        />
                      )}
                      {g.isFunded ? (
                        <g>
                          <rect
                            x={todayX + 2}
                            y={3}
                            width={74}
                            height={22}
                            rx={11}
                            fill="var(--color-status-positive)"
                            fillOpacity={0.14}
                            stroke="var(--color-status-positive)"
                            strokeOpacity={0.45}
                          />
                          <circle
                            cx={todayX + 14}
                            cy={14}
                            r={3.5}
                            fill="var(--color-status-positive)"
                          />
                          <text
                            x={todayX + 24}
                            y={17.5}
                            fontSize={10}
                            fontWeight={700}
                            fill="var(--color-status-positive)"
                          >
                            Funded
                          </text>
                        </g>
                      ) : (
                        <g>
                          <rect
                            x={geom.startX}
                            y={5}
                            width={geom.barW}
                            height={18}
                            rx={5}
                            fill={geom.isBeyondView ? 'var(--color-status-warning)' : geom.accentColor}
                            fillOpacity={geom.isBeyondView ? 0.1 : 0.16}
                            stroke={geom.isBeyondView ? 'var(--color-status-warning)' : geom.accentColor}
                            strokeOpacity={geom.isBeyondView ? 0.45 : 0.6}
                            strokeWidth={1.25}
                          />
                          <g clipPath={`url(#${mobClipId})`}>
                            {geom.progressW > 0 && (
                              <rect
                                x={geom.startX}
                                y={5}
                                width={geom.progressW}
                                height={18}
                                fill={geom.accentColor}
                                fillOpacity={0.85}
                              />
                            )}
                            {geom.hasOverrun && (
                              <rect
                                x={Math.max(geom.startX, geom.targetX)}
                                y={5}
                                width={Math.max(2, geom.endX - Math.max(geom.startX, geom.targetX))}
                                height={18}
                                fill="var(--color-status-warning)"
                                fillOpacity={0.32}
                              />
                            )}
                          </g>
                          {!geom.isBeyondView && (
                            <circle
                              cx={geom.endX}
                              cy={14}
                              r={4}
                              fill={geom.dotColor}
                              stroke="var(--color-card)"
                              strokeWidth={1.5}
                            />
                          )}
                          {canPlaceRight && (
                            <text
                              x={geom.endX + 8}
                              y={17.5}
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
                              y={17.5}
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
                            y2={26}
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
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      ) : (
        <div className="rounded-xl border border-border/60 bg-card overflow-x-auto">
          <div className="min-w-[660px]">
            {/* Aligned Column Header */}
            <div className="flex border-b border-border/60 bg-muted/25">
              <div className="w-[248px] lg:w-[292px] shrink-0 h-11 px-3 border-r border-border/60 flex items-center justify-between text-micro font-semibold uppercase tracking-wider text-muted-foreground">
                <span>Priority &amp; Goal</span>
                <span>Status</span>
              </div>
              <div ref={trackRef} className="flex-1 min-w-0 h-11">
                <svg
                  width={trackWidth}
                  height={HEADER_H}
                  viewBox={`0 0 ${trackWidth} ${HEADER_H}`}
                  className="block w-full select-none"
                  aria-hidden="true"
                >
                  {/* Year Band Labels */}
                  {visibleYearMarkers.map((ym) => (
                    <text
                      key={`yr_${ym.year}`}
                      x={ym.x}
                      y={15}
                      fontSize={10}
                      fontWeight={700}
                      fill="var(--color-foreground)"
                      textAnchor={ym.x > trackWidth - 36 ? 'end' : 'start'}
                    >
                      {ym.year}
                    </text>
                  ))}

                  {/* Month Axis Ticks */}
                  {monthTicks.map((tick, idx) => {
                    const x = monthToX(tick.month);
                    const anchor =
                      idx === 0 ? 'start' : idx === monthTicks.length - 1 ? 'end' : 'middle';
                    if (tick.month === 0) {
                      return (
                        <g key="tick_today">
                          <rect
                            x={x}
                            y={22}
                            width={42}
                            height={16}
                            rx={4}
                            fill="var(--color-primary)"
                            fillOpacity={0.14}
                          />
                          <text
                            x={x + 21}
                            y={33}
                            fontSize={10}
                            fontWeight={700}
                            fill="var(--color-primary)"
                            textAnchor="middle"
                          >
                            Today
                          </text>
                        </g>
                      );
                    }
                    return (
                      <text
                        key={`tick_${tick.month}`}
                        x={x}
                        y={34}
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
              {/* Left Priority & Progress Pane */}
              <div className="w-[248px] lg:w-[292px] shrink-0 border-r border-border/60 bg-card">
                {rows.map((row) => {
                  if (row.kind === 'group') {
                    return (
                      <div
                        key={row.key}
                        className="h-9 box-border px-3 border-b border-border/50 bg-muted/35 flex items-center justify-between gap-2"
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
                  const isSelected = activeGoal.goalId === g.goalId;
                  const pct = geom?.pctFunded ?? 0;
                  const pace = geom?.pace ?? getPaceStatus(g, now);
                  const depGoal = g.dependsOnGoalId ? goalById.get(g.dependsOnGoalId) : null;
                  const dotClass = g.isFunded
                    ? 'bg-status-positive'
                    : CHART_BG_CLASSES[row.colorIndex % CHART_BG_CLASSES.length];

                  return (
                    <button
                      key={row.key}
                      type="button"
                      onClick={() => setSelectedGoalId(g.goalId)}
                      onMouseEnter={() => setHoveredGoalId(g.goalId)}
                      onMouseLeave={() => setHoveredGoalId(null)}
                      className={cn(
                        'w-full h-14 box-border px-3 border-b border-border/40 flex flex-col justify-center gap-0.5 text-left text-xs transition-colors cursor-pointer',
                        isSelected ? 'bg-primary/[0.06]' : 'hover:bg-muted/30'
                      )}
                    >
                      <div className="flex items-center justify-between gap-1.5 min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span
                            className={cn('w-2 h-2 rounded-full shrink-0', dotClass)}
                            aria-hidden="true"
                          />
                          {row.isAccountGroup && (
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
                    </button>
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
                      if (!geom || geom.goal.isFunded) return null;
                      const barY = row.centerY - BAR_H / 2;
                      return (
                        <clipPath key={`clip_${row.goal.goalId}`} id={`${uid}-clip-${row.goal.goalId.replace(/[^a-zA-Z0-9_-]/g, '_')}`}>
                          <rect x={geom.startX} y={barY} width={geom.barW} height={BAR_H} rx={6} />
                        </clipPath>
                      );
                    })}
                  </defs>

                  {/* Layer 1: Group Bands, Row Striping & Horizontal Dividers */}
                  {rows.map((row) => {
                    if (row.kind === 'group') {
                      const summaryText = row.group.goals.every((g) => g.isFunded)
                        ? 'Funded today'
                        : row.group.allFundedBy
                          ? `All funded ${formatMonthYearUTC(row.group.allFundedBy, 'short')}`
                          : row.group.isAccountGroup
                            ? 'Long-term horizon'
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
                              x={todayX + 4}
                              y={row.yTop + 22}
                              fontSize={10}
                              fontWeight={500}
                              fill="var(--color-muted-foreground)"
                            >
                              {row.group.sublabel} · Waterfall priority
                            </text>
                          )}
                          {summaryText && (
                            <text
                              x={trackWidth - padRight}
                              y={row.yTop + 22}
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

                    const isSelected = activeGoal.goalId === row.goal.goalId;
                    const isHovered = hoveredGoalId === row.goal.goalId;
                    return (
                      <g key={`band_${row.key}`}>
                        <rect
                          x={0}
                          y={row.yTop}
                          width={trackWidth}
                          height={row.height}
                          fill={
                            isSelected
                              ? 'var(--color-primary)'
                              : isHovered || row.rowIndex % 2 === 1
                                ? 'var(--color-muted)'
                                : 'transparent'
                          }
                          fillOpacity={isSelected ? 0.06 : isHovered ? 0.25 : 0.14}
                        />
                        <line
                          x1={0}
                          y1={row.yTop + row.height}
                          x2={trackWidth}
                          y2={row.yTop + row.height}
                          stroke="var(--color-border)"
                          strokeOpacity={0.4}
                          strokeWidth={1}
                        />
                      </g>
                    );
                  })}

                  {/* Layer 2: Continuous Vertical Gridlines & Today Reference Line */}
                  {monthTicks.map((tick) => {
                    const x = monthToX(tick.month);
                    return (
                      <line
                        key={`vline_${tick.month}`}
                        x1={x}
                        y1={0}
                        x2={x}
                        y2={totalBodyHeight}
                        stroke={tick.month === 0 ? 'var(--color-primary)' : 'var(--color-border)'}
                        strokeWidth={tick.month === 0 ? 1.5 : 1}
                        strokeDasharray={tick.month === 0 ? undefined : '3 3'}
                        opacity={tick.month === 0 ? 0.65 : 0.45}
                      />
                    );
                  })}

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
                      opacity={edge.isHighlighted ? 0.95 : 0.65}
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
                    const completionLabel = g.isFunded
                      ? 'Funded'
                      : geom.isBeyondView
                        ? geom.pace.label
                        : g.projectedFundDate
                          ? g.monthsToFund !== null && g.monthsToFund > 0
                            ? `${formatMonthYearUTC(g.projectedFundDate, 'short')} · ${g.monthsToFund}mo`
                            : formatMonthYearUTC(g.projectedFundDate, 'short')
                          : geom.pace.label;

                    const approxLabelW = completionLabel.length * 6.2 + 8;
                    const canPlaceRight = !g.isFunded && !geom.isBeyondView && geom.endX + approxLabelW + 18 <= trackWidth - 4;
                    const canPlaceInside =
                      !g.isFunded &&
                      !geom.isBeyondView &&
                      !canPlaceRight &&
                      geom.barW >= approxLabelW + 22 &&
                      geom.endX - (geom.startX + geom.progressW) >= approxLabelW + 14;
                    const canPlaceLeft =
                      !g.isFunded && !geom.isBeyondView && !canPlaceRight && !canPlaceInside && geom.startX >= approxLabelW + 14;

                    return (
                      <g
                        key={`bar_${g.goalId}`}
                        data-testid="gantt-bar"
                        aria-label={`${g.goalName}: ${completionLabel}`}
                        onClick={() => setSelectedGoalId(g.goalId)}
                        onMouseEnter={() => setHoveredGoalId(g.goalId)}
                        onMouseLeave={() => setHoveredGoalId(null)}
                        className="cursor-pointer"
                      >
                        {/* Full-row transparent hit target */}
                        <rect x={0} y={row.yTop} width={trackWidth} height={row.height} fill="transparent" />

                        {g.isFunded ? (
                          <g>
                            <rect
                              x={todayX + 2}
                              y={row.centerY - 12}
                              width={74}
                              height={24}
                              rx={12}
                              fill="var(--color-status-positive)"
                              fillOpacity={0.14}
                              stroke="var(--color-status-positive)"
                              strokeOpacity={0.45}
                              strokeWidth={1}
                            />
                            <circle
                              cx={todayX + 14}
                              cy={row.centerY}
                              r={3.5}
                              fill="var(--color-status-positive)"
                            />
                            <text
                              x={todayX + 24}
                              y={row.centerY + 3.5}
                              fontSize={10}
                              fontWeight={700}
                              fill="var(--color-status-positive)"
                            >
                              Funded
                            </text>
                          </g>
                        ) : (
                          <g>
                            {/* Bar Runway Base */}
                            <rect
                              x={geom.startX}
                              y={barY}
                              width={geom.barW}
                              height={BAR_H}
                              rx={6}
                              fill={geom.isBeyondView ? 'var(--color-status-warning)' : geom.accentColor}
                              fillOpacity={geom.isBeyondView ? 0.1 : 0.16}
                              stroke={geom.isBeyondView ? 'var(--color-status-warning)' : geom.accentColor}
                              strokeOpacity={geom.isBeyondView ? 0.45 : 0.6}
                              strokeWidth={1.25}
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
                              <g>
                                <polygon
                                  points={`${geom.endX - 9},${row.centerY - 4} ${geom.endX - 3},${row.centerY} ${geom.endX - 9},${row.centerY + 4}`}
                                  fill="var(--color-status-warning)"
                                  opacity={0.85}
                                />
                                {(geom.barW >= 68 || geom.startX >= 64) && (
                                  <text
                                    x={geom.barW >= 68 ? geom.endX - 14 : geom.startX - 8}
                                    y={row.centerY + 3.5}
                                    fontSize={10}
                                    fontWeight={600}
                                    fill="var(--color-status-warning)"
                                    textAnchor="end"
                                  >
                                    {completionLabel}
                                  </text>
                                )}
                              </g>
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
                              y1={row.yTop + 6}
                              x2={geom.targetX}
                              y2={row.yTop + row.height - 6}
                              stroke="var(--color-foreground)"
                              strokeWidth={1.25}
                              strokeDasharray="3 2"
                              opacity={0.7}
                            />
                            <polygon
                              points={`${geom.targetX},${row.yTop + 3} ${geom.targetX + 4},${row.yTop + 7} ${geom.targetX},${row.yTop + 11} ${geom.targetX - 4},${row.yTop + 7}`}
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
                            cy={row.yTop + 10}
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

      {/* Compact Gantt Legend */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-micro text-muted-foreground">
        <div className="flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-sm bg-chart-1 inline-block" />
          <span>Funded share</span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-sm bg-primary/20 border border-primary/50 inline-block" />
          <span>Saving window</span>
        </div>
        {dependencyEdges.length > 0 && (
          <div className="flex items-center gap-1.5">
            <GitBranch className="w-3 h-3 text-muted-foreground" />
            <span>Dependency sequence</span>
          </div>
        )}
        <div className="flex items-center gap-1.5">
          <span className="w-2 h-2 rotate-45 border border-foreground bg-card inline-block" />
          <span>Target deadline</span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-full bg-amber-500 inline-block" />
          <span>Behind / Spend</span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-full bg-status-positive inline-block" />
          <span>Earmarked</span>
        </div>
      </div>

      {/* Selected Goal Inspector */}
      {activeGoal && (
        <div className="rounded-lg border border-border/50 bg-muted/25 px-3 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
          <div className="space-y-1 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-semibold text-foreground truncate">{activeGoal.goalName}</span>
              <span className="text-micro px-1.5 py-0.5 rounded bg-muted text-muted-foreground">
                {activeGoal.accountName ?? 'Manual'}
              </span>
              {activeDependsOnGoal && (
                <span className="inline-flex items-center gap-1 text-micro px-1.5 py-0.5 rounded bg-primary/10 text-primary font-medium border border-primary/20">
                  <CornerDownRight className="w-3 h-3 shrink-0" />
                  <span>After: {activeDependsOnGoal.goalName}</span>
                </span>
              )}
              <span className={getPacePillClass(activePace.tone)}>
                {activePace.label}
              </span>
            </div>
            <div className="text-micro text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-0.5">
              <span>
                Progress: <strong className="text-foreground">{activePct.toFixed(0)}%</strong> (
                <span className="blur-number">
                  {formatCurrency(activeGoal.allocatedAmount)} / {formatCurrency(activeGoal.targetAmount)}
                </span>
                )
              </span>
              {activeGoal.fundingStartMonth !== null && !activeGoal.isFunded && (
                <span>
                  Window:{' '}
                  <strong className="text-foreground">
                    {activeGoal.fundingStartMonth === 0
                      ? 'Today'
                      : formatMonthYearUTC(
                          addMonthsYM(startYear, startMonth, activeGoal.fundingStartMonth)
                        )}
                  </strong>{' '}
                  →{' '}
                  <strong className="text-foreground">
                    {activeGoal.projectedFundDate
                      ? formatMonthYearUTC(activeGoal.projectedFundDate)
                      : '10+ yrs'}
                  </strong>
                  {activeGoal.monthsToFund !== null && activeGoal.monthsToFund > 0 && (
                    <span className="text-muted-foreground">
                      {' '}
                      (
                      {Math.max(1, activeGoal.monthsToFund - (activeGoal.fundingStartMonth ?? 0))}
                      mo build)
                    </span>
                  )}
                </span>
              )}
              {activeGoal.targetDate && (
                <span>
                  Target:{' '}
                  <strong className="text-foreground">
                    {formatMonthYearUTC(activeGoal.targetDate.slice(0, 7))}
                  </strong>
                </span>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 text-micro text-muted-foreground shrink-0">
            {activeGoal.type !== 'payoff' && activeGoal.linkedAccountId && (
              <span className="px-2 py-0.5 rounded bg-background border border-border/60">
                {activeGoal.spendOnCompletion ? 'Spends on completion' : 'Stays earmarked'}
              </span>
            )}
            {activeGoal.expectedAnnualReturn > 0 && (
              <span className="px-2 py-0.5 rounded bg-background border border-border/60">
                {activeGoal.expectedAnnualReturn}%/yr return
              </span>
            )}
          </div>
        </div>
      )}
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

  const timelineGoals = useMemo(() => {
    if (!data) return [];
    const list: GoalProjection[] = [];
    if (selectedAccountId === 'all') {
      for (const acct of data.accounts) {
        list.push(...acct.goals);
      }
      list.push(...(data.unlinkedGoals ?? []));
    } else {
      const acct = data.accounts.find((a) => a.accountId === selectedAccountId);
      if (acct) list.push(...acct.goals);
    }
    return list.filter((g) => g.targetAmount > 0 || g.type === 'payoff');
  }, [data, selectedAccountId]);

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
    totalSpendOutflow,
    spendEventCount,
    maxReturnPct,
  } = useMemo(() => {
    if (!activeCashflowAccount) {
      return {
        cashflowData: [] as CashflowChartRow[],
        cashflowGoals: [] as GoalProjection[],
        cashflowReserve: 0,
        cashflowTicks: [] as string[],
        cashflowYMax: 0,
        isPayoffOnly: false,
        totalSpendOutflow: 0,
        spendEventCount: 0,
        maxReturnPct: 0,
      };
    }

    const goals = activeCashflowAccount.goals.filter((g) => g.targetAmount > 0 || g.type === 'payoff');
    const payoffOnly = goals.length > 0 && goals.every((g) => g.type === 'payoff');
    let maxVal = 0;
    let maxReserve = 0;
    let totalSpend = 0;
    let spendCount = 0;
    const maxRet = goals.reduce((max, g) => Math.max(max, g.expectedAnnualReturn), 0);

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
        totalSpend = round2(totalSpend + pt.spendOutflow);
        spendCount += (pt.fundingDetails ?? []).filter((d) => d.spendOnCompletion).length || 1;
      }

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
      totalSpendOutflow: totalSpend,
      spendEventCount: spendCount,
      maxReturnPct: maxRet,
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

  if (!data || (!hasAnyLinked && !hasAnyUnlinked)) {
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

  const allShownFunded = timelineGoals.length > 0 && timelineGoals.every((g) => g.willFund);
  const allShownFundedNow = allShownFunded && timelineGoals.every((g) => g.isFunded);
  const overallFundedBy = allShownFunded
    ? timelineGoals.reduce<string | null>((latest, g) => {
        if (!g.projectedFundDate) return latest;
        if (!latest || g.projectedFundDate > latest) return g.projectedFundDate;
        return latest;
      }, null)
    : null;
  const someWontFund = timelineGoals.some((g) => !g.willFund);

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
              selectedAccountId={selectedAccountId}
              horizon={horizon}
              isMobile={isMobile}
            />
          )}

          {/* View 2: Single-Account Stacked Goal Allocation & Cashflow Chart */}
          {viewMode === 'cashflow' && activeCashflowAccount && (
            <div className="space-y-3">
              {/* 4-KPI Summary Strip */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                <div className="rounded-lg border border-border/50 bg-muted/20 px-3 py-2">
                  <div className="text-micro text-muted-foreground">
                    {isPayoffOnly ? 'Current Debt' : 'Current Balance'}
                  </div>
                  <div className="text-sm font-bold text-foreground tabular-nums blur-number">
                    {formatCurrency(Math.abs(activeCashflowAccount.accountBalance))}
                  </div>
                </div>
                <div className="rounded-lg border border-border/50 bg-muted/20 px-3 py-2">
                  <div className="text-micro text-muted-foreground">
                    {isPayoffOnly ? 'Monthly Payment' : 'Monthly Inflow'}
                  </div>
                  <div className="text-sm font-bold text-foreground tabular-nums blur-number flex items-center gap-1.5">
                    <span>+{formatCurrency(activeCashflowAccount.monthlyInflow)}/mo</span>
                    {maxReturnPct > 0 && (
                      <span className="text-micro font-medium text-chart-1">+{maxReturnPct}%/yr</span>
                    )}
                  </div>
                </div>
                <div className="rounded-lg border border-border/50 bg-muted/20 px-3 py-2">
                  <div className="text-micro text-muted-foreground">Safety Reserve</div>
                  <div className="text-sm font-bold text-foreground tabular-nums blur-number">
                    {formatCurrency(cashflowReserve)}
                  </div>
                </div>
                <div className="rounded-lg border border-border/50 bg-muted/20 px-3 py-2">
                  <div className="text-micro text-muted-foreground">Projected Spend</div>
                  <div className="text-sm font-bold text-foreground tabular-nums blur-number">
                    {spendEventCount > 0
                      ? `-${formatCurrency(totalSpendOutflow)} (${spendEventCount})`
                      : 'None (earmarked)'}
                  </div>
                </div>
              </div>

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
                <div className="flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-status-positive inline-block" />
                  <span>{isPayoffOnly ? 'Payoff reached' : 'Earmarked milestone'}</span>
                </div>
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

          {/* Projections Summary Alerts */}
          {timelineGoals.length > 0 && (
            <div className="space-y-2">
              {allShownFunded && (
                <div className="flex items-center gap-2 p-2.5 rounded-lg bg-chart-1/10 border border-chart-1/20">
                  <CheckCircle2 className="w-4 h-4 text-chart-1 shrink-0" />
                  <span className="text-xs text-chart-1 font-medium">
                    {allShownFundedNow
                      ? 'All active goals are currently funded'
                      : `All goals projected to be funded by ${formatMonthYearUTC(overallFundedBy, 'long')} at this savings rate`}
                  </span>
                </div>
              )}

              {someWontFund && (
                <div className="flex items-center gap-2 p-2.5 rounded-lg bg-amber-500/10 border border-amber-500/20">
                  <AlertCircle className="w-4 h-4 text-amber-500 shrink-0" />
                  <span className="text-xs text-amber-500 font-medium">
                    Some goals may not be fully funded within 10 years at the current savings rate
                  </span>
                </div>
              )}
            </div>
          )}
        </CardContent>
      )}
    </Card>
  );
}
