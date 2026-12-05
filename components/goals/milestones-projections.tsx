'use client';

import { useState, useEffect, useMemo, useRef } from 'react';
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
      label: `${formatMonthYearUTC(goal.projectedFundDate)} (${goal.monthsToFund}mo)`,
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

function truncateLabel(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

interface GanttGroup {
  key: string;
  label: string;
  sublabel: string | null;
  goals: GoalProjection[];
}

type GanttRenderItem =
  | { kind: 'group'; key: string; label: string; sublabel: string | null; y: number; height: number }
  | {
      kind: 'goal';
      key: string;
      goal: GoalProjection;
      y: number;
      height: number;
      prevGoalEndMonth: number | null;
      prevGoalMidY: number | null;
    };

function GoalTimelineGantt({
  accounts,
  unlinkedGoals,
  selectedAccountId,
}: {
  accounts: AccountProjection[];
  unlinkedGoals: GoalProjection[];
  selectedAccountId: string;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [containerWidth, setContainerWidth] = useState(720);
  const [selectedGoalId, setSelectedGoalId] = useState<string | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;
    const updateWidth = () => {
      const w = el.clientWidth;
      if (w > 0) setContainerWidth(w);
    };
    updateWidth();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect?.width ?? el.clientWidth;
      if (w > 0) setContainerWidth(Math.round(w));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const now = useMemo(() => new Date(), []);
  const startYear = now.getUTCFullYear();
  const startMonth = now.getUTCMonth() + 1;

  const groups = useMemo<GanttGroup[]>(() => {
    const result: GanttGroup[] = [];
    const shownAccounts =
      selectedAccountId === 'all'
        ? accounts
        : accounts.filter((a) => a.accountId === selectedAccountId);

    for (const acct of shownAccounts) {
      const acctGoals = acct.goals.filter((g) => g.targetAmount > 0 || g.type === 'payoff');
      if (acctGoals.length > 0) {
        result.push({
          key: `acct_${acct.accountId}`,
          label: acct.accountName,
          sublabel: `${formatCurrency(acct.monthlyInflow)}/mo`,
          goals: acctGoals,
        });
      }
    }

    if (selectedAccountId === 'all') {
      const manual = unlinkedGoals.filter((g) => g.targetAmount > 0 || g.type === 'payoff');
      if (manual.length > 0) {
        result.push({
          key: 'unlinked',
          label: 'Manual Goals',
          sublabel: null,
          goals: manual,
        });
      }
    }

    return result;
  }, [accounts, unlinkedGoals, selectedAccountId]);

  const allGoals = useMemo(() => groups.flatMap((grp) => grp.goals), [groups]);

  useEffect(() => {
    if (allGoals.length === 0) {
      setSelectedGoalId(null);
      return;
    }
    if (!selectedGoalId || !allGoals.some((g) => g.goalId === selectedGoalId)) {
      setSelectedGoalId(allGoals[0].goalId);
    }
  }, [allGoals, selectedGoalId]);

  const isNarrow = containerWidth < 560;
  const headerH = 26;
  const groupRowH = isNarrow ? 24 : 26;
  const goalRowH = isNarrow ? 54 : 42;
  const bottomPad = 8;

  const labelW = isNarrow ? 0 : Math.min(230, Math.max(150, Math.round(containerWidth * 0.34)));
  const chartLeft = isNarrow ? 10 : labelW + 14;
  const chartRight = Math.max(chartLeft + 140, containerWidth - 16);
  const chartW = Math.max(140, chartRight - chartLeft);

  const { maxMonths, ticks } = useMemo(() => {
    let highest = 12;
    for (const g of allGoals) {
      if (g.willFund && g.monthsToFund !== null && g.monthsToFund > highest) {
        highest = g.monthsToFund;
      }
      const tm = getMonthsUntilDate(g.targetDate, now);
      if (tm !== null && tm > highest && tm <= 120) {
        highest = tm;
      }
    }
    const roundedMax = Math.min(120, Math.max(12, Math.ceil(highest / 6) * 6));
    const fractions = isNarrow ? [0, 0.33, 0.67, 1] : [0, 0.25, 0.5, 0.75, 1];
    const computedTicks = fractions.map((frac, idx) => {
      const m = Math.round(roundedMax * frac);
      return {
        month: m,
        idx,
        total: fractions.length,
        label: m === 0 ? 'Today' : formatMonthYearUTC(addMonthsYM(startYear, startMonth, m), 'short'),
      };
    });
    return { maxMonths: roundedMax, ticks: computedTicks };
  }, [allGoals, now, startYear, startMonth, isNarrow]);

  const monthToX = (m: number): number => {
    const clamped = Math.max(0, Math.min(maxMonths, m));
    return round2(chartLeft + (clamped / maxMonths) * chartW);
  };

  const { items, totalHeight } = useMemo(() => {
    const list: GanttRenderItem[] = [];
    let cursorY = headerH + 4;
    const showGroupHeaders = groups.length > 1 || (groups[0]?.key.startsWith('acct_') ?? false);

    for (const grp of groups) {
      if (showGroupHeaders) {
        list.push({
          kind: 'group',
          key: grp.key,
          label: grp.label,
          sublabel: grp.sublabel,
          y: cursorY,
          height: groupRowH,
        });
        cursorY += groupRowH;
      }

      let prevEndMonth: number | null = null;
      let prevMidY: number | null = null;

      for (const g of grp.goals) {
        const barCenterOffset = isNarrow ? 34 : Math.round(goalRowH / 2);
        const currMidY = cursorY + barCenterOffset;
        list.push({
          kind: 'goal',
          key: g.goalId,
          goal: g,
          y: cursorY,
          height: goalRowH,
          prevGoalEndMonth: prevEndMonth,
          prevGoalMidY: prevMidY,
        });
        if (grp.key !== 'unlinked' && g.willFund && g.monthsToFund !== null) {
          prevEndMonth = g.monthsToFund;
          prevMidY = currMidY;
        }
        cursorY += goalRowH;
      }
      cursorY += 4;
    }

    return { items: list, totalHeight: Math.max(120, cursorY + bottomPad) };
  }, [groups, groupRowH, goalRowH, isNarrow]);

  if (allGoals.length === 0) {
    return (
      <div className="py-8 text-center text-xs text-muted-foreground">
        No active goals match the selected filter.
      </div>
    );
  }

  const activeGoal = allGoals.find((g) => g.goalId === selectedGoalId) ?? allGoals[0];
  const activePace = getPaceStatus(activeGoal, now);
  const activePct = calcGoalProgress(
    activeGoal.targetAmount,
    activeGoal.allocatedAmount,
    activeGoal.type,
    activeGoal.initialAmount
  );

  return (
    <div ref={containerRef} className="space-y-3">
      {/* Legend */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-micro text-muted-foreground">
        <div className="flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-sm bg-chart-1 inline-block" />
          <span>Funded share</span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-sm bg-primary/25 inline-block" />
          <span>Active saving window</span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="w-2 h-2 rotate-45 border border-foreground bg-card inline-block" />
          <span>Target deadline</span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-full bg-amber-500 inline-block" />
          <span>Spend event</span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-full bg-status-positive inline-block" />
          <span>Earmarked / Paid off</span>
        </div>
      </div>

      {/* 1:1 Pixel-Aspect Responsive SVG Gantt */}
      <div className="w-full overflow-hidden rounded-lg border border-border/50 bg-background/40">
        <svg
          width={containerWidth}
          height={totalHeight}
          viewBox={`0 0 ${containerWidth} ${totalHeight}`}
          className="block w-full select-none"
          role="img"
          aria-label="Goals funding waterfall Gantt chart"
        >
          {/* Header Bottom Divider */}
          <line
            x1={0}
            y1={headerH}
            x2={containerWidth}
            y2={headerH}
            stroke="var(--color-border)"
            strokeWidth={1}
          />

          {/* Header Column Title (Desktop) */}
          {!isNarrow && (
            <text
              x={12}
              y={17}
              fontSize={10}
              fontWeight={600}
              fill="var(--color-muted-foreground)"
            >
              GOAL / PRIORITY
            </text>
          )}

          {/* Calendar Gridlines & Header Ticks */}
          {ticks.map((tick) => {
            const x = monthToX(tick.month);
            const anchor =
              tick.idx === 0 ? 'start' : tick.idx === tick.total - 1 ? 'end' : 'middle';
            return (
              <g key={`tick_${tick.month}`}>
                <line
                  x1={x}
                  y1={headerH}
                  x2={x}
                  y2={totalHeight - bottomPad}
                  stroke={tick.month === 0 ? 'var(--color-primary)' : 'var(--color-border)'}
                  strokeWidth={tick.month === 0 ? 1.5 : 1}
                  strokeDasharray={tick.month === 0 ? undefined : '3 3'}
                  opacity={tick.month === 0 ? 0.65 : 0.45}
                />
                <text
                  x={x}
                  y={17}
                  fontSize={10}
                  fontWeight={tick.month === 0 ? 700 : 500}
                  fill={tick.month === 0 ? 'var(--color-primary)' : 'var(--color-muted-foreground)'}
                  textAnchor={anchor}
                >
                  {tick.label}
                </text>
              </g>
            );
          })}

          {/* Rows */}
          {items.map((item) => {
            if (item.kind === 'group') {
              return (
                <g key={item.key}>
                  <rect
                    x={0}
                    y={item.y}
                    width={containerWidth}
                    height={item.height}
                    fill="var(--color-muted)"
                    opacity={0.4}
                  />
                  <text
                    x={12}
                    y={item.y + 17}
                    fontSize={10}
                    fontWeight={700}
                    fill="var(--color-muted-foreground)"
                  >
                    {truncateLabel(item.label.toUpperCase(), isNarrow ? 26 : 30)}
                  </text>
                  {item.sublabel && (
                    <text
                      x={containerWidth - 12}
                      y={item.y + 17}
                      fontSize={10}
                      fontWeight={600}
                      fill="var(--color-muted-foreground)"
                      textAnchor="end"
                    >
                      {item.sublabel}
                    </text>
                  )}
                </g>
              );
            }

            const g = item.goal;
            const isSelected = activeGoal.goalId === g.goalId;
            const pace = getPaceStatus(g, now);
            const pctFunded = calcGoalProgress(
              g.targetAmount,
              g.allocatedAmount,
              g.type,
              g.initialAmount
            );

            const startM = g.fundingStartMonth ?? 0;
            const endM = g.willFund && g.monthsToFund !== null ? g.monthsToFund : maxMonths;
            const startX = monthToX(startM);
            const endX = g.isFunded ? startX : Math.max(startX + 12, monthToX(endM));
            const barW = Math.max(0, endX - startX);
            const barCenterY = isNarrow ? item.y + 34 : item.y + Math.round(item.height / 2);
            const barH = 16;
            const barY = barCenterY - barH / 2;

            const runwayColor = pace.isBehindTarget
              ? 'var(--color-status-warning)'
              : 'var(--color-primary)';
            const fillColor = g.isFunded
              ? 'var(--color-status-positive)'
              : pace.isBehindTarget
                ? 'var(--color-status-warning)'
                : 'var(--color-chart-1)';
            const dotColor = g.spendOnCompletion
              ? 'var(--color-status-warning)'
              : 'var(--color-status-positive)';

            const hasTargetPin =
              pace.targetMonths !== null &&
              pace.targetMonths >= 0 &&
              pace.targetMonths <= maxMonths;
            const targetX = hasTargetPin && pace.targetMonths !== null ? monthToX(pace.targetMonths) : 0;
            const isOverdue = pace.targetMonths !== null && pace.targetMonths < 0 && !g.isFunded;
            const hasOverrun =
              hasTargetPin &&
              pace.targetMonths !== null &&
              g.willFund &&
              endM > pace.targetMonths &&
              targetX < endX;

            // Waterfall dependency connector from preceding goal in same account
            const hasConnector =
              item.prevGoalMidY !== null &&
              item.prevGoalEndMonth !== null &&
              g.fundingStartMonth !== null &&
              g.fundingStartMonth > 0;
            const connectorStartX = hasConnector && item.prevGoalEndMonth !== null
              ? monthToX(item.prevGoalEndMonth)
              : 0;

            const statusText = g.isFunded
              ? 'Funded'
              : g.willFund && g.projectedFundDate
                ? `${formatMonthYearUTC(g.projectedFundDate)} (${g.monthsToFund}mo)`
                : !g.linkedAccountId && g.monthlyContribution <= 0
                  ? 'Set $/mo'
                  : '10+ yrs';

            const placeLabelLeft = !g.isFunded && endX > chartRight - 108;

            return (
              <g
                key={item.key}
                className="cursor-pointer"
                onMouseEnter={() => setSelectedGoalId(g.goalId)}
                onClick={() => setSelectedGoalId(g.goalId)}
              >
                {/* Row Background / Active Highlight */}
                <rect
                  x={0}
                  y={item.y}
                  width={containerWidth}
                  height={item.height}
                  fill={isSelected ? 'var(--color-primary)' : 'transparent'}
                  opacity={isSelected ? 0.06 : 0}
                />
                <line
                  x1={0}
                  y1={item.y + item.height}
                  x2={containerWidth}
                  y2={item.y + item.height}
                  stroke="var(--color-border)"
                  strokeWidth={1}
                  opacity={0.25}
                />

                {/* Goal Label */}
                {isNarrow ? (
                  <>
                    <text
                      x={10}
                      y={item.y + 15}
                      fontSize={11}
                      fontWeight={600}
                      fill="var(--color-foreground)"
                    >
                      {truncateLabel(g.goalName, Math.floor((containerWidth - 110) / 6.5))}
                    </text>
                    <text
                      x={containerWidth - 10}
                      y={item.y + 15}
                      fontSize={10}
                      fontWeight={600}
                      fill={
                        pace.tone === 'positive'
                          ? 'var(--color-status-positive)'
                          : pace.tone === 'warning'
                            ? 'var(--color-status-warning)'
                            : 'var(--color-muted-foreground)'
                      }
                      textAnchor="end"
                    >
                      {pace.label}
                    </text>
                  </>
                ) : (
                  <>
                    <text
                      x={12}
                      y={item.y + 18}
                      fontSize={11}
                      fontWeight={600}
                      fill="var(--color-foreground)"
                    >
                      {truncateLabel(g.goalName, Math.floor((labelW - 18) / 6.5))}
                    </text>
                    <text
                      x={12}
                      y={item.y + 32}
                      fontSize={10}
                      fill="var(--color-muted-foreground)"
                    >
                      {formatCurrency(g.allocatedAmount)} / {formatCurrency(g.targetAmount)}
                    </text>
                  </>
                )}

                {/* Waterfall Dependency Connector */}
                {hasConnector && item.prevGoalMidY !== null && (
                  <path
                    d={`M ${connectorStartX} ${item.prevGoalMidY + 6} L ${connectorStartX} ${barCenterY} L ${startX} ${barCenterY}`}
                    fill="none"
                    stroke="var(--color-muted-foreground)"
                    strokeWidth={1.25}
                    strokeDasharray="3 2"
                    opacity={0.6}
                  />
                )}

                {/* Task Bar */}
                {g.isFunded ? (
                  <g>
                    <polygon
                      points={`${startX},${barCenterY - 6} ${startX + 6},${barCenterY} ${startX},${barCenterY + 6} ${startX - 6},${barCenterY}`}
                      fill="var(--color-status-positive)"
                      stroke="var(--color-card)"
                      strokeWidth={1.5}
                    />
                    <text
                      x={startX + 11}
                      y={barCenterY + 3.5}
                      fontSize={10}
                      fontWeight={600}
                      fill="var(--color-status-positive)"
                    >
                      Funded
                    </text>
                  </g>
                ) : (
                  <g>
                    {/* Active Runway Bar */}
                    <rect
                      x={startX}
                      y={barY}
                      width={barW}
                      height={barH}
                      rx={4}
                      fill={runwayColor}
                      opacity={g.willFund ? 0.24 : 0.14}
                    />

                    {/* Funded Progress Fill */}
                    {pctFunded > 0 && (
                      <rect
                        x={startX}
                        y={barY}
                        width={Math.min(barW, Math.max(6, round2((pctFunded / 100) * barW)))}
                        height={barH}
                        rx={4}
                        fill={fillColor}
                      />
                    )}

                    {/* Overrun Segment beyond Target Deadline */}
                    {hasOverrun && (
                      <rect
                        x={Math.max(startX, targetX)}
                        y={barY}
                        width={Math.max(2, endX - Math.max(startX, targetX))}
                        height={barH}
                        rx={3}
                        fill="var(--color-status-warning)"
                        opacity={0.35}
                      />
                    )}

                    {/* Completion Milestone Dot or Open-Ended Arrow */}
                    {g.willFund ? (
                      <circle
                        cx={endX}
                        cy={barCenterY}
                        r={5}
                        fill={dotColor}
                        stroke="var(--color-card)"
                        strokeWidth={2}
                      />
                    ) : (
                      <polygon
                        points={`${endX - 6},${barCenterY - 4} ${endX},${barCenterY} ${endX - 6},${barCenterY + 4}`}
                        fill="var(--color-status-warning)"
                        opacity={0.8}
                      />
                    )}

                    {/* Duration / Date Label */}
                    <text
                      x={placeLabelLeft ? Math.max(chartLeft + 4, endX - 9) : endX + 9}
                      y={barCenterY + 3.5}
                      fontSize={10}
                      fontWeight={600}
                      fill={g.willFund ? 'var(--color-foreground)' : 'var(--color-status-warning)'}
                      textAnchor={placeLabelLeft ? 'end' : 'start'}
                    >
                      {statusText}
                    </text>
                  </g>
                )}

                {/* Target Deadline Pin */}
                {hasTargetPin && (
                  <g>
                    <line
                      x1={targetX}
                      y1={barY - 3}
                      x2={targetX}
                      y2={barY + barH + 3}
                      stroke="var(--color-foreground)"
                      strokeWidth={1.5}
                      strokeDasharray="3 2"
                      opacity={0.75}
                    />
                    <polygon
                      points={`${targetX},${barY - 6} ${targetX + 4},${barY - 2} ${targetX},${barY + 2} ${targetX - 4},${barY - 2}`}
                      fill="var(--color-card)"
                      stroke="var(--color-foreground)"
                      strokeWidth={1.5}
                    />
                  </g>
                )}

                {/* Overdue Pin */}
                {isOverdue && (
                  <circle
                    cx={monthToX(0)}
                    cy={barY - 2}
                    r={3.5}
                    fill="var(--color-destructive)"
                  />
                )}
              </g>
            );
          })}
        </svg>
      </div>

      {/* Selected Goal Inspector Strip */}
      {activeGoal && (
        <div className="rounded-lg border border-border/50 bg-muted/25 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
          <div className="space-y-0.5 min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="font-semibold text-foreground truncate">{activeGoal.goalName}</span>
              <span className="text-micro px-1.5 py-0.5 rounded bg-muted text-muted-foreground">
                {activeGoal.accountName ?? 'Manual'}
              </span>
              <span
                className={cn(
                  'text-micro font-semibold px-2 py-0.5 rounded-full border',
                  activePace.tone === 'positive' &&
                    'bg-status-positive/10 text-status-positive border-status-positive/20',
                  activePace.tone === 'warning' &&
                    'bg-amber-500/10 text-amber-500 border-amber-500/20',
                  activePace.tone === 'neutral' &&
                    'bg-primary/10 text-primary border-primary/20'
                )}
              >
                {activePace.label}
              </span>
            </div>
            <div className="text-micro text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-0.5">
              <span>
                Progress: <strong className="text-foreground">{activePct.toFixed(0)}%</strong> (
                {formatCurrency(activeGoal.allocatedAmount)} / {formatCurrency(activeGoal.targetAmount)})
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
                </span>
              )}
              {activeGoal.targetDate && (
                <span>
                  Target: <strong className="text-foreground">{formatMonthYearUTC(activeGoal.targetDate.slice(0, 7))}</strong>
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
    projectionMonths: 120,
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

  // Scoped inflow list: show only the selected account in Account Cashflow view (or single-account filter)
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
          {/* Controls Header: View Switcher + Account Filter */}
          <div className="flex flex-wrap items-center justify-between gap-3">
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
              <div className="flex items-center gap-2">
                <Select
                  className="h-8 text-xs font-medium border-border"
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
              </div>
            )}
          </div>

          {/* Monthly Inflow — per visible linked account */}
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

          {/* View 1: True Gantt Waterfall Timeline */}
          {viewMode === 'timeline' && (
            <GoalTimelineGantt
              accounts={data.accounts}
              unlinkedGoals={data.unlinkedGoals ?? []}
              selectedAccountId={selectedAccountId}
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
                          />
                          <ReferenceLine
                            y={cashflowReserve}
                            stroke="var(--color-muted-foreground)"
                            strokeDasharray="4 4"
                            strokeWidth={1}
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
                          activeDot={{
                            r: 3,
                            fill: 'var(--color-foreground)',
                            stroke: 'var(--color-card)',
                          }}
                        />
                      )}

                      {/* Vertical ReferenceLines + Dots for Spend Events and Earmarked Milestones */}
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
