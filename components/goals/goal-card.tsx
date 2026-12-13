'use client';

import { useState } from 'react';
import { GoalProgressRing } from './goal-progress-ring';
import { GoalTypeIcon } from './goal-type-icon';
import {
  formatCurrency,
  formatDate,
  formatMonthYearUTC,
  getDaysRemaining,
  calcMonthlySavings,
  calcGoalProgress,
  calcRemaining,
  getEffectiveSpendOnCompletion,
} from '@/lib/utils/goals';
import { cn } from '@/lib/utils';
import { CheckCircle2, Target, AlertCircle, GripVertical, ArrowUp, ArrowDown, Check, Plus } from 'lucide-react';
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip';
import { ListRow } from '@/components/ui/list-row';
import { IconButton } from '@/components/ui/icon-button';
import { Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { ConfirmDeleteDialog } from '@/components/ui/confirm-delete-dialog';
import { Input } from '@/components/ui/input';
import { useGoalHistoryQuery } from '@/lib/queries/goals';
import type { Goal, GoalProjection } from '@/lib/types/goal';
export type { Goal };

interface GoalCardProps {
  goal: Goal;
  onEdit: (goal: Goal) => void;
  onDelete: (id: string) => Promise<void> | void;
  onMarkComplete?: (goal: Goal) => Promise<void> | void;
  onAddContribution?: (goal: Goal, delta: number) => Promise<void> | void;
  percentage?: number;
  reserve?: number;
  projection?: Pick<GoalProjection, 'projectedFundDate' | 'monthsToFund' | 'isFunded' | 'willFund'> | null;
  showReorderControls?: boolean;
  isFirst?: boolean;
  isLast?: boolean;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  onDragHandleActive?: (active: boolean) => void;
  priorityIndex?: number;
}

function getStatusBadge(status: string) {
  switch (status) {
    case 'completed':
      return (
        <span
          className="goal-pill px-1.5 py-0.5 rounded text-micro font-bold uppercase tracking-wider shrink-0"
          style={{ '--goal-color': 'var(--status-positive)' } as React.CSSProperties}
        >
          Done
        </span>
      );
    case 'paused':
      return (
        <span className="px-1.5 py-0.5 rounded text-micro font-bold bg-muted text-muted-foreground border border-border/50 uppercase tracking-wider shrink-0">
          Paused
        </span>
      );
    case 'pending':
      return (
        <span
          className="goal-pill px-1.5 py-0.5 rounded text-micro font-bold uppercase tracking-wider shrink-0"
          style={{ '--goal-color': 'var(--chart-2)' } as React.CSSProperties}
        >
          Pending
        </span>
      );
    default:
      return (
        <span
          className="goal-pill px-1.5 py-0.5 rounded text-micro font-bold uppercase tracking-wider shrink-0"
          style={{ '--goal-color': 'var(--chart-3)' } as React.CSSProperties}
        >
          Active
        </span>
      );
  }
}

export function GoalCard({
  goal,
  onEdit,
  onDelete,
  onMarkComplete,
  onAddContribution,
  percentage,
  projection,
  showReorderControls = false,
  isFirst = false,
  isLast = false,
  onMoveUp,
  onMoveDown,
  onDragHandleActive,
  priorityIndex,
}: GoalCardProps) {
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [contribOpen, setContribOpen] = useState(false);
  const [contribAmount, setContribAmount] = useState('');
  const [busyAction, setBusyAction] = useState(false);

  const { data: historyData } = useGoalHistoryQuery(summaryOpen ? goal.id : null, 30);
  const historyPoints = useMemoHistory(historyData?.history);

  const target = Math.max(0, parseFloat(goal.targetAmount) || 0);
  const current = Math.max(0, parseFloat(goal.allocatedAmount?.toString() ?? goal.currentAmount) || 0);
  const initial = Math.max(0, parseFloat(goal.initialAmount?.toString() ?? '0') || 0);
  const isPayoff = goal.type === 'payoff';
  const progress = calcGoalProgress(target, current, goal.type, initial);

  const barColor = progress >= 75
    ? 'bg-chart-1'
    : progress >= 50
      ? 'bg-chart-3'
      : progress >= 25
        ? 'bg-status-warning'
        : 'bg-destructive';
  const barBg = progress >= 75
    ? 'bg-chart-1/20'
    : progress >= 50
      ? 'bg-chart-3/20'
      : progress >= 25
        ? 'bg-status-warning/20'
        : 'bg-destructive/20';

  const remaining = calcRemaining(target, current, goal.type, initial);
  const days = getDaysRemaining(goal.targetDate ?? null);
  const isOverdue = days !== null && days < 0 && goal.status === 'active';
  const isCompleted = progress >= 100 || goal.status === 'completed';
  const expectedReturn = !isPayoff ? (Math.max(0, parseFloat(goal.expectedAnnualReturn ?? '0') || 0)) : undefined;
  const monthlySavings = calcMonthlySavings(remaining, days, expectedReturn, current, target);

  const payoffTotalToPay = isPayoff ? (initial > target ? initial - target : initial) : 0;
  const payoffPaid = isPayoff ? Math.max(0, Math.min(payoffTotalToPay, initial - current)) : 0;

  const displayCurrent = isPayoff ? payoffPaid : current;
  const displayTarget = isPayoff ? payoffTotalToPay : target;

  const categoryName =
    goal.category && typeof goal.category === 'object' && 'name' in goal.category
      ? goal.category.name
      : typeof goal.category === 'string'
        ? goal.category
        : null;
  const categoryColor =
    goal.category && typeof goal.category === 'object' && 'color' in goal.category
      ? goal.category.color
      : '#6366f1';

  const spendMode = getEffectiveSpendOnCompletion({
    type: goal.type,
    spendOnCompletion: goal.spendOnCompletion,
  });

  const handleContributionSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const delta = parseFloat(contribAmount);
    if (!onAddContribution || isNaN(delta) || delta <= 0) return;
    setBusyAction(true);
    try {
      await onAddContribution(goal, delta);
      setContribAmount('');
      setContribOpen(false);
    } finally {
      setBusyAction(false);
    }
  };

  const handleCompleteClick = async (e?: React.MouseEvent) => {
    e?.stopPropagation();
    if (!onMarkComplete || busyAction) return;
    setBusyAction(true);
    try {
      await onMarkComplete(goal);
    } finally {
      setBusyAction(false);
    }
  };

  return (
    <div
      className={cn(
        '@container relative bg-muted hover:bg-muted/85 rounded-xl border border-border transition-all duration-200 p-4 sm:p-5',
        isCompleted && 'opacity-85'
      )}
    >
      <ConfirmDeleteDialog
        open={showDeleteConfirm}
        onOpenChange={setShowDeleteConfirm}
        title="Delete Goal"
        description={`Are you sure you want to delete "${goal.name}"? This action cannot be undone.`}
        onConfirm={() => onDelete(goal.id)}
      />

      <div className={cn('flex items-stretch', showReorderControls ? 'gap-2 sm:gap-3' : 'gap-3')}>
        {/* Reorder controls on the left */}
        {showReorderControls && (
          <div className="flex flex-col items-center justify-center gap-1 shrink-0 text-muted-foreground border-r border-border/40 pr-2 my-0.5">
            <div
              onMouseDown={() => onDragHandleActive?.(true)}
              onMouseUp={() => onDragHandleActive?.(false)}
              onMouseLeave={() => onDragHandleActive?.(false)}
              className="cursor-grab active:cursor-grabbing -m-[15px] p-[15px] rounded hover:text-foreground hover:bg-background transition-colors"
              title="Drag to reorder"
            >
              <GripVertical className="w-4 h-4" />
            </div>
            <div className="flex flex-col gap-0.5">
              <Tooltip>
                <TooltipTrigger asChild>
                  <IconButton
                    size="sm"
                    label="Move goal up"
                    className="-m-0.5 p-0.5 hover:bg-background hover:text-foreground disabled:opacity-30"
                    disabled={isFirst}
                    onClick={(e) => {
                      e.stopPropagation();
                      onMoveUp?.();
                    }}
                  >
                    <ArrowUp className="w-3.5 h-3.5" />
                  </IconButton>
                </TooltipTrigger>
                <TooltipContent side="right">Move up</TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  <IconButton
                    size="sm"
                    label="Move goal down"
                    className="-m-0.5 p-0.5 hover:bg-background hover:text-foreground disabled:opacity-30"
                    disabled={isLast}
                    onClick={(e) => {
                      e.stopPropagation();
                      onMoveDown?.();
                    }}
                  >
                    <ArrowDown className="w-3.5 h-3.5" />
                  </IconButton>
                </TooltipTrigger>
                <TooltipContent side="right">Move down</TooltipContent>
              </Tooltip>
            </div>
          </div>
        )}

        {/* Main Card Content Container */}
        <ListRow
          element="div"
          ariaLabel={`${goal.name} — ${formatCurrency(displayCurrent)} of ${formatCurrency(displayTarget)}`}
          data-list-row="goal"
          showChevron={false}
          className="flex-1 min-w-0 bg-transparent hover:bg-transparent active:bg-foreground/[0.06] focus-visible:bg-transparent"
          bodyClassName="space-y-3.5"
          onActivate={() => {
            if (!showDeleteConfirm) setSummaryOpen(true);
          }}
        >
          {/* Header Row: Title, Badges, and Quick Action Buttons */}
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex items-center gap-2 flex-wrap">
                {goal.status !== 'completed' && priorityIndex !== undefined && (
                  <span
                    className="text-micro font-bold text-muted-foreground bg-muted-foreground/10 px-1.5 py-0.5 rounded border border-border/30 shrink-0"
                    title="Funding priority order"
                  >
                    #{priorityIndex}
                  </span>
                )}
                <h4 className="text-base font-semibold text-foreground truncate leading-snug">{goal.name}</h4>
                {getStatusBadge(goal.status)}
                {goal.isUnderfunded && goal.status === 'active' && (
                  <span
                    className="px-1.5 py-0.5 rounded text-micro font-bold bg-amber-500/10 text-amber-500 border border-amber-500/20 uppercase tracking-wider shrink-0"
                    title="Underfunded: allocated less than desired due to priority ordering or account balance limits"
                  >
                    Underfunded
                  </span>
                )}
              </div>

              {goal.description && (
                <p className="text-xs text-muted-foreground line-clamp-1">{goal.description}</p>
              )}

              {/* Category & Tags pills */}
              <div className="flex items-center gap-2 flex-wrap text-xs text-muted-foreground pt-0.5">
                <GoalTypeIcon type={goal.type} />

                {categoryName && (
                  <span className="flex items-center gap-1 bg-muted/80 px-1.5 py-0.5 rounded border border-border/40 text-caption">
                    <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ backgroundColor: categoryColor }} />
                    {categoryName}
                  </span>
                )}

                {goal.tags && goal.tags.length > 0 && (
                  <div className="flex items-center gap-1 flex-wrap">
                    {goal.tags.map((tag) => (
                      <span
                        key={tag.id}
                        className="px-1.5 py-0.5 rounded-full text-micro font-medium border"
                        style={{
                          backgroundColor: `${tag.color}15`,
                          color: tag.color,
                          borderColor: `${tag.color}30`,
                        }}
                      >
                        #{tag.name}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Quick Action Buttons */}
            <div className="flex items-center gap-1 shrink-0 -mr-1 -mt-1">
              {!goal.linkedAccountId && goal.status === 'active' && onAddContribution && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setContribOpen((o) => !o);
                      }}
                      className="px-2 py-1.5 rounded-lg text-micro font-semibold text-primary hover:bg-primary/10 transition-colors border border-primary/20 inline-flex items-center gap-1"
                    >
                      <Plus className="w-3 h-3" />
                      <span className="hidden sm:inline">{isPayoff ? 'Payment' : 'Add'}</span>
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top">
                    {isPayoff ? 'Log debt payment' : 'Add contribution'}
                  </TooltipContent>
                </Tooltip>
              )}

              {goal.status === 'active' && onMarkComplete && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      disabled={busyAction}
                      onClick={handleCompleteClick}
                      className="-m-2.5 p-2.5 rounded-lg text-muted-foreground hover:text-status-positive hover:bg-status-positive/10 transition-colors border border-transparent hover:border-status-positive/20"
                      aria-label="Mark goal completed"
                    >
                      <Check className="w-4 h-4" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top">Mark completed</TooltipContent>
                </Tooltip>
              )}

              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onEdit(goal);
                    }}
                    className="-m-2.5 p-2.5 rounded-lg text-muted-foreground hover:text-foreground hover:bg-background transition-colors border border-transparent hover:border-border/60"
                    aria-label="Edit goal"
                  >
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z"
                      />
                    </svg>
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top">Edit goal</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setShowDeleteConfirm(true);
                    }}
                    className="-m-2.5 p-2.5 rounded-lg text-muted-foreground hover:text-destructive hover:bg-destructive/10 transition-colors border border-transparent hover:border-destructive/20"
                    aria-label="Delete goal"
                  >
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        strokeWidth={2}
                        d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"
                      />
                    </svg>
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top">Delete goal</TooltipContent>
              </Tooltip>
            </div>
          </div>

          {/* Inline quick contribution bar for unlinked goals */}
          {contribOpen && !goal.linkedAccountId && (
            <form
              onSubmit={handleContributionSubmit}
              onClick={(e) => e.stopPropagation()}
              className="flex items-center gap-2 p-2 rounded-lg bg-background border border-border"
            >
              <Input
                type="number"
                step="0.01"
                min="0.01"
                value={contribAmount}
                onChange={(e) => setContribAmount(e.target.value)}
                placeholder={isPayoff ? 'Payment amount ($)' : 'Contribution amount ($)'}
                className="h-8 text-xs flex-1"
                autoFocus
              />
              <button
                type="submit"
                disabled={busyAction}
                className="px-3 h-8 rounded-md bg-primary text-primary-foreground text-xs font-semibold hover:opacity-90 disabled:opacity-50"
              >
                {busyAction ? 'Saving...' : 'Apply'}
              </button>
              <button
                type="button"
                onClick={() => setContribOpen(false)}
                className="px-2 h-8 rounded-md text-xs text-muted-foreground hover:text-foreground"
              >
                Cancel
              </button>
            </form>
          )}

          {/* Progress & Metrics Section (Container-Responsive) */}
          <div className="flex flex-col @md:flex-row @md:items-center justify-between gap-4 pt-1">
            <div className="flex items-center gap-3.5 flex-1 min-w-0">
              <div className="shrink-0 hidden @sm:block">
                <GoalProgressRing progress={isCompleted ? 100 : progress} size={50} strokeWidth={4} />
              </div>

              <div className="flex-1 min-w-0 space-y-1.5">
                <div className="flex items-baseline justify-between gap-2 text-xs flex-wrap">
                  <div className="flex items-baseline gap-1.5 truncate">
                    {isPayoff ? (
                      <>
                        <span className="font-bold text-foreground blur-number text-sm sm:text-base">
                          {formatCurrency(payoffPaid)} paid
                        </span>
                        <span className="text-muted-foreground blur-number text-xs">
                          ({formatCurrency(remaining)} left)
                        </span>
                      </>
                    ) : (
                      <>
                        <span className="font-bold text-foreground blur-number text-sm sm:text-base">
                          {formatCurrency(current)}
                        </span>
                        <span className="text-muted-foreground blur-number text-xs">
                          / {formatCurrency(target)}
                        </span>
                      </>
                    )}
                  </div>
                  <span
                    className={cn(
                      'text-micro font-bold px-1.5 py-0.5 rounded border font-mono shrink-0',
                      isCompleted
                        ? 'bg-status-positive/10 text-status-positive border-status-positive/20'
                        : 'bg-muted-foreground/10 text-muted-foreground border-border/30'
                    )}
                  >
                    {(isCompleted ? 100 : progress).toFixed(0)}% funded
                  </span>
                </div>

                <div className={`w-full ${isCompleted ? 'bg-status-positive/20' : barBg} rounded-full h-2 overflow-hidden`}>
                  <div
                    className={`h-full rounded-full transition-all duration-700 ease-out ${isCompleted ? 'bg-status-positive' : barColor}`}
                    style={{ width: `${isCompleted ? 100 : progress}%` }}
                  />
                </div>
              </div>
            </div>

            {/* Timeline & Savings Status block */}
            <div className="flex flex-wrap @md:flex-col items-center @md:items-end justify-between @md:justify-center gap-1.5 text-xs shrink-0 @md:text-right border-t @md:border-t-0 border-border/30 pt-2.5 @md:pt-0">
              {isCompleted ? (
                <span className="text-status-positive font-semibold uppercase tracking-wider text-micro flex items-center gap-1">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  {isPayoff ? 'Paid Off' : 'Fully Funded'}
                </span>
              ) : (
                <>
                  <div className="flex items-center gap-2 flex-wrap">
                    {days !== null && (
                      <span className={cn('font-medium text-xs', isOverdue ? 'text-destructive font-semibold' : 'text-foreground')}>
                        {isOverdue ? 'Overdue' : `${days} days left`}
                      </span>
                    )}
                    {days !== null && monthlySavings !== null && (
                      <span className="text-muted-foreground/40 hidden @sm:inline">•</span>
                    )}
                    {monthlySavings !== null && (
                      <span className="text-muted-foreground blur-number text-xs">
                        {isPayoff ? 'Pay' : 'Save'} {formatCurrency(monthlySavings)}/mo
                      </span>
                    )}
                  </div>

                  {projection && (
                    <div className="flex items-center gap-1 text-caption">
                      {projection.isFunded ? (
                        <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-status-positive/10 text-status-positive font-semibold border border-status-positive/20">
                          <CheckCircle2 className="w-3 h-3" />
                          <span>
                            Funded ({projection.projectedFundDate ? formatMonthYearUTC(projection.projectedFundDate) : 'Done'})
                          </span>
                        </div>
                      ) : projection.willFund && projection.projectedFundDate ? (
                        <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-primary/10 text-primary font-medium border border-primary/20">
                          <Target className="w-3 h-3 text-primary shrink-0" />
                          <span className="font-semibold">
                            Projected: {formatMonthYearUTC(projection.projectedFundDate)}
                          </span>
                          {projection.monthsToFund !== null && (
                            <span className="text-muted-foreground font-normal">
                              ({projection.monthsToFund === 0 ? 'Now' : `${projection.monthsToFund}mo`})
                            </span>
                          )}
                        </div>
                      ) : (
                        <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-500 font-medium border border-amber-500/20">
                          <AlertCircle className="w-3 h-3" />
                          <span>10+ yrs at current rate</span>
                        </div>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          </div>

          {/* Linked Account Footer info */}
          {goal.linkedAccountId && (
            <div className="text-caption text-muted-foreground bg-muted/60 border border-border/40 rounded-lg px-2.5 py-1.5 flex items-center justify-between flex-wrap gap-2">
              <div className="truncate">
                Linked: <span className="text-foreground font-medium">{goal.accountName ?? 'Account'}</span>
              </div>
              <div className="flex items-center gap-2 shrink-0 text-micro">
                {!isPayoff && (
                  <>
                    <span>{percentage}% allocated</span>
                    <span>•</span>
                    <span className="blur-number">{formatCurrency(parseFloat(goal.reserve || '0') || 0)} reserve</span>
                    <span>•</span>
                    <span>{spendMode ? 'Spends on completion' : 'Stays earmarked'}</span>
                  </>
                )}
                {isPayoff && <span>Tracks remaining balance</span>}
              </div>
            </div>
          )}
        </ListRow>
      </div>

      {/* Read-only goal summary sheet */}
      <Sheet open={summaryOpen} onOpenChange={setSummaryOpen}>
        <SheetContent className="sm:max-w-md overflow-y-auto">
          <SheetHeader>
            <SheetTitle>{goal.name}</SheetTitle>
          </SheetHeader>
          <dl className="mt-3 divide-y divide-border/40">
            {[
              [isPayoff ? 'Paid off' : 'Current', formatCurrency(displayCurrent)],
              [isPayoff ? 'Remaining balance' : 'Target', formatCurrency(isPayoff ? current : target)],
              ['Progress', `${(isCompleted ? 100 : progress).toFixed(0)}%`],
              ['Remaining to goal', formatCurrency(remaining)],
              ['Monthly needed', monthlySavings !== null ? `${formatCurrency(monthlySavings)}/mo` : '—'],
              ['Target date', goal.targetDate ? formatDate(goal.targetDate) : 'Not set'],
              ['Linked account', goal.accountName || 'None (Manual)'],
              ...(goal.linkedAccountId && !isPayoff
                ? [['Completion behavior', spendMode ? 'Spend funds on completion' : 'Keep earmarked in account']]
                : []),
              ...(parseFloat(goal.expectedAnnualReturn ?? '0') > 0
                ? [['Expected return', `${goal.expectedAnnualReturn}% / yr`]]
                : []),
              ['Status', goal.status],
            ].map(([label, value]) => (
              <div key={label} className="flex items-center justify-between gap-4 py-2 text-sm">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="font-medium text-foreground">{value}</dd>
              </div>
            ))}
          </dl>

          {/* Allocation History Sparkline */}
          {historyPoints.length >= 2 && (
            <div className="mt-5 pt-4 border-t border-border/50 space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-foreground">Allocation History</span>
                <span className="text-micro text-muted-foreground">{historyPoints.length} snapshots</span>
              </div>
              <GoalHistorySparkline points={historyPoints} />
              <div className="flex items-center justify-between text-micro text-muted-foreground">
                <span>{formatDate(historyPoints[0].date)}</span>
                <span>{formatDate(historyPoints[historyPoints.length - 1].date)}</span>
              </div>
            </div>
          )}

          {goal.status === 'active' && onMarkComplete && (
            <div className="mt-5 pt-4 border-t border-border/50">
              <button
                type="button"
                disabled={busyAction}
                onClick={() => handleCompleteClick()}
                className="w-full py-2 px-4 rounded-lg bg-status-positive/15 text-status-positive border border-status-positive/30 text-sm font-semibold hover:bg-status-positive/20 transition-colors"
              >
                {busyAction ? 'Updating...' : 'Mark as Completed'}
              </button>
            </div>
          )}
        </SheetContent>
      </Sheet>
    </div>
  );
}

function useMemoHistory(
  raw: Array<{ snapshotDate: string; allocatedAmount: string }> | undefined
): Array<{ date: string; value: number }> {
  if (!raw || raw.length === 0) return [];
  return [...raw]
    .sort((a, b) => String(a.snapshotDate).localeCompare(String(b.snapshotDate)))
    .map((item) => ({
      date: String(item.snapshotDate).split('T')[0],
      value: parseFloat(item.allocatedAmount) || 0,
    }));
}

function GoalHistorySparkline({ points }: { points: Array<{ date: string; value: number }> }) {
  const maxVal = Math.max(1, ...points.map((p) => p.value));
  const minVal = Math.min(0, ...points.map((p) => p.value));
  const range = Math.max(1, maxVal - minVal);
  const width = 300;
  const height = 54;

  const coords = points.map((p, i) => {
    const x = Math.round((points.length === 1 ? width / 2 : (i / (points.length - 1)) * (width - 8) + 4) * 10) / 10;
    const y = Math.round((height - 6 - ((p.value - minVal) / range) * (height - 12)) * 10) / 10;
    return `${x},${y}`;
  });

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="w-full h-14 bg-muted/30 rounded-lg border border-border/40">
      <polyline
        fill="none"
        stroke="var(--color-chart-1)"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        points={coords.join(' ')}
      />
    </svg>
  );
}
