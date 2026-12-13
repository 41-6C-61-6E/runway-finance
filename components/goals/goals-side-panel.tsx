'use client';

import { useMemo } from 'react';
import { calcDynamicProjectionMonths, formatCurrency, formatMonthYearUTC } from '@/lib/utils/goals';
import { formatPlainPercent } from '@/lib/utils/format';
import { useCardCollapsed } from '@/lib/hooks/use-card-collapsed';
import { SidebarCollapseButton } from '@/components/ui/sidebar-collapse-button';
import { Card, CardContent } from '@/components/ui/card';
import { useGoalInflow } from './goal-inflow-context';
import { useGoalsQuery, useGoalProjectionsQuery } from '@/lib/queries/goals';
import type { GoalProjection } from '@/lib/types/goal';
import {
  Coins,
  TrendingUp,
  PieChart,
  Clock,
  AlertCircle,
} from 'lucide-react';

interface TypeBreakdown {
  count: number;
  target: number;
  current: number;
  progress: number;
}

export function GoalsSidePanel() {
  const [collapsed, setCollapsed] = useCardCollapsed('goalsSidePanel');
  const { data: goals, isLoading: loading } = useGoalsQuery();

  const summary = useMemo(() => {
    if (!goals || goals.length === 0) return null;

    const activeList = goals.filter((g) => g.status === 'active');
    const completedCount = goals.filter((g) => g.status === 'completed').length;

    const byType: Record<string, { count: number; target: number; current: number }> = {};
    let totalTarget = 0;
    let totalCurrent = 0;

    // Overview metrics reflect active goals (including payoff progress cleanly)
    const metricGoals = activeList.length > 0 ? activeList : goals;
    for (const goal of metricGoals) {
      const rawTarget = Math.max(0, parseFloat(goal.targetAmount) || 0);
      const rawCurrent = Math.max(0, parseFloat(String(goal.allocatedAmount ?? goal.currentAmount)) || 0);
      const initial = Math.max(0, parseFloat(goal.initialAmount ?? '0') || 0);

      let effTarget = rawTarget;
      let effCurrent = rawCurrent;
      if (goal.type === 'payoff') {
        effTarget = initial > rawTarget ? initial - rawTarget : initial;
        effCurrent = Math.max(0, Math.min(effTarget, initial - rawCurrent));
      } else {
        effCurrent = Math.min(rawTarget, rawCurrent);
      }

      totalTarget += effTarget;
      totalCurrent += effCurrent;

      if (!byType[goal.type]) {
        byType[goal.type] = { count: 0, target: 0, current: 0 };
      }
      byType[goal.type].count += 1;
      byType[goal.type].target += effTarget;
      byType[goal.type].current += effCurrent;
    }

    const byTypeWithProgress: Record<string, TypeBreakdown> = {};
    for (const [type, td] of Object.entries(byType)) {
      byTypeWithProgress[type] = {
        ...td,
        progress: td.target > 0 ? Math.max(0, Math.min((td.current / td.target) * 100, 100)) : 0,
      };
    }

    return {
      totalGoals: goals.length,
      activeGoals: activeList.length,
      completedGoals: completedCount,
      totalTarget,
      totalCurrent,
      overallProgress: totalTarget > 0 ? Math.max(0, Math.min((totalCurrent / totalTarget) * 100, 100)) : 0,
      byType: byTypeWithProgress,
    };
  }, [goals]);

  if (loading && !goals) {
    return (
      <Card className="shadow-sm border border-sidebar-border bg-sidebar rounded-2xl animate-pulse">
        <CardContent className="p-5 space-y-4">
          <div className="h-5 bg-muted/60 rounded w-36 mb-2" />
          <div className="h-36 bg-card rounded-full w-36 mx-auto" />
          <div className="h-20 bg-card rounded-xl" />
        </CardContent>
      </Card>
    );
  }

  if (!summary || summary.totalGoals === 0) {
    return (
      <Card className="shadow-sm border border-sidebar-border bg-sidebar rounded-2xl">
        <CardContent className="p-6 text-center">
          <div className="text-3xl mb-2">🎯</div>
          <p className="text-sm font-bold text-foreground mb-1">No goals set yet</p>
          <p className="text-xs text-muted-foreground">Create your first goal to view overall progress metrics.</p>
        </CardContent>
      </Card>
    );
  }

  const typeIcons: Record<string, string> = {
    savings: '💰',
    payoff: '💳',
    investment: '📈',
    other: '🎯',
  };

  const remaining = Math.max(0, summary.totalTarget - summary.totalCurrent);
  const progressPercent = summary.overallProgress;

  const radius = 54;
  const circumference = 2 * Math.PI * radius;
  const strokeDashoffset = circumference - (progressPercent / 100) * circumference;

  return (
    <div className="relative bg-sidebar border border-sidebar-border rounded-2xl shadow-sm overflow-hidden text-sidebar-foreground">
      <SidebarCollapseButton
        onClick={() => setCollapsed(true)}
        label="Collapse overview"
      />

      {!collapsed && (
        <div className="p-4 sm:p-5 divide-y divide-sidebar-border/50">
          {/* Section 1: Circular Progress Gauge */}
          <div className="py-4 first:pt-0 last:pb-0 flex flex-col items-center justify-center space-y-3 relative">
            <div className="relative w-36 h-36 flex items-center justify-center">
              <svg className="w-full h-full -rotate-90" viewBox="0 0 120 120">
                <circle
                  cx="60"
                  cy="60"
                  r={radius}
                  className="stroke-muted/40"
                  strokeWidth="10"
                  fill="transparent"
                />
                <circle
                  cx="60"
                  cy="60"
                  r={radius}
                  className="stroke-primary transition-all duration-1000 ease-out"
                  strokeWidth="10"
                  strokeDasharray={circumference}
                  strokeDashoffset={strokeDashoffset}
                  strokeLinecap="round"
                  fill="transparent"
                />
              </svg>
              <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
                <span className="text-2xl font-extrabold text-foreground font-mono blur-number">
                  {formatPlainPercent(progressPercent)}
                </span>
                <span className="text-micro text-muted-foreground font-semibold uppercase tracking-wider mt-0.5">
                  Funded
                </span>
              </div>
            </div>

            {/* Goal Count Chips */}
            <div className="flex flex-wrap items-center justify-center gap-2 text-xs">
              <span className="px-2.5 py-0.5 rounded-full bg-primary/10 text-primary font-bold border border-primary/20 font-mono text-caption">
                {summary.totalGoals} Total Goals
              </span>
              <div className="flex items-center gap-1.5 text-xs">
                <span className="text-chart-2 font-semibold">{summary.activeGoals} active</span>
                <span className="text-muted-foreground">·</span>
                <span className="text-chart-1 font-semibold">{summary.completedGoals} done</span>
              </div>
            </div>
          </div>

          {/* Section 2: Summary Financial Stat Rows */}
          <div className="py-4 first:pt-0 last:pb-0 space-y-2">
            <div className="flex items-center justify-between py-1">
              <div className="flex items-center gap-2">
                <Coins className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                <span className="text-xs font-medium text-muted-foreground">
                  {summary.activeGoals > 0 ? 'Active Target' : 'Total Target'}
                </span>
              </div>
              <span className="text-sm font-bold text-foreground font-mono blur-number">
                {formatCurrency(summary.totalTarget)}
              </span>
            </div>

            <div className="flex items-center justify-between py-1">
              <div className="flex items-center gap-2">
                <Coins className="w-3.5 h-3.5 text-chart-1 shrink-0" />
                <span className="text-xs font-medium text-muted-foreground">
                  {summary.activeGoals > 0 ? 'Active Funded' : 'Total Saved'}
                </span>
              </div>
              <span className="text-sm font-bold text-chart-1 font-mono blur-number">
                {formatCurrency(summary.totalCurrent)}
              </span>
            </div>

            <div className="flex items-center justify-between py-1">
              <div className="flex items-center gap-2">
                <TrendingUp className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                <span className="text-xs font-medium text-muted-foreground">Remaining</span>
              </div>
              <span className="text-sm font-bold text-foreground font-mono blur-number">
                {formatCurrency(remaining)}
              </span>
            </div>
          </div>

          {/* Section 3: Projection Pacing Indicator */}
          {summary.activeGoals > 0 && (
            <div className="py-4 first:pt-0 last:pb-0">
              <ProjectionPacingCard />
            </div>
          )}

          {/* Section 4: Breakdown by Goal Type */}
          {Object.keys(summary.byType).length > 0 && (
            <div className="py-4 first:pt-0 last:pb-0 space-y-2.5">
              <span className="text-xs font-bold text-foreground flex items-center gap-1.5">
                <PieChart className="w-3.5 h-3.5 text-primary shrink-0" />
                Breakdown by Type
              </span>
              <div className="space-y-2.5">
                {Object.entries(summary.byType).map(([type, td]) => (
                  <div key={type} className="space-y-1.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-semibold text-foreground capitalize flex items-center gap-1">
                        <span>{typeIcons[type] || '🎯'}</span>
                        {type}
                      </span>
                      <span className="text-caption text-muted-foreground font-mono">
                        {td.count} {td.count === 1 ? 'goal' : 'goals'}
                      </span>
                    </div>
                    <div className="w-full bg-muted/40 rounded-full h-1.5 overflow-hidden">
                      <div
                        className="h-full bg-primary rounded-full transition-all duration-500"
                        style={{ width: `${td.progress}%` }}
                      />
                    </div>
                    <div className="flex justify-between text-micro text-muted-foreground font-mono">
                      <span className="blur-number">{formatCurrency(td.current)}</span>
                      <span className="blur-number">{formatCurrency(td.target)}</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ProjectionPacingCard() {
  const { savedInflows } = useGoalInflow();
  const { data: goals } = useGoalsQuery();
  const projectionMonths = useMemo(() => calcDynamicProjectionMonths(goals), [goals]);
  const { data: projections } = useGoalProjectionsQuery({
    accountInflows: savedInflows,
    projectionMonths,
    enabled: savedInflows !== undefined,
  });

  if (!projections) return null;

  const allGoals: GoalProjection[] = [
    ...projections.accounts.flatMap((a) => a.goals),
    ...(projections.unlinkedGoals ?? []),
  ].filter((g) => g.targetAmount > 0 || g.type === 'payoff');

  if (allGoals.length === 0) return null;

  const allGoalsFund = allGoals.every((g) => g.willFund);
  const allFundedNow = allGoalsFund && allGoals.every((g) => g.isFunded);
  const allFundedBy = allGoalsFund
    ? allGoals.reduce<string | null>((latest, g) => {
        if (!g.projectedFundDate) return latest;
        if (!latest || g.projectedFundDate > latest) return g.projectedFundDate;
        return latest;
      }, null)
    : null;

  if (allGoalsFund) {
    return (
      <div className="flex items-start gap-2.5 p-3 rounded-lg bg-chart-1/10 border border-chart-1/20 text-xs">
        <Clock className="w-4 h-4 text-chart-1 shrink-0 mt-0.5" />
        <div className="space-y-0.5">
          <span className="font-bold text-chart-1 block">On Track for Completion</span>
          <span className="text-muted-foreground text-caption leading-tight block">
            {allFundedNow
              ? 'All active goals are currently funded.'
              : (
                <>
                  At your current savings rate, all active goals will be fully funded by{' '}
                  <span className="font-bold text-foreground font-mono">
                    {formatMonthYearUTC(allFundedBy, 'short')}
                  </span>.
                </>
              )}
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className="flex items-start gap-2.5 p-3 rounded-lg bg-amber-500/10 border border-amber-500/20 text-xs">
      <AlertCircle className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
      <div className="space-y-0.5">
        <span className="font-bold text-amber-500 block">Pacing Shortfall Alert</span>
        <span className="text-muted-foreground text-caption leading-tight block">
          Some goals may not complete within 10 years at current contribution rates.
        </span>
      </div>
    </div>
  );
}
