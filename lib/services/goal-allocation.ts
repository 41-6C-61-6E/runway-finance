import { getDb } from '@/lib/db';
import { financialGoals, accounts, goalAllocationHistory, userSettings } from '@/lib/db/schema';
import { and, eq, asc, desc, inArray, isNotNull } from 'drizzle-orm';
import { getSessionDEK } from '@/lib/crypto-context';
import { decryptField, decryptRows, encryptRow, encryptField } from '@/lib/crypto';
import { formatToCents } from '@/lib/services/account-history';
import type { GoalAllocationHistoryItem } from '@/lib/types/goal';

export interface GoalAllocation {
  goalId: string;
  goalName: string;
  type: string;
  linkedAccountId: string;
  accountName: string;
  accountBalance: number;
  percentage: number;
  reserve: number;
  targetAmount: number;
  desiredAllocation: number;
  allocatedAmount: number;
  remainingOnAccount: number;
  isUnderfunded: boolean;
  sortOrder: number;
  status: string;
}

export interface AccountAllocation {
  accountId: string;
  accountName: string;
  accountBalance: number;
  totalDesired: number;
  totalAllocated: number;
  remaining: number;
  goals: GoalAllocation[];
  isOverallocated: boolean;
}

export interface AllocationResult {
  accounts: AccountAllocation[];
  totalAllocated: number;
  totalDesired: number;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Compute goal allocations across all linked accounts.
 *
 * Standard goals (`savings`, `investment`, `other`):
 * - Sorted by `sortOrder ASC, id ASC` per account.
 * - Each goal specifies its own `reserve` floor; higher-priority goals are not
 *   starved by a lower-priority goal's larger reserve, and reserves are not
 *   double-subtracted across goals sharing an account.
 * - `desiredAllocation = min((accountBalance - reserve) * (percentage / 100), targetAmount)`
 * - `allocatedAmount = min(desiredAllocation, max(0, remainingAccountBalance - reserve), targetAmount)`
 *
 * Payoff goals (`type === 'payoff'`):
 * - Reflect `abs(accountBalance)` (current remaining debt) without consuming
 *   the savings allocation waterfall pool.
 */
export async function computeGoalAllocations(userId: string, dek?: Uint8Array): Promise<AllocationResult> {
  // Accept an explicit DEK so non-request contexts (cron sync, background jobs)
  // don't have to resolve it via auth(), which throws outside a request scope.
  const resolvedDek = dek ?? (await getSessionDEK());

  const goals = await getDb()
    .select()
    .from(financialGoals)
    .where(and(
      eq(financialGoals.userId, userId),
      isNotNull(financialGoals.linkedAccountId)
    ))
    .orderBy(
      asc(financialGoals.sortOrder),
      asc(financialGoals.id)
    );

  const decryptedGoals = await decryptRows('financial_goals', goals, resolvedDek);
  const activeGoals = decryptedGoals.filter((g) => g.status === 'active');

  const goalsByAccount = new Map<string, typeof activeGoals>();
  for (const goal of activeGoals) {
    if (!goal.linkedAccountId) continue;
    const list = goalsByAccount.get(goal.linkedAccountId) ?? [];
    list.push(goal);
    goalsByAccount.set(goal.linkedAccountId, list);
  }

  const accountIds = Array.from(goalsByAccount.keys());
  if (accountIds.length === 0) {
    return { accounts: [], totalAllocated: 0, totalDesired: 0 };
  }

  // Batch fetch all referenced accounts in one query.
  const rawAccounts = await getDb()
    .select({
      id: accounts.id,
      name: accounts.name,
      balance: accounts.balance,
      type: accounts.type,
    })
    .from(accounts)
    .where(and(
      eq(accounts.userId, userId),
      inArray(accounts.id, accountIds)
    ));

  const accountMap = new Map<string, { id: string; name: string; balance: number; type: string }>();
  for (const acc of rawAccounts) {
    if (!goalsByAccount.has(acc.id)) continue;
    const decryptedBalance = await decryptField(acc.balance, resolvedDek);
    const decryptedAccountName = await decryptField(acc.name, resolvedDek);
    accountMap.set(acc.id, {
      id: acc.id,
      name: decryptedAccountName,
      balance: parseFloat(decryptedBalance) || 0,
      type: acc.type,
    });
  }

  const accountAllocations: AccountAllocation[] = [];
  let totalAllocated = 0;
  let totalDesired = 0;

  for (const [accountId, acctGoals] of goalsByAccount) {
    const accountInfo = accountMap.get(accountId);
    if (!accountInfo) continue;

    const accountBalance = accountInfo.balance;
    const decryptedAccountName = accountInfo.name;
    const sortedGoals = [...acctGoals].sort(
      (a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id.localeCompare(b.id)
    );

    const standardGoals = sortedGoals.filter((g) => g.type !== 'payoff');
    const maxReserve = standardGoals.reduce((max, g) => Math.max(max, Math.max(0, parseFloat(g.reserve) || 0)), 0);

    let remainingAccountBalance = Math.max(0, accountBalance);
    let totalDesiredForAccount = 0;
    let totalAllocatedForAccount = 0;
    const goalAllocations: GoalAllocation[] = [];

    for (const goal of sortedGoals) {
      const percentage = goal.percentage !== undefined && goal.percentage !== null && goal.percentage !== ''
        ? Math.max(0, Math.min(100, parseFloat(goal.percentage) || 0))
        : 100;
      const reserve = Math.max(0, parseFloat(goal.reserve) || 0);
      const goalTarget = Math.max(0, parseFloat(goal.targetAmount) || 0);

      if (goal.type === 'payoff') {
        const debtRemaining = round2(Math.abs(accountBalance));
        const desired = round2(goalTarget);
        goalAllocations.push({
          goalId: goal.id,
          goalName: goal.name,
          type: goal.type,
          linkedAccountId: accountId,
          accountName: decryptedAccountName,
          accountBalance,
          percentage,
          reserve,
          targetAmount: goalTarget,
          desiredAllocation: desired,
          allocatedAmount: debtRemaining,
          remainingOnAccount: 0,
          isUnderfunded: false,
          sortOrder: goal.sortOrder,
          status: goal.status,
        });
        continue;
      }

      const availableAtGoalReserve = Math.max(0, accountBalance - reserve);
      const usableForGoal = Math.max(0, remainingAccountBalance - reserve);
      const rawDesired = availableAtGoalReserve * (percentage / 100);
      const desired = round2(goalTarget > 0 ? Math.min(rawDesired, goalTarget) : 0);
      const allocated = round2(Math.min(desired, usableForGoal, goalTarget));

      remainingAccountBalance = round2(Math.max(0, remainingAccountBalance - allocated));
      const remainingAtGoalReserve = round2(Math.max(0, remainingAccountBalance - reserve));

      totalDesiredForAccount = round2(totalDesiredForAccount + desired);
      totalAllocatedForAccount = round2(totalAllocatedForAccount + allocated);
      totalDesired = round2(totalDesired + desired);
      totalAllocated = round2(totalAllocated + allocated);

      goalAllocations.push({
        goalId: goal.id,
        goalName: goal.name,
        type: goal.type,
        linkedAccountId: accountId,
        accountName: decryptedAccountName,
        accountBalance,
        percentage,
        reserve,
        targetAmount: goalTarget,
        desiredAllocation: desired,
        allocatedAmount: allocated,
        remainingOnAccount: remainingAtGoalReserve,
        isUnderfunded: allocated < desired && allocated < goalTarget,
        sortOrder: goal.sortOrder,
        status: goal.status,
      });
    }

    const availableBalance = Math.max(0, accountBalance - maxReserve);
    const remainingAfterReserves = standardGoals.length > 0
      ? round2(Math.max(0, remainingAccountBalance - maxReserve))
      : 0;

    accountAllocations.push({
      accountId: accountInfo.id,
      accountName: decryptedAccountName,
      accountBalance,
      totalDesired: totalDesiredForAccount,
      totalAllocated: totalAllocatedForAccount,
      remaining: remainingAfterReserves,
      goals: goalAllocations,
      isOverallocated: standardGoals.length > 0 && totalDesiredForAccount > availableBalance,
    });
  }

  return {
    accounts: accountAllocations,
    totalAllocated,
    totalDesired,
  };
}

/**
 * Update allocated amounts for all goals based on current allocation
 */
export async function updateGoalAllocations(userId: string, dek?: Uint8Array): Promise<void> {
  const resolvedDek = dek ?? (await getSessionDEK());
  const allocation = await computeGoalAllocations(userId, resolvedDek);
  const db = getDb();

  const [settings] = await db
    .select({
      notifyGoalMilestones: userSettings.notifyGoalMilestones,
    })
    .from(userSettings)
    .where(eq(userSettings.userId, userId))
    .limit(1);

  const persistedGoals = await db
    .select({
      id: financialGoals.id,
      allocatedAmount: financialGoals.allocatedAmount,
      targetAmount: financialGoals.targetAmount,
      name: financialGoals.name,
      status: financialGoals.status,
    })
    .from(financialGoals)
    .where(eq(financialGoals.userId, userId));

  const decryptedPersisted = await Promise.all(
    persistedGoals.map(async (g) => ({
      id: g.id,
      name: await decryptField(g.name, resolvedDek),
      targetAmount: parseFloat(await decryptField(g.targetAmount, resolvedDek)) || 0,
      allocatedAmount: parseFloat(await decryptField(g.allocatedAmount, resolvedDek)) || 0,
      status: g.status,
    }))
  );

  for (const account of allocation.accounts) {
    for (const goal of account.goals) {
      const allocVal = String(isNaN(goal.allocatedAmount) ? 0 : goal.allocatedAmount);
      await db
        .update(financialGoals)
        .set({
          allocatedAmount: resolvedDek ? await encryptField(allocVal, resolvedDek) : allocVal,
          updatedAt: new Date(),
        })
        .where(and(
          eq(financialGoals.id, goal.goalId),
          eq(financialGoals.userId, userId)
        ));

      // Check for savings milestone (skip payoff goals since allocatedAmount represents debt balance)
      if (goal.status === 'active' && goal.type !== 'payoff') {
        const prev = decryptedPersisted.find((g) => g.id === goal.goalId);
        if (prev) {
          if (settings?.notifyGoalMilestones) {
            const isNowFunded = goal.allocatedAmount >= goal.targetAmount && goal.targetAmount > 0;
            const wasFunded = prev.allocatedAmount >= prev.targetAmount;
            if (isNowFunded && !wasFunded) {
              const milestoneKey = `goal:${goal.goalId}:100`;
              const { sendPushNotification } = await import('@/lib/services/notifications');
              sendPushNotification(
                userId,
                `Savings Goal Reached!`,
                `Your savings goal "${goal.goalName}" is now fully funded!`,
                `/goals?goalId=${encodeURIComponent(goal.goalId)}`,
                'goal_milestone',
                milestoneKey
              ).catch((err) => {
                console.error('[GoalAllocation] Failed to send goal milestone notification:', err);
              });
            }
          }

          const { checkSavingsGoalAlerts } = await import('@/lib/services/notifications');
          checkSavingsGoalAlerts(
            userId,
            goal.goalId,
            goal.goalName,
            goal.allocatedAmount,
            goal.targetAmount,
            prev.allocatedAmount
          ).catch((e) => {
            console.error('[GoalAllocation] Failed to check custom savings goal alerts:', e);
          });
        }
      }
    }
  }
}

/**
 * Get allocation for a specific goal
 */
export async function getGoalAllocation(
  goalId: string,
  userId: string,
  dek?: Uint8Array
): Promise<GoalAllocation | null> {
  const allocation = await computeGoalAllocations(userId, dek);
  for (const account of allocation.accounts) {
    const goal = account.goals.find((g) => g.goalId === goalId);
    if (goal) return goal;
  }
  return null;
}

/**
 * Check if multiple active goals share the same account
 */
export async function findSharedAccounts(userId: string): Promise<Map<string, string[]>> {
  const goals = await getDb()
    .select({
      id: financialGoals.id,
      linkedAccountId: financialGoals.linkedAccountId,
      status: financialGoals.status,
    })
    .from(financialGoals)
    .where(and(
      eq(financialGoals.userId, userId),
      eq(financialGoals.status, 'active'),
      isNotNull(financialGoals.linkedAccountId)
    ));

  const shared = new Map<string, string[]>();
  for (const goal of goals) {
    if (!goal.linkedAccountId) continue;
    const list = shared.get(goal.linkedAccountId) ?? [];
    list.push(goal.id);
    shared.set(goal.linkedAccountId, list);
  }

  for (const [accountId, goalIds] of shared) {
    if (goalIds.length <= 1) {
      shared.delete(accountId);
    }
  }

  return shared;
}

/**
 * Snapshot current allocations to history (deduplicated per user/goal/day)
 */
export async function snapshotAllocationsToHistory(userId: string, dek?: Uint8Array): Promise<void> {
  const resolvedDek = dek ?? (await getSessionDEK());
  const allocation = await computeGoalAllocations(userId, resolvedDek);
  const db = getDb();
  const today = new Date().toISOString().split('T')[0];

  const goalIds = allocation.accounts.flatMap((a) => a.goals.map((g) => g.goalId));
  if (goalIds.length === 0) return;

  // Remove any existing snapshot for today before writing updated values
  await db
    .delete(goalAllocationHistory)
    .where(and(
      eq(goalAllocationHistory.userId, userId),
      eq(goalAllocationHistory.snapshotDate, today),
      inArray(goalAllocationHistory.goalId, goalIds)
    ));

  for (const account of allocation.accounts) {
    for (const goal of account.goals) {
      const encryptedRow = await encryptRow('goal_allocation_history', {
        userId,
        goalId: goal.goalId,
        accountId: goal.linkedAccountId,
        snapshotDate: today,
        accountBalance: formatToCents(goal.accountBalance),
        allocatedAmount: formatToCents(goal.allocatedAmount),
        desiredAmount: formatToCents(goal.desiredAllocation),
        percentage: String(goal.percentage),
        sortOrder: goal.sortOrder,
        isUnderfunded: goal.isUnderfunded,
        remainingOnAccount: formatToCents(goal.remainingOnAccount),
      }, resolvedDek);
      await db.insert(goalAllocationHistory).values(encryptedRow);
    }
  }
}

/**
 * Get historical allocations for a goal
 */
export async function getGoalAllocationHistory(
  goalId: string,
  userId: string,
  limit: number = 30,
  dek?: Uint8Array
): Promise<GoalAllocationHistoryItem[]> {
  const resolvedDek = dek ?? (await getSessionDEK());

  const history = await getDb()
    .select()
    .from(goalAllocationHistory)
    .where(and(
      eq(goalAllocationHistory.userId, userId),
      eq(goalAllocationHistory.goalId, goalId)
    ))
    .orderBy(desc(goalAllocationHistory.snapshotDate))
    .limit(limit);

  return await decryptRows('goal_allocation_history', history, resolvedDek) as GoalAllocationHistoryItem[];
}
