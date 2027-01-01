import { getDb } from '@/lib/db';
import { financialGoals, accounts, accountSnapshots, goalAllocationHistory } from '@/lib/db/schema';
import { and, eq, asc, gte, inArray } from 'drizzle-orm';
import { getSessionDEK } from '@/lib/crypto-context';
import { decryptField, decryptRows } from '@/lib/crypto';
import {
  addMonthsYM,
  calcDynamicProjectionMonths,
  getEffectiveSpendOnCompletion,
  getMonthsUntilDate,
} from '@/lib/utils/goals';
import { isLiabilityAccount } from '@/lib/utils/account-scope';
import type {
  AccountProjection,
  GoalProjection,
  InflowSource,
  ProjectionFundingDetail,
  ProjectionPoint,
  ProjectionsResult,
} from '@/lib/types/goal';

export type {
  AccountProjection,
  GoalProjection,
  InflowSource,
  ProjectionFundingDetail,
  ProjectionPoint,
  ProjectionsResult,
};

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function toUTCDateString(val: string | Date | null | undefined): string | null {
  if (!val) return null;
  if (val instanceof Date) {
    return isNaN(val.getTime()) ? null : val.toISOString().split('T')[0];
  }
  const str = String(val).trim();
  if (!str) return null;
  const datePart = str.split('T')[0];
  if (/^\d{4}-\d{2}-\d{2}$/.test(datePart)) {
    return datePart;
  }
  const parsed = new Date(str);
  return isNaN(parsed.getTime()) ? null : parsed.toISOString().split('T')[0];
}

function toUTCYearMonth(val: string | Date | null | undefined): string | null {
  const dateStr = toUTCDateString(val);
  if (dateStr) return dateStr.slice(0, 7);
  if (typeof val === 'string' && /^\d{4}-\d{2}$/.test(val.trim())) {
    return val.trim();
  }
  return null;
}

function resolveCompletedAchievedYM(
  targetDate: string | Date | null | undefined,
  updatedAt: string | Date | null | undefined,
  todayYM: string
): string {
  const rawTargetYM = toUTCYearMonth(targetDate);
  const rawUpdatedYM = toUTCYearMonth(updatedAt);
  const validTargetYM = rawTargetYM && rawTargetYM <= todayYM ? rawTargetYM : null;
  const validUpdatedYM = rawUpdatedYM && rawUpdatedYM <= todayYM ? rawUpdatedYM : null;
  if (validTargetYM && validUpdatedYM) {
    return validTargetYM <= validUpdatedYM ? validTargetYM : validUpdatedYM;
  }
  return validTargetYM ?? validUpdatedYM ?? todayYM;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function estimateMonthlyRateFromSeries(
  points: Array<{ dateStr: string; balance: number }>,
  isLiability: boolean = false
): number | null {
  if (points.length < 2) return null;

  const sorted = [...points].sort((a, b) => a.dateStr.localeCompare(b.dateStr));
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  const totalDays = (new Date(last.dateStr).getTime() - new Date(first.dateStr).getTime()) / (1000 * 60 * 60 * 24);
  if (totalDays < 7) return null;

  // Group by YYYY-MM keeping the latest snapshot per month for robust median delta estimation
  const byMonth = new Map<string, { dateStr: string; balance: number }>();
  for (const pt of sorted) {
    const ym = pt.dateStr.slice(0, 7);
    byMonth.set(ym, pt);
  }

  const deltaFor = (prevBal: number, currBal: number) =>
    isLiability ? Math.abs(prevBal) - Math.abs(currBal) : currBal - prevBal;

  const monthlyPts = Array.from(byMonth.values()).sort((a, b) => a.dateStr.localeCompare(b.dateStr));
  if (monthlyPts.length >= 3 && totalDays >= 60) {
    const monthlyRates: number[] = [];
    for (let i = 1; i < monthlyPts.length; i++) {
      const prev = monthlyPts[i - 1];
      const curr = monthlyPts[i];
      const days = (new Date(curr.dateStr).getTime() - new Date(prev.dateStr).getTime()) / (1000 * 60 * 60 * 24);
      if (days >= 7) {
        monthlyRates.push((deltaFor(prev.balance, curr.balance) / days) * 30.4375);
      }
    }
    if (monthlyRates.length > 0) {
      return Math.max(0, round2(median(monthlyRates)));
    }
  }

  const overallRate = (deltaFor(first.balance, last.balance) / totalDays) * 30.4375;
  return Math.max(0, round2(overallRate));
}

async function estimateMonthlyInflowWithMeta(
  accountId: string,
  userId: string,
  lookbackMonths: number = 3,
  dek?: Uint8Array,
  isLiability: boolean = false
): Promise<{ inflow: number; source: 'snapshots' | 'history' | 'none' }> {
  const resolvedDek = dek ?? (await getSessionDEK());
  const now = new Date();
  const months = Math.max(1, lookbackMonths);
  const cutoffDate = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - months, now.getUTCDate()));
  const cutoffStr = cutoffDate.toISOString().split('T')[0];

  const snapshots = await getDb()
    .select({
      balance: accountSnapshots.balance,
      snapshotDate: accountSnapshots.snapshotDate,
    })
    .from(accountSnapshots)
    .where(and(
      eq(accountSnapshots.accountId, accountId),
      eq(accountSnapshots.userId, userId),
      gte(accountSnapshots.snapshotDate, cutoffStr)
    ))
    .orderBy(asc(accountSnapshots.snapshotDate));

  if (snapshots.length >= 2) {
    const decrypted = await Promise.all(
      snapshots.map(async (s) => ({
        dateStr: String(s.snapshotDate).split('T')[0],
        balance: parseFloat(await decryptField(s.balance, resolvedDek)) || 0,
      }))
    );
    const rate = estimateMonthlyRateFromSeries(decrypted, isLiability);
    if (rate !== null) {
      return { inflow: rate, source: 'snapshots' };
    }
  }

  const allocHistory = await getDb()
    .select({
      accountBalance: goalAllocationHistory.accountBalance,
      snapshotDate: goalAllocationHistory.snapshotDate,
    })
    .from(goalAllocationHistory)
    .where(and(
      eq(goalAllocationHistory.accountId, accountId),
      eq(goalAllocationHistory.userId, userId),
      gte(goalAllocationHistory.snapshotDate, cutoffStr)
    ))
    .orderBy(asc(goalAllocationHistory.snapshotDate));

  if (allocHistory.length >= 2) {
    const decrypted = await Promise.all(
      allocHistory.map(async (h) => ({
        dateStr: String(h.snapshotDate).split('T')[0],
        balance: parseFloat(await decryptField(h.accountBalance, resolvedDek)) || 0,
      }))
    );
    const rate = estimateMonthlyRateFromSeries(decrypted, isLiability);
    if (rate !== null) {
      return { inflow: rate, source: 'history' };
    }
  }

  return { inflow: 0, source: 'none' };
}

/**
 * Calculate average monthly net inflow for an account over the lookback window.
 * Uses account snapshots first, falls back to goal allocation history, then 0.
 * Clamps negative net changes to 0 so a temporary withdrawal never breaks defaults.
 */
export async function calculateMonthlyInflow(
  accountId: string,
  userId: string,
  lookbackMonths: number = 3,
  dek?: Uint8Array
): Promise<number> {
  const { inflow } = await estimateMonthlyInflowWithMeta(accountId, userId, lookbackMonths, dek);
  return inflow;
}

interface InternalGoalDef {
  goalId: string;
  goalName: string;
  type: string;
  targetAmount: number;
  initialAmount: number;
  currentAmount: number;
  percentage: number;
  reserve: number;
  sortOrder: number;
  targetDate: string | null;
  createdAt: string | null;
  spendOnCompletion: boolean;
  expectedAnnualReturn: number;
  monthlyContribution: number;
}

/**
 * Compute goal projections for all linked accounts and unlinked active goals.
 */
export async function computeGoalProjections(
  userId: string,
  overrides?: {
    monthlyInflow?: number;
    accountInflows?: Record<string, number>;
    lookbackMonths?: number;
    projectionMonths?: number;
  },
  dek?: Uint8Array
): Promise<ProjectionsResult> {
  const resolvedDek = dek ?? (await getSessionDEK());
  const lookbackMonths = overrides?.lookbackMonths ?? 3;

  const goals = await getDb()
    .select()
    .from(financialGoals)
    .where(eq(financialGoals.userId, userId))
    .orderBy(asc(financialGoals.sortOrder), asc(financialGoals.id));

  const decryptedGoals = await decryptRows('financial_goals', goals, resolvedDek);
  const activeGoals = decryptedGoals.filter((g) => g.status === 'active');
  const completedRaw = decryptedGoals.filter((g) => g.status === 'completed');
  const projectionMonths = overrides?.projectionMonths ?? calcDynamicProjectionMonths(activeGoals);

  const goalsByAccount = new Map<string, typeof activeGoals>();
  const unlinkedRaw: typeof activeGoals = [];

  for (const goal of activeGoals) {
    if (goal.linkedAccountId) {
      const list = goalsByAccount.get(goal.linkedAccountId) ?? [];
      list.push(goal);
      goalsByAccount.set(goal.linkedAccountId, list);
    } else {
      unlinkedRaw.push(goal);
    }
  }

  const now = new Date();
  const startYear = now.getUTCFullYear();
  const startMonth = now.getUTCMonth() + 1;
  const todayYM = addMonthsYM(startYear, startMonth, 0);

  // Batch fetch all referenced accounts (active and completed so completed goals resolve accountName)
  const activeAccountIds = Array.from(goalsByAccount.keys());
  const allAccountIds = Array.from(
    new Set([
      ...activeAccountIds,
      ...completedRaw.map((g) => g.linkedAccountId).filter((id): id is string => Boolean(id)),
    ])
  );
  const accountMap = new Map<string, { id: string; name: string; balance: number; type: string; interestRate: number }>();

  if (allAccountIds.length > 0) {
    const rawAccounts = await getDb()
      .select({
        id: accounts.id,
        name: accounts.name,
        balance: accounts.balance,
        type: accounts.type,
        metadata: accounts.metadata,
      })
      .from(accounts)
      .where(and(
        eq(accounts.userId, userId),
        inArray(accounts.id, allAccountIds)
      ));

    const allAccountIdSet = new Set(allAccountIds);
    for (const acc of rawAccounts) {
      if (!allAccountIdSet.has(acc.id)) continue;
      const balance = parseFloat(await decryptField(acc.balance, resolvedDek)) || 0;
      const name = await decryptField(acc.name, resolvedDek);
      let interestRate = 0;
      if (acc.metadata) {
        try {
          let metaObj: Record<string, unknown> | null = null;
          if (typeof acc.metadata === 'string') {
            const decMeta = await decryptField(acc.metadata, resolvedDek).catch(() => acc.metadata as string);
            metaObj = JSON.parse(decMeta);
          } else if (typeof acc.metadata === 'object') {
            metaObj = acc.metadata as Record<string, unknown>;
          }
          const rawApr = metaObj?.interestRate ?? metaObj?.apr;
          const parsedApr = rawApr !== undefined && rawApr !== null ? parseFloat(String(rawApr)) : 0;
          if (Number.isFinite(parsedApr) && parsedApr > 0) {
            interestRate = parsedApr;
          }
        } catch {
          // Ignore malformed metadata
        }
      }
      accountMap.set(acc.id, { id: acc.id, name, balance, type: acc.type, interestRate });
    }
  }

  const accountProjections: AccountProjection[] = [];
  let totalMonthlyInflow = 0;

  for (const [accountId, accountGoals] of goalsByAccount) {
    const accountInfo = accountMap.get(accountId);
    if (!accountInfo) continue;

    const currentBalance = accountInfo.balance;
    const accountName = accountInfo.name;
    const isLiability = isLiabilityAccount(accountInfo.type);

    const { inflow: calculatedMonthlyInflow, source: rawInflowSource } = await estimateMonthlyInflowWithMeta(
      accountId,
      userId,
      lookbackMonths,
      resolvedDek,
      isLiability
    );

    const hasAccountOverride = overrides?.accountInflows?.[accountId] !== undefined;
    const hasGlobalOverride = overrides?.monthlyInflow !== undefined;
    const monthlyInflow = hasAccountOverride
      ? Math.max(0, overrides!.accountInflows![accountId])
      : hasGlobalOverride
        ? Math.max(0, overrides!.monthlyInflow!)
        : calculatedMonthlyInflow;

    const inflowSource: InflowSource = hasAccountOverride || hasGlobalOverride ? 'custom' : rawInflowSource;

    const goalDefs: InternalGoalDef[] = [...accountGoals]
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id.localeCompare(b.id))
      .map((g) => ({
        goalId: g.id,
        goalName: g.name,
        type: g.type,
        targetAmount: Math.max(0, parseFloat(g.targetAmount) || 0),
        initialAmount: Math.max(0, parseFloat(g.initialAmount ?? '0') || 0),
        currentAmount: Math.max(0, parseFloat(g.currentAmount) || 0),
        percentage:
          g.percentage !== undefined && g.percentage !== null && g.percentage !== ''
            ? Math.max(0, Math.min(100, parseFloat(g.percentage) || 0))
            : 100,
        reserve: Math.max(0, parseFloat(g.reserve) || 0),
        sortOrder: g.sortOrder ?? 0,
        targetDate: g.targetDate ? String(g.targetDate).split('T')[0] : null,
        createdAt: toUTCDateString(g.createdAt),
        spendOnCompletion: getEffectiveSpendOnCompletion({
          type: g.type,
          spendOnCompletion: g.spendOnCompletion,
        }),
        expectedAnnualReturn: Math.max(0, parseFloat(g.expectedAnnualReturn ?? '0') || 0),
        monthlyContribution: Math.max(0, parseFloat(g.monthlyContribution ?? '0') || 0),
      }));

    const standardGoals = goalDefs.filter((g) => g.type !== 'payoff');
    const payoffGoals = goalDefs.filter((g) => g.type === 'payoff');

    const fundedGoals = new Set<string>();
    const goalStartMonth = new Map<string, number>();
    const goalFirstAllocMonth = new Map<string, number>();
    const goalFundingMonth = new Map<string, number>();
    const month0Allocs = new Map<string, number>();
    const points: ProjectionPoint[] = [];

    let reportedMonthlyInflow = monthlyInflow;

    // If this is primarily a payoff account (no standard goals), simulate debt paydown with APR
    if (standardGoals.length === 0 && payoffGoals.length > 0) {
      let remainingDebt = round2(Math.abs(currentBalance));
      const fallbackContrib = payoffGoals.reduce((max, g) => Math.max(max, g.monthlyContribution), 0);
      const effectivePayment = (hasAccountOverride || hasGlobalOverride)
        ? monthlyInflow
        : (rawInflowSource !== 'none' && monthlyInflow > 0 ? monthlyInflow : fallbackContrib);
      reportedMonthlyInflow = effectivePayment;

      const apr = accountInfo.interestRate > 0
        ? accountInfo.interestRate
        : payoffGoals.reduce((max, g) => Math.max(max, g.expectedAnnualReturn), 0);
      const monthlyAprRate = apr > 0 ? apr / 100 / 12 : 0;

      const m0Events: string[] = [];
      const m0Details: ProjectionFundingDetail[] = [];
      const m0Map: Record<string, number> = {};

      for (const g of payoffGoals) {
        month0Allocs.set(g.goalId, remainingDebt);
        m0Map[g.goalId] = remainingDebt;
        if (effectivePayment > 0 || remainingDebt <= g.targetAmount) {
          goalStartMonth.set(g.goalId, 0);
        }
        if (remainingDebt <= g.targetAmount) {
          fundedGoals.add(g.goalId);
          goalFundingMonth.set(g.goalId, 0);
          m0Events.push(g.goalName);
          m0Details.push({
            goalId: g.goalId,
            goalName: g.goalName,
            targetAmount: g.targetAmount,
            monthsToFund: 0,
            spendOnCompletion: false,
          });
        }
      }

      points.push({
        month: 0,
        date: addMonthsYM(startYear, startMonth, 0),
        accountBalance: remainingDebt,
        totalAllocated: remainingDebt,
        goalAllocations: m0Map,
        goalFunding: m0Events,
        fundingDetails: m0Details,
        reserveFloor: 0,
        spendOutflow: 0,
        postSpendBalance: remainingDebt,
        availableAfterFunding: 0,
      });

      const allFundedAtM0 = payoffGoals.every((g) => fundedGoals.has(g.goalId));
      const negativeAmortization = !allFundedAtM0 && monthlyAprRate > 0 && effectivePayment <= remainingDebt * monthlyAprRate;
      let stopMonth = allFundedAtM0 || negativeAmortization ? Math.min(projectionMonths, 12) : projectionMonths;
      let allFundedDetected = allFundedAtM0;

      for (let month = 1; month <= stopMonth; month++) {
        const monthlyInterest = remainingDebt * monthlyAprRate;
        remainingDebt = round2(Math.max(0, remainingDebt + monthlyInterest - effectivePayment));
        const fundingEvents: string[] = [];
        const fundingDetails: ProjectionFundingDetail[] = [];
        const monthMap: Record<string, number> = {};

        for (const g of payoffGoals) {
          monthMap[g.goalId] = remainingDebt;
          if (!negativeAmortization && !fundedGoals.has(g.goalId) && remainingDebt <= g.targetAmount) {
            fundedGoals.add(g.goalId);
            goalFundingMonth.set(g.goalId, month);
            fundingEvents.push(g.goalName);
            fundingDetails.push({
              goalId: g.goalId,
              goalName: g.goalName,
              targetAmount: g.targetAmount,
              monthsToFund: month,
              spendOnCompletion: false,
            });
          }
        }

        points.push({
          month,
          date: addMonthsYM(startYear, startMonth, month),
          accountBalance: remainingDebt,
          totalAllocated: remainingDebt,
          goalAllocations: monthMap,
          goalFunding: fundingEvents,
          fundingDetails,
          reserveFloor: 0,
          spendOutflow: 0,
          postSpendBalance: remainingDebt,
          availableAfterFunding: 0,
        });

        if (!allFundedDetected && payoffGoals.every((g) => fundedGoals.has(g.goalId))) {
          allFundedDetected = true;
          stopMonth = Math.min(projectionMonths, month + 6);
        }
      }
    } else {
      // Standard savings / investment / other waterfall simulation
      const accountReserveFloor = standardGoals.reduce((max, g) => Math.max(max, g.reserve), 0);
      let physicalBalance = round2(Math.max(0, currentBalance));
      let earmarkedTotal = 0;

      let unallocatedCash = physicalBalance;
      let runningReserveM0 = 0;
      let prefundedSpent = 0;
      let prefundedEarmarked = 0;
      const prefundedEvents: string[] = [];
      const prefundedDetails: ProjectionFundingDetail[] = [];
      const m0AllocRecord: Record<string, number> = {};

      for (const g of standardGoals) {
        if (g.targetAmount <= 0) {
          month0Allocs.set(g.goalId, 0);
          m0AllocRecord[g.goalId] = 0;
          continue;
        }
        runningReserveM0 = Math.max(runningReserveM0, g.reserve);
        const usable = Math.max(0, unallocatedCash - runningReserveM0);
        const desired = Math.min(
          Math.max(0, physicalBalance - runningReserveM0) * (g.percentage / 100),
          g.targetAmount
        );
        const alloc = round2(Math.min(usable, desired));
        month0Allocs.set(g.goalId, alloc);
        m0AllocRecord[g.goalId] = alloc;
        unallocatedCash = round2(Math.max(0, unallocatedCash - alloc));

        if (alloc > 0) {
          goalStartMonth.set(g.goalId, 0);
          goalFirstAllocMonth.set(g.goalId, 0);
        }

        if (alloc >= g.targetAmount) {
          fundedGoals.add(g.goalId);
          goalStartMonth.set(g.goalId, 0);
          goalFundingMonth.set(g.goalId, 0);
          prefundedEvents.push(g.goalName);
          prefundedDetails.push({
            goalId: g.goalId,
            goalName: g.goalName,
            targetAmount: g.targetAmount,
            monthsToFund: 0,
            spendOnCompletion: g.spendOnCompletion,
          });
          if (g.spendOnCompletion) {
            prefundedSpent = round2(prefundedSpent + g.targetAmount);
          } else {
            earmarkedTotal = round2(earmarkedTotal + g.targetAmount);
            prefundedEarmarked = round2(prefundedEarmarked + g.targetAmount);
          }
        }
      }

      // If any payoff goal happens to share this account, expose its Month-0 debt balance
      let mixedDebt = round2(Math.abs(currentBalance));
      const mixedPayoffPayment = payoffGoals.reduce((max, g) => Math.max(max, g.monthlyContribution), 0);
      const mixedApr = accountInfo.interestRate > 0
        ? accountInfo.interestRate
        : payoffGoals.reduce((max, g) => Math.max(max, g.expectedAnnualReturn), 0);
      const mixedMonthlyApr = mixedApr > 0 ? mixedApr / 100 / 12 : 0;
      for (const g of payoffGoals) {
        month0Allocs.set(g.goalId, mixedDebt);
        m0AllocRecord[g.goalId] = mixedDebt;
        if (mixedPayoffPayment > 0 || mixedDebt <= g.targetAmount) {
          goalStartMonth.set(g.goalId, 0);
        }
        if (mixedDebt <= g.targetAmount) {
          fundedGoals.add(g.goalId);
          goalFundingMonth.set(g.goalId, 0);
        }
      }

      const m0TotalAllocated = round2(
        standardGoals.reduce((sum, g) => sum + (month0Allocs.get(g.goalId) ?? 0), 0)
      );
      const m0PostSpendBalance = round2(Math.max(0, physicalBalance - prefundedSpent));

      points.push({
        month: 0,
        date: addMonthsYM(startYear, startMonth, 0),
        accountBalance: round2(Math.max(0, currentBalance)),
        totalAllocated: m0TotalAllocated,
        goalAllocations: m0AllocRecord,
        goalFunding: prefundedEvents,
        fundingDetails: prefundedDetails,
        reserveFloor: accountReserveFloor,
        spendOutflow: prefundedSpent,
        postSpendBalance: m0PostSpendBalance,
        availableAfterFunding: round2(Math.max(0, m0PostSpendBalance - prefundedEarmarked)),
      });

      // Transition after Month 0 prefunded goals
      physicalBalance = m0PostSpendBalance;
      earmarkedTotal = round2(prefundedEarmarked);

      const hasUnfundedStandard = () =>
        standardGoals.some((g) => !fundedGoals.has(g.goalId) && g.targetAmount > 0);

      let allGoalsFundedDetected = !hasUnfundedStandard();
      let stopMonth = allGoalsFundedDetected ? Math.min(projectionMonths, 12) : projectionMonths;

      const weightedGoals = standardGoals.filter((g) => g.targetAmount > 0);
      const targetWeightSum = weightedGoals.reduce((s, g) => s + g.targetAmount, 0);
      const weightedAnnualReturn = targetWeightSum > 0
        ? weightedGoals.reduce((s, g) => s + g.expectedAnnualReturn * g.targetAmount, 0) / targetWeightSum
        : 0;

      for (let month = 1; month <= stopMonth; month++) {
        const unfunded = standardGoals.filter((g) => !fundedGoals.has(g.goalId) && g.targetAmount > 0);
        const retainedEarmarkedGoals = standardGoals.filter(
          (g) => fundedGoals.has(g.goalId) && !g.spendOnCompletion
        );

        // Apply monthly investment compounding using target-weighted average return (retained in trailing chart months)
        if (weightedAnnualReturn > 0 && physicalBalance > 0) {
          const monthlyRate = Math.pow(1 + weightedAnnualReturn / 100, 1 / 12) - 1;
          physicalBalance = round2(physicalBalance * (1 + monthlyRate));
        }

        physicalBalance = round2(Math.max(0, physicalBalance + monthlyInflow));
        const freeBalance = round2(Math.max(0, physicalBalance - earmarkedTotal));

        let loopUnallocated = freeBalance;
        let runningReserve = 0;
        let spentThisMonth = 0;
        let earmarkedThisMonth = 0;
        const fundingEvents: string[] = [];
        const fundingDetails: ProjectionFundingDetail[] = [];
        const monthAllocRecord: Record<string, number> = {};

        // Retained earmarked goals remain at their target amounts
        for (const rg of retainedEarmarkedGoals) {
          monthAllocRecord[rg.goalId] = rg.targetAmount;
        }

        for (const g of unfunded) {
          runningReserve = Math.max(runningReserve, g.reserve);
          const usable = Math.max(0, loopUnallocated - runningReserve);
          const desired = Math.min(
            Math.max(0, freeBalance - runningReserve) * (g.percentage / 100),
            g.targetAmount
          );
          const alloc = round2(Math.min(usable, desired));
          monthAllocRecord[g.goalId] = alloc;
          loopUnallocated = round2(Math.max(0, loopUnallocated - alloc));

          if (alloc > 0 && !goalFirstAllocMonth.has(g.goalId)) {
            goalFirstAllocMonth.set(g.goalId, month);
          }

          if (alloc > 0 && !goalStartMonth.has(g.goalId)) {
            goalStartMonth.set(g.goalId, Math.max(0, month - 1));
          }

          if (alloc >= g.targetAmount) {
            fundedGoals.add(g.goalId);
            if (!goalStartMonth.has(g.goalId)) {
              goalStartMonth.set(g.goalId, Math.max(0, month - 1));
            }
            goalFundingMonth.set(g.goalId, month);
            fundingEvents.push(g.goalName);
            fundingDetails.push({
              goalId: g.goalId,
              goalName: g.goalName,
              targetAmount: g.targetAmount,
              monthsToFund: month,
              spendOnCompletion: g.spendOnCompletion,
            });
            if (g.spendOnCompletion) {
              spentThisMonth = round2(spentThisMonth + g.targetAmount);
            } else {
              earmarkedThisMonth = round2(earmarkedThisMonth + g.targetAmount);
            }
          }
        }

        if (payoffGoals.length > 0 && (mixedPayoffPayment > 0 || mixedMonthlyApr === 0)) {
          const mixedInterest = mixedDebt * mixedMonthlyApr;
          if (!(mixedMonthlyApr > 0 && mixedPayoffPayment <= mixedInterest)) {
            mixedDebt = round2(Math.max(0, mixedDebt + mixedInterest - mixedPayoffPayment));
            for (const pg of payoffGoals) {
              monthAllocRecord[pg.goalId] = mixedDebt;
              if (!fundedGoals.has(pg.goalId) && mixedDebt <= pg.targetAmount) {
                fundedGoals.add(pg.goalId);
                goalFundingMonth.set(pg.goalId, month);
              }
            }
          }
        }

        const totalAllocThisMonth = round2(
          Object.values(monthAllocRecord).reduce((sum, v) => sum + v, 0)
        );
        const postSpendBalance = round2(Math.max(0, physicalBalance - spentThisMonth));
        const postEarmarked = round2(earmarkedTotal + earmarkedThisMonth);

        // Record at the peak (before spend deduction) so markers align with the funding month
        points.push({
          month,
          date: addMonthsYM(startYear, startMonth, month),
          accountBalance: physicalBalance,
          totalAllocated: totalAllocThisMonth,
          goalAllocations: monthAllocRecord,
          goalFunding: fundingEvents,
          fundingDetails,
          reserveFloor: accountReserveFloor,
          spendOutflow: spentThisMonth,
          postSpendBalance,
          availableAfterFunding: round2(Math.max(0, postSpendBalance - postEarmarked)),
        });

        physicalBalance = postSpendBalance;
        earmarkedTotal = postEarmarked;

        if (!allGoalsFundedDetected && !hasUnfundedStandard()) {
          allGoalsFundedDetected = true;
          stopMonth = Math.min(projectionMonths, month + 6);
        }
      }
    }

    const goalDependsOn = new Map<string, string | null>();
    const trackableStandard = standardGoals.filter((g) => g.targetAmount > 0);
    for (let idx = 1; idx < trackableStandard.length; idx++) {
      const prev = trackableStandard[idx - 1];
      const curr = trackableStandard[idx];
      const currFundMonth = goalFundingMonth.get(curr.goalId);
      const prevFundMonth = goalFundingMonth.get(prev.goalId);
      const currM0Alloc = month0Allocs.get(curr.goalId) ?? 0;
      const currFirstAlloc = goalFirstAllocMonth.get(curr.goalId);

      const isSequentialDependency =
        currFundMonth !== 0 &&
        currM0Alloc === 0 &&
        ((prevFundMonth !== undefined &&
          (currFirstAlloc === undefined ||
            currFirstAlloc > prevFundMonth ||
            (prev.percentage >= 100 && currFirstAlloc === prevFundMonth))) ||
          (prevFundMonth === undefined && currFirstAlloc === undefined));

      if (isSequentialDependency) {
        goalDependsOn.set(curr.goalId, prev.goalId);
        if (prevFundMonth !== undefined) {
          if (currFundMonth !== undefined && currFundMonth > prevFundMonth) {
            goalStartMonth.set(curr.goalId, prevFundMonth);
          } else if (currFundMonth === undefined && !goalStartMonth.has(curr.goalId)) {
            goalStartMonth.set(curr.goalId, prevFundMonth);
          } else if (
            currFundMonth !== undefined &&
            currFundMonth === prevFundMonth &&
            prevFundMonth > 0
          ) {
            goalStartMonth.set(curr.goalId, Math.max(0, prevFundMonth - 1));
          }
        }
      }
    }

    const goalProjections: GoalProjection[] = goalDefs.map((g) => {
      const fundMonth = goalFundingMonth.get(g.goalId);
      const startMonthIdx = goalStartMonth.get(g.goalId);
      const currentAlloc = month0Allocs.get(g.goalId) ?? 0;
      const isFunded = fundMonth === 0;

      const fundDate =
        fundMonth !== undefined ? addMonthsYM(startYear, startMonth, fundMonth) : null;
      const targetYM = toUTCYearMonth(g.targetDate);
      const achievedDate = isFunded
        ? targetYM && targetYM < todayYM
          ? targetYM
          : todayYM
        : null;

      return {
        goalId: g.goalId,
        goalName: g.goalName,
        type: g.type,
        linkedAccountId: accountId,
        accountName,
        targetAmount: g.targetAmount,
        allocatedAmount: currentAlloc,
        initialAmount: g.initialAmount,
        percentage: g.percentage,
        reserve: g.reserve,
        sortOrder: g.sortOrder,
        targetDate: g.targetDate,
        spendOnCompletion: g.spendOnCompletion,
        expectedAnnualReturn: g.expectedAnnualReturn,
        monthlyContribution: g.monthlyContribution,
        projectedFundDate: fundDate,
        fundingStartMonth: startMonthIdx !== undefined ? startMonthIdx : null,
        monthsToFund: fundMonth !== undefined ? fundMonth : null,
        dependsOnGoalId: goalDependsOn.get(g.goalId) ?? null,
        isFunded,
        willFund: fundMonth !== undefined,
        status: 'active',
        createdAt: g.createdAt,
        achievedDate,
      };
    });

    // allFundedBy is ONLY set when EVERY trackable goal on this account will fund
    const trackableGoals = goalProjections.filter((g) => g.targetAmount > 0 || g.type === 'payoff');
    let allFundedBy: string | null = null;
    if (trackableGoals.length > 0 && trackableGoals.every((g) => g.willFund)) {
      const maxMonth = trackableGoals.reduce(
        (max, g) => Math.max(max, g.monthsToFund ?? 0),
        0
      );
      allFundedBy = addMonthsYM(startYear, startMonth, maxMonth);
    }

    totalMonthlyInflow = round2(totalMonthlyInflow + reportedMonthlyInflow);

    const totalCurrent = round2(
      goalProjections.reduce((sum, g) => {
        if (g.type === 'payoff') {
          const payoffTarget = g.initialAmount > g.targetAmount ? g.initialAmount - g.targetAmount : g.initialAmount;
          return sum + Math.max(0, Math.min(payoffTarget, g.initialAmount - g.allocatedAmount));
        }
        return sum + Math.min(g.targetAmount, g.allocatedAmount);
      }, 0)
    );

    const totalTarget = round2(
      goalDefs.reduce((sum, g) => {
        if (g.type === 'payoff') {
          return sum + (g.initialAmount > g.targetAmount ? g.initialAmount - g.targetAmount : g.initialAmount);
        }
        return sum + g.targetAmount;
      }, 0)
    );

    accountProjections.push({
      accountId,
      accountName,
      accountBalance: currentBalance,
      monthlyInflow: reportedMonthlyInflow,
      calculatedMonthlyInflow,
      inflowSource,
      goals: goalProjections,
      points,
      allFundedBy,
      totalTarget,
      totalCurrent,
    });
  }

  // Simulate unlinked active goals using their currentAmount & planned monthlyContribution
  const unlinkedGoals: GoalProjection[] = unlinkedRaw.map((g) => {
    const targetAmount = Math.max(0, parseFloat(g.targetAmount) || 0);
    const currentAmount = Math.max(0, parseFloat(g.currentAmount) || 0);
    const initialAmount = Math.max(0, parseFloat(g.initialAmount ?? '0') || 0);
    const monthlyContribution = Math.max(0, parseFloat(g.monthlyContribution ?? '0') || 0);
    const expectedAnnualReturn = Math.max(0, parseFloat(g.expectedAnnualReturn ?? '0') || 0);
    const spendOnCompletion = getEffectiveSpendOnCompletion({
      type: g.type,
      spendOnCompletion: g.spendOnCompletion,
    });

    let monthsToFund: number | null = null;
    let isFunded = false;
    let willFund = false;

    if (g.type === 'payoff') {
      if (currentAmount <= targetAmount) {
        monthsToFund = 0;
        isFunded = true;
        willFund = true;
      } else if (monthlyContribution > 0) {
        const monthlyAprRate = expectedAnnualReturn > 0 ? expectedAnnualReturn / 100 / 12 : 0;
        if (monthlyAprRate > 0 && monthlyContribution <= currentAmount * monthlyAprRate) {
          // Negative amortization: payment does not exceed monthly interest
          willFund = false;
          monthsToFund = null;
        } else {
          let bal = currentAmount;
          for (let m = 1; m <= projectionMonths; m++) {
            bal = round2(Math.max(0, bal * (1 + monthlyAprRate) - monthlyContribution));
            if (bal <= targetAmount) {
              monthsToFund = m;
              willFund = true;
              break;
            }
          }
        }
      }
    } else if (targetAmount > 0) {
      if (currentAmount >= targetAmount) {
        monthsToFund = 0;
        isFunded = true;
        willFund = true;
      } else if (monthlyContribution > 0 || (expectedAnnualReturn > 0 && currentAmount > 0)) {
        const monthlyRate = expectedAnnualReturn > 0 ? Math.pow(1 + expectedAnnualReturn / 100, 1 / 12) - 1 : 0;
        let bal = currentAmount;
        for (let m = 1; m <= projectionMonths; m++) {
          bal = round2(bal * (1 + monthlyRate) + monthlyContribution);
          if (bal >= targetAmount) {
            monthsToFund = m;
            willFund = true;
            break;
          }
        }
      }
    }

    const projectedFundDate =
      monthsToFund !== null ? addMonthsYM(startYear, startMonth, monthsToFund) : null;

    const fundingStartMonth =
      isFunded || willFund || currentAmount > 0 || monthlyContribution > 0 ? 0 : null;
    const targetDateStr = g.targetDate ? String(g.targetDate).split('T')[0] : null;
    const targetYM = toUTCYearMonth(targetDateStr);
    const achievedDate = isFunded
      ? targetYM && targetYM < todayYM
        ? targetYM
        : todayYM
      : null;

    return {
      goalId: g.id,
      goalName: g.name,
      type: g.type,
      linkedAccountId: null,
      accountName: null,
      targetAmount,
      allocatedAmount: currentAmount,
      initialAmount,
      percentage: 100,
      reserve: 0,
      sortOrder: g.sortOrder ?? 0,
      targetDate: targetDateStr,
      spendOnCompletion,
      expectedAnnualReturn,
      monthlyContribution,
      projectedFundDate,
      fundingStartMonth,
      monthsToFund,
      dependsOnGoalId: null,
      isFunded,
      willFund,
      status: 'active',
      createdAt: toUTCDateString(g.createdAt),
      achievedDate,
    };
  });

  // Build historical entries for completed goals without affecting active waterfall projections
  const completedGoals: GoalProjection[] = completedRaw.map((g) => {
    const targetAmount = Math.max(0, parseFloat(g.targetAmount) || 0);
    const initialAmount = Math.max(0, parseFloat(g.initialAmount ?? '0') || 0);
    const currentAmount = Math.max(0, parseFloat(g.currentAmount) || 0);
    const persistedAllocated = Math.max(0, parseFloat(g.allocatedAmount ?? '0') || 0);
    const allocatedAmount =
      g.type === 'payoff'
        ? targetAmount
        : Math.max(persistedAllocated, currentAmount, targetAmount);
    const targetDateStr = g.targetDate ? String(g.targetDate).split('T')[0] : null;
    const createdAt = toUTCDateString(g.createdAt);
    const achievedDate = resolveCompletedAchievedYM(g.targetDate, g.updatedAt, todayYM);
    const monthsToFund = Math.min(0, getMonthsUntilDate(achievedDate, now) ?? 0);
    const createdMonths = createdAt ? getMonthsUntilDate(createdAt, now) : null;
    const fundingStartMonth =
      createdMonths !== null && createdMonths < monthsToFund ? createdMonths : monthsToFund;
    const spendOnCompletion = getEffectiveSpendOnCompletion({
      type: g.type,
      spendOnCompletion: g.spendOnCompletion,
    });

    return {
      goalId: g.id,
      goalName: g.name,
      type: g.type,
      linkedAccountId: g.linkedAccountId ?? null,
      accountName: g.linkedAccountId ? (accountMap.get(g.linkedAccountId)?.name ?? null) : null,
      targetAmount,
      allocatedAmount,
      initialAmount,
      percentage:
        g.percentage !== undefined && g.percentage !== null && g.percentage !== ''
          ? Math.max(0, Math.min(100, parseFloat(g.percentage) || 0))
          : 100,
      reserve: Math.max(0, parseFloat(g.reserve) || 0),
      sortOrder: g.sortOrder ?? 0,
      targetDate: targetDateStr,
      spendOnCompletion,
      expectedAnnualReturn: Math.max(0, parseFloat(g.expectedAnnualReturn ?? '0') || 0),
      monthlyContribution: Math.max(0, parseFloat(g.monthlyContribution ?? '0') || 0),
      projectedFundDate: achievedDate,
      fundingStartMonth,
      monthsToFund,
      dependsOnGoalId: null,
      isFunded: true,
      willFund: true,
      status: 'completed',
      createdAt,
      achievedDate,
    };
  });

  return {
    accounts: accountProjections,
    unlinkedGoals,
    completedGoals,
    totalMonthlyInflow,
    lookbackMonths,
    projectionMonths,
  };
}
