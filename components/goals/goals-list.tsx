'use client';

import { useState, useEffect, useMemo, useRef } from 'react';
import { usePersistentState } from '@/lib/hooks/use-persistent-state';
import { useQueryClient } from '@tanstack/react-query';
import { invalidateAfterGoalChange } from '@/lib/query-invalidation';
import { GoalCard } from './goal-card';
import { GoalFormDialog } from './goal-form-drawer';
import { calcDynamicProjectionMonths, formatCurrency } from '@/lib/utils/goals';
import { useGoalInflow } from './goal-inflow-context';
import { useGoalsQuery, useGoalProjectionsQuery } from '@/lib/queries/goals';
import { api } from '@/lib/utils/api-client';
import { cn } from '@/lib/utils';
import { toast } from 'sonner';
import { SegPill } from '@/components/ui/seg-pill';
import { ActionButton } from '@/components/ui/action-button';
import { Plus } from 'lucide-react';
import type { Goal, GoalProjection } from '@/lib/types/goal';
export type { Goal };

type FilterStatus = 'all' | 'active' | 'completed' | 'paused' | 'pending';

interface GoalGroup {
  key: string;
  accountId: string | null;
  accountName: string;
  accountBalance: number | null;
  totalAllocated: number;
  maxReserve: number;
  goals: Goal[];
}

export function GoalsList({ targetGoalId }: { targetGoalId?: string | null } = {}) {
  const queryClient = useQueryClient();
  const [filter, setFilter] = usePersistentState<FilterStatus>(
    'finance:goals:filterStatus',
    'all'
  );
  const [flashGoalId, setFlashGoalId] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [editingGoal, setEditingGoal] = useState<Goal | undefined>(undefined);
  const { savedInflows } = useGoalInflow();

  // Drag state scoped strictly to a single group key so dragging never crosses accounts
  const [dragState, setDragState] = useState<{ groupKey: string; index: number } | null>(null);
  const [canDrag, setCanDrag] = useState(false);
  const [optimisticGoals, setOptimisticGoals] = useState<Goal[] | null>(null);
  const dragStateRef = useRef<{ groupKey: string; index: number } | null>(null);
  dragStateRef.current = dragState;

  const { data: fetchedGoals, isLoading: goalsLoading, error: goalsError, refetch } = useGoalsQuery();
  const projectionMonths = useMemo(() => calcDynamicProjectionMonths(fetchedGoals), [fetchedGoals]);
  const { data: projData } = useGoalProjectionsQuery({
    accountInflows: savedInflows,
    projectionMonths,
    enabled: savedInflows !== undefined,
  });

  // Clear optimistic order when fresh server goals arrive
  useEffect(() => {
    setOptimisticGoals(null);
  }, [fetchedGoals]);

  const goals = optimisticGoals ?? fetchedGoals ?? [];

  const projections = useMemo(() => {
    const map = new Map<string, GoalProjection>();
    if (!projData) return map;
    for (const account of projData.accounts) {
      for (const gp of account.goals) {
        map.set(gp.goalId, gp);
      }
    }
    for (const gp of projData.unlinkedGoals ?? []) {
      map.set(gp.goalId, gp);
    }
    return map;
  }, [projData]);

  // Notification deep-linking: when a goal notification lands us here with
  // ?goalId=<id>, make sure it's visible (force "all" filter) and flash it.
  useEffect(() => {
    if (!targetGoalId) return undefined;
    setFilter('all');
    let tries = 0;
    const timer = setInterval(() => {
      tries += 1;
      const el = document.querySelector<HTMLElement>(`[data-goal-id="${targetGoalId}"]`);
      if (el) {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
        setFlashGoalId(targetGoalId);
        window.setTimeout(() => setFlashGoalId(null), 2600);
        clearInterval(timer);
      } else if (tries > 20) {
        clearInterval(timer);
      }
    }, 150);
    return () => clearInterval(timer);
  }, [targetGoalId, goals, setFilter]);

  const handleDelete = async (goalId: string) => {
    try {
      await api.delete(`/api/goals?id=${encodeURIComponent(goalId)}`);
      invalidateAfterGoalChange(queryClient);
      toast.success('Goal deleted');
    } catch {
      toast.error('Failed to delete goal');
    }
  };

  const handleMarkComplete = async (goal: Goal) => {
    try {
      await api.patch('/api/goals', { id: goal.id, status: 'completed' });
      invalidateAfterGoalChange(queryClient);
      toast.success(`"${goal.name}" marked completed`);
    } catch {
      toast.error('Failed to update goal status');
    }
  };

  const handleAddContribution = async (goal: Goal, delta: number) => {
    const current = Math.max(0, parseFloat(goal.currentAmount) || 0);
    const nextAmount =
      goal.type === 'payoff'
        ? Math.max(0, Math.round((current - delta) * 100) / 100)
        : Math.round((current + delta) * 100) / 100;
    try {
      await api.patch('/api/goals', { id: goal.id, currentAmount: nextAmount });
      invalidateAfterGoalChange(queryClient);
      toast.success(goal.type === 'payoff' ? 'Payment recorded' : 'Contribution added');
    } catch {
      toast.error('Failed to update goal amount');
    }
  };

  const handleEdit = (goal: Goal) => {
    setEditingGoal(goal);
    setShowForm(true);
  };

  const handleCloseForm = () => {
    setShowForm(false);
    setEditingGoal(undefined);
  };

  const handleSuccess = () => {
    setShowForm(false);
    setEditingGoal(undefined);
    invalidateAfterGoalChange(queryClient);
  };

  const filteredGoals = useMemo(
    () => (filter === 'all' ? goals : goals.filter((g) => g.status === filter)),
    [goals, filter]
  );

  const sorter = (a: Goal, b: Goal) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id.localeCompare(b.id);
  const sortedGoals = useMemo(() => [...filteredGoals].sort(sorter), [filteredGoals]);
  const nonCompletedGoals = useMemo(
    () => sortedGoals.filter((g) => g.status !== 'completed'),
    [sortedGoals]
  );
  const completedGoals = useMemo(
    () => sortedGoals.filter((g) => g.status === 'completed'),
    [sortedGoals]
  );

  // Precompute true account-level active allocations from ALL goals (not status-filtered)
  const { activeAllocByAccount, activeMaxReserveByAccount } = useMemo(() => {
    const allocMap = new Map<string, number>();
    const reserveMap = new Map<string, number>();
    for (const g of goals) {
      if (g.status === 'active' && g.type !== 'payoff' && g.linkedAccountId) {
        allocMap.set(g.linkedAccountId, (allocMap.get(g.linkedAccountId) ?? 0) + (parseFloat(String(g.allocatedAmount ?? 0)) || 0));
        reserveMap.set(g.linkedAccountId, Math.max(reserveMap.get(g.linkedAccountId) ?? 0, parseFloat(g.reserve || '0') || 0));
      }
    }
    return { activeAllocByAccount: allocMap, activeMaxReserveByAccount: reserveMap };
  }, [goals]);

  // Group non-completed goals by linkedAccountId so priority order maps clearly to each account waterfall
  const goalGroups = useMemo<GoalGroup[]>(() => {
    const byKey = new Map<string, GoalGroup>();
    for (const goal of nonCompletedGoals) {
      const key = goal.linkedAccountId ? `acct:${goal.linkedAccountId}` : 'unlinked';
      let group = byKey.get(key);
      if (!group) {
        group = {
          key,
          accountId: goal.linkedAccountId,
          accountName: goal.linkedAccountId ? (goal.accountName ?? 'Linked Account') : 'Manual / Unlinked Goals',
          accountBalance: goal.accountBalance ?? null,
          totalAllocated: goal.linkedAccountId ? (activeAllocByAccount.get(goal.linkedAccountId) ?? 0) : 0,
          maxReserve: goal.linkedAccountId ? (activeMaxReserveByAccount.get(goal.linkedAccountId) ?? 0) : 0,
          goals: [],
        };
        byKey.set(key, group);
      }
      group.goals.push(goal);
    }
    return Array.from(byKey.values());
  }, [nonCompletedGoals, activeAllocByAccount, activeMaxReserveByAccount]);

  const saveGroupOrder = async (reorderedGroupGoals: Goal[]) => {
    try {
      const updates = reorderedGroupGoals.map((goal, idx) => ({
        id: goal.id,
        sortOrder: idx,
      }));
      await api.post('/api/goals/bulk-reorder', { updates });
      invalidateAfterGoalChange(queryClient);
      toast.success('Goal order updated');
    } catch {
      setOptimisticGoals(null);
      toast.error('Failed to save goal order');
    }
  };

  // Reorder inside a specific group (using ALL goals in that account/unlinked bucket, not filtered indices)
  const applyGroupReorder = (groupKey: string, orderedSubset: Goal[], persist: boolean) => {
    const updatedMap = new Map<string, number>();
    orderedSubset.forEach((g, idx) => updatedMap.set(g.id, idx));

    const nextGoals = goals.map((g) =>
      updatedMap.has(g.id) ? { ...g, sortOrder: updatedMap.get(g.id)! } : g
    );
    setOptimisticGoals(nextGoals);
    if (persist) {
      void saveGroupOrder(orderedSubset);
    }
  };

  const getAllGoalsForGroup = (groupKey: string): Goal[] => {
    const targetAccountId = groupKey.startsWith('acct:') ? groupKey.slice(5) : null;
    return goals
      .filter((g) => g.status !== 'completed' && (g.linkedAccountId ?? null) === targetAccountId)
      .sort(sorter);
  };

  const moveGoalInGroup = (group: GoalGroup, visibleIndex: number, direction: -1 | 1) => {
    const fullGroup = getAllGoalsForGroup(group.key);
    const goalA = group.goals[visibleIndex];
    const goalB = group.goals[visibleIndex + direction];
    if (!goalA || !goalB) return;

    const idxA = fullGroup.findIndex((g) => g.id === goalA.id);
    const idxB = fullGroup.findIndex((g) => g.id === goalB.id);
    if (idxA < 0 || idxB < 0) return;

    const nextGroup = [...fullGroup];
    [nextGroup[idxA], nextGroup[idxB]] = [nextGroup[idxB], nextGroup[idxA]];
    applyGroupReorder(group.key, nextGroup, true);
  };

  const handleDragStart = (groupKey: string, visibleIndex: number) => {
    setDragState({ groupKey, index: visibleIndex });
    dragStateRef.current = { groupKey, index: visibleIndex };
  };

  const handleDragOver = (e: React.DragEvent, group: GoalGroup, newVisibleIndex: number) => {
    e.preventDefault();
    const currentDrag = dragStateRef.current;
    if (!currentDrag || currentDrag.groupKey !== group.key || currentDrag.index === newVisibleIndex) {
      return;
    }

    const fullGroup = getAllGoalsForGroup(group.key);
    const draggedGoal = group.goals[currentDrag.index];
    const targetGoal = group.goals[newVisibleIndex];
    if (!draggedGoal || !targetGoal) return;

    const fromIdx = fullGroup.findIndex((g) => g.id === draggedGoal.id);
    const toIdx = fullGroup.findIndex((g) => g.id === targetGoal.id);
    if (fromIdx < 0 || toIdx < 0) return;

    const reordered = [...fullGroup];
    const [moved] = reordered.splice(fromIdx, 1);
    reordered.splice(toIdx, 0, moved);

    applyGroupReorder(group.key, reordered, false);
    const nextDrag = { groupKey: group.key, index: newVisibleIndex };
    dragStateRef.current = nextDrag;
    setDragState(nextDrag);
  };

  const handleDragEnd = () => {
    const currentDrag = dragStateRef.current;
    setDragState(null);
    dragStateRef.current = null;
    if (currentDrag) {
      const fullGroup = getAllGoalsForGroup(currentDrag.groupKey);
      void saveGroupOrder(fullGroup);
    }
  };

  const filters: { key: FilterStatus; label: string; count: number }[] = [
    { key: 'all', label: 'All', count: goals.length },
    { key: 'active', label: 'Active', count: goals.filter((g) => g.status === 'active').length },
    { key: 'completed', label: 'Completed', count: goals.filter((g) => g.status === 'completed').length },
    { key: 'paused', label: 'Paused', count: goals.filter((g) => g.status === 'paused').length },
  ];

  if (goalsLoading && goals.length === 0) {
    return (
      <div className="space-y-4">
        <div className="flex items-center justify-between mb-4 w-full">
          <div className="flex gap-6 border-b border-border w-full sm:w-auto pb-0.5">
            {filters.map((f) => (
              <div key={f.key} className="w-20 h-7 bg-muted/30 animate-pulse border-b-2 border-transparent" />
            ))}
          </div>
          <div className="h-9 w-24 bg-muted rounded-lg animate-pulse" />
        </div>
        {[1, 2, 3].map((i) => (
          <div key={i} className="bg-muted border border-border rounded-xl p-5 shadow-sm animate-pulse">
            <div className="flex items-center gap-5 mb-4">
              <div className="w-16 h-16 bg-muted/60 rounded-full" />
              <div className="flex-1 space-y-2">
                <div className="h-4 bg-muted/60 rounded w-40" />
                <div className="h-3 bg-muted/60 rounded w-24" />
              </div>
            </div>
            <div className="h-2.5 bg-muted/60 rounded w-full" />
          </div>
        ))}
      </div>
    );
  }

  if (goalsError) {
    return (
      <div className="bg-card border border-border rounded-xl p-8 shadow-sm text-center">
        <div className="text-4xl mb-3">⚠️</div>
        <p className="text-lg font-semibold text-foreground mb-1">Error loading goals</p>
        <p className="text-sm text-muted-foreground">
          {goalsError instanceof Error ? goalsError.message : 'Unknown error'}
        </p>
        <button
          type="button"
          onClick={() => refetch()}
          className="mt-4 px-4 py-2 bg-primary text-primary-foreground rounded-lg text-sm font-medium hover:bg-primary/90 transition-colors"
        >
          Retry
        </button>
      </div>
    );
  }

  if (goals.length === 0) {
    return (
      <>
        <div className="bg-card border border-border rounded-xl p-8 shadow-sm text-center">
          <div className="text-5xl mb-4">🎯</div>
          <p className="text-lg font-semibold text-foreground mb-1">No financial goals yet</p>
          <p className="text-sm text-muted-foreground mb-5 max-w-md mx-auto">
            Set financial goals to track your progress and stay motivated. Whether it&apos;s saving for a house, paying off debt, or building an emergency fund — start today!
          </p>
          <button
            type="button"
            onClick={() => setShowForm(true)}
            className="inline-flex items-center gap-2 px-5 py-2.5 bg-primary text-primary-foreground rounded-lg text-sm font-medium hover:bg-primary/90 transition-colors"
          >
            <Plus className="w-4 h-4" />
            Create Your First Goal
          </button>
        </div>
        <GoalFormDialog
          open={showForm}
          onClose={handleCloseForm}
          onSuccess={handleSuccess}
          editGoal={editingGoal}
        />
      </>
    );
  }

  return (
    <div>
      {/* Filters & Actions */}
      <div className="flex flex-row items-center justify-between flex-wrap gap-3 mb-4 w-full">
        <div className="min-w-0 max-w-full overflow-x-auto no-scrollbar">
          <SegPill<FilterStatus>
            options={filters.map((f) => ({ id: f.key, label: `${f.label} (${f.count})` }))}
            value={filter}
            onChange={setFilter}
            aria-label="Filter goals by status"
          />
        </div>

        <ActionButton
          onClick={() => setShowForm(true)}
          icon={Plus}
          className="ml-auto shrink-0"
        >
          Add Goal
        </ActionButton>
      </div>

      {/* Grouped Active/Paused/Pending Goals */}
      {filter !== 'completed' && goalGroups.length > 0 && (
        <div className="space-y-6">
          {goalGroups.map((group) => {
            const showGroupHeader = goalGroups.length > 1 || group.accountId !== null;
            const showReorder = group.goals.length > 1;
            const unallocated =
              group.accountBalance !== null
                ? Math.max(0, group.accountBalance - group.totalAllocated - group.maxReserve)
                : null;

            return (
              <div key={group.key} className="space-y-3">
                {showGroupHeader && (
                  <div className="flex flex-wrap items-center justify-between gap-2 px-1">
                    <div className="flex items-center gap-2">
                      <h3 className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">
                        {group.accountName}
                      </h3>
                      {group.accountBalance !== null && (
                        <span className="text-micro px-2 py-0.5 rounded-full bg-muted border border-border/50 text-foreground font-medium tabular-nums blur-number">
                          Balance: {formatCurrency(group.accountBalance)}
                        </span>
                      )}
                    </div>
                    {group.accountId && group.accountBalance !== null && (
                      <div className="flex items-center gap-2 text-micro text-muted-foreground tabular-nums blur-number">
                        <span>Allocated: {formatCurrency(group.totalAllocated)}</span>
                        {group.maxReserve > 0 && (
                          <>
                            <span>·</span>
                            <span>Reserve: {formatCurrency(group.maxReserve)}</span>
                          </>
                        )}
                        {unallocated !== null && (
                          <>
                            <span>·</span>
                            <span>Free: {formatCurrency(unallocated)}</span>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                )}

                <div className="flex flex-col gap-4">
                  {group.goals.map((goal, index) => (
                    <div
                      key={goal.id}
                      draggable={canDrag && showReorder}
                      onDragStart={() => handleDragStart(group.key, index)}
                      onDragOver={(e) => handleDragOver(e, group, index)}
                      onDragEnd={handleDragEnd}
                      className={cn(
                        'transition-all duration-200 rounded-xl',
                        flashGoalId === goal.id ? 'ring-2 ring-primary/70' : '',
                        dragState?.groupKey === group.key && dragState.index === index
                          ? 'opacity-40 border border-dashed border-primary/50 bg-primary/5'
                          : 'opacity-100'
                      )}
                      data-goal-id={goal.id}
                    >
                      <GoalCard
                        goal={goal}
                        onEdit={handleEdit}
                        onDelete={handleDelete}
                        onMarkComplete={handleMarkComplete}
                        onAddContribution={handleAddContribution}
                        percentage={parseFloat(goal.percentage)}
                        reserve={parseFloat(goal.reserve)}
                        projection={projections.get(goal.id) || null}
                        showReorderControls={showReorder}
                        isFirst={index === 0}
                        isLast={index === group.goals.length - 1}
                        onMoveUp={() => moveGoalInGroup(group, index, -1)}
                        onMoveDown={() => moveGoalInGroup(group, index, 1)}
                        onDragHandleActive={setCanDrag}
                        priorityIndex={group.accountId ? index + 1 : undefined}
                      />
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Completed Goals Section */}
      {completedGoals.length > 0 && (
        <div className={nonCompletedGoals.length > 0 && filter !== 'completed' ? 'mt-10' : ''}>
          {filter !== 'completed' && (
            <div className="flex items-center gap-3 mb-4">
              <h3 className="text-sm font-semibold text-muted-foreground uppercase tracking-wider">History</h3>
              <div className="h-px flex-1 bg-border/50" />
            </div>
          )}

          {completedGoals.length >= 2 && (
            <div className="flex items-center gap-6 mb-4 px-1">
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">Completed</span>
                <span className="text-sm font-semibold text-foreground">{completedGoals.length}</span>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">Total achieved</span>
                <span className="text-sm font-semibold text-status-positive blur-number">
                  {formatCurrency(
                    completedGoals.reduce((sum, g) => {
                      if (g.type === 'payoff') {
                        const initial = parseFloat(g.initialAmount ?? '0') || 0;
                        const target = parseFloat(g.targetAmount) || 0;
                        return sum + Math.max(0, initial - target);
                      }
                      return sum + (parseFloat(g.targetAmount) || 0);
                    }, 0)
                  )}
                </span>
              </div>
            </div>
          )}

          <div className="flex flex-col gap-4">
            {completedGoals.map((goal) => (
              <div
                key={goal.id}
                data-goal-id={goal.id}
                className={cn('rounded-xl', flashGoalId === goal.id ? 'ring-2 ring-primary/70' : '')}
              >
                <GoalCard
                  goal={goal}
                  onEdit={handleEdit}
                  onDelete={handleDelete}
                  percentage={parseFloat(goal.percentage)}
                  reserve={parseFloat(goal.reserve)}
                  projection={projections.get(goal.id) || null}
                />
              </div>
            ))}
          </div>
        </div>
      )}

      {sortedGoals.length === 0 && (
        <div className="bg-card border border-border rounded-xl p-8 shadow-sm text-center">
          <p className="text-sm text-muted-foreground">No {filter !== 'all' ? filter : ''} goals to display.</p>
        </div>
      )}

      <GoalFormDialog
        open={showForm}
        onClose={handleCloseForm}
        onSuccess={handleSuccess}
        editGoal={editingGoal}
      />
    </div>
  );
}
