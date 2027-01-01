import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { calculateMonthlyInflow, computeGoalProjections } from '@/lib/services/goal-projections';
import { getTableName } from 'drizzle-orm';

const mockGoals: any[] = [];
const mockAccounts: any[] = [];
const mockSnapshots: any[] = [];
const mockHistory: any[] = [];

vi.mock('@/lib/auth', () => ({
  auth: vi.fn().mockResolvedValue({ user: { id: 'user_1' } }),
}));

vi.mock('@/lib/crypto-context', () => ({
  getSessionDEK: vi.fn().mockResolvedValue(new Uint8Array(32)),
}));

vi.mock('@/lib/crypto', () => ({
  decryptField: vi.fn((val) => Promise.resolve(String(val ?? ''))),
  decryptRow: vi.fn((_table, row) => Promise.resolve({ ...row })),
  decryptRows: vi.fn((_table, rows) => Promise.resolve(rows.map((r: any) => ({ ...r })))),
}));

vi.mock('@/lib/db', () => ({
  getDb: () => {
    const createChain = () => {
      let currentTable: any = null;
      const chain: any = {
        select: vi.fn(() => createChain()),
        from: vi.fn((table: any) => {
          currentTable = table;
          return chain;
        }),
        where: vi.fn(() => chain),
        orderBy: vi.fn(() => chain),
        limit: vi.fn(() => chain),
        then: (resolve: (v: any) => any) => {
          const name = getTableName(currentTable) || currentTable?._?.name || currentTable?.name || '';
          if (name === 'accounts') {
            return Promise.resolve(mockAccounts).then(resolve);
          }
          if (name === 'account_snapshots') {
            return Promise.resolve(mockSnapshots).then(resolve);
          }
          if (name === 'goal_allocation_history') {
            return Promise.resolve(mockHistory).then(resolve);
          }
          return Promise.resolve(mockGoals).then(resolve);
        },
      };
      return chain;
    };
    return createChain();
  },
}));

describe('Goal Projections Service (goal-projections.ts)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-15T12:00:00Z'));
    mockGoals.length = 0;
    mockAccounts.length = 0;
    mockSnapshots.length = 0;
    mockHistory.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('calculateMonthlyInflow', () => {
    it('calculates annualized monthly rate from snapshots 30 days apart', async () => {
      mockSnapshots.push(
        { balance: '1000', snapshotDate: '2026-06-01' },
        { balance: '1500', snapshotDate: '2026-07-01' }
      );

      const inflow = await calculateMonthlyInflow('acc_1', 'user_1');
      expect(inflow).toBeGreaterThan(450);
      expect(inflow).toBeLessThan(550);
    });

    it('uses median monthly delta across >= 3 months and ignores outlier drops', async () => {
      mockSnapshots.push(
        { balance: '1000', snapshotDate: '2026-04-01' },
        { balance: '2000', snapshotDate: '2026-05-01' }, // +1000
        { balance: '3000', snapshotDate: '2026-06-01' }, // +1000
        { balance: '2200', snapshotDate: '2026-07-01' }  // -800 one-off withdrawal
      );

      const inflow = await calculateMonthlyInflow('acc_1', 'user_1', 4);
      // Median of [+1014, +981, -811] is ~981 -> robust against outlier withdrawal
      expect(inflow).toBeGreaterThan(900);
      expect(inflow).toBeLessThan(1100);
    });

    it('clamps negative net balance changes to 0', async () => {
      mockSnapshots.push(
        { balance: '5000', snapshotDate: '2026-06-01' },
        { balance: '3000', snapshotDate: '2026-07-01' }
      );

      const inflow = await calculateMonthlyInflow('acc_1', 'user_1');
      expect(inflow).toBe(0);
    });

    it('returns 0 when no snapshots exist', async () => {
      const inflow = await calculateMonthlyInflow('acc_1', 'user_1');
      expect(inflow).toBe(0);
    });
  });

  describe('computeGoalProjections', () => {
    it('projects milestone funding months and dates for active goals', async () => {
      mockGoals.push({
        id: 'goal_car',
        userId: 'user_1',
        name: 'Car Downpayment',
        type: 'savings',
        linkedAccountId: 'acc_1',
        targetAmount: '3000',
        percentage: '100',
        reserve: '0',
        sortOrder: 1,
        status: 'active',
      });

      mockAccounts.push({
        id: 'acc_1',
        userId: 'user_1',
        name: 'High Yield Savings',
        type: 'savings',
        balance: '1000.00',
      });

      const res = await computeGoalProjections('user_1', {
        monthlyInflow: 500,
        projectionMonths: 24,
      });

      expect(res.accounts.length).toBe(1);
      const acc = res.accounts[0];
      expect(acc.accountName).toBe('High Yield Savings');
      const goal = acc.goals[0];
      expect(goal.targetAmount).toBe(3000);
      expect(goal.allocatedAmount).toBe(1000);
      expect(goal.monthsToFund).toBe(4);
      expect(goal.isFunded).toBe(false);
      expect(goal.willFund).toBe(true);
      expect(goal.dependsOnGoalId).toBeNull();
      expect(goal.projectedFundDate).toBe('2026-11');
    });

    it('never funds a goal above current balance when monthlyInflow is $0', async () => {
      mockGoals.push({
        id: 'goal_house',
        userId: 'user_1',
        name: 'House Downpayment',
        type: 'savings',
        linkedAccountId: 'acc_1',
        targetAmount: '50000',
        percentage: '100',
        reserve: '0',
        sortOrder: 1,
        status: 'active',
      });

      mockAccounts.push({
        id: 'acc_1',
        userId: 'user_1',
        name: 'Savings',
        type: 'savings',
        balance: '10000.00',
      });

      const res = await computeGoalProjections('user_1', {
        monthlyInflow: 0,
        projectionMonths: 24,
      });

      const acc = res.accounts[0];
      const goal = acc.goals[0];
      expect(goal.willFund).toBe(false);
      expect(goal.monthsToFund).toBeNull();
      expect(acc.allFundedBy).toBeNull();
      expect(acc.points.every((p) => p.accountBalance === 10000)).toBe(true);
      expect(acc.points.every((p) => p.totalAllocated === 10000)).toBe(true);
    });

    it('respects percentage < 100% with $0 inflow without exceeding share', async () => {
      mockGoals.push({
        id: 'goal_partial',
        userId: 'user_1',
        name: 'Half-allocated Goal',
        type: 'savings',
        linkedAccountId: 'acc_1',
        targetAmount: '10000',
        percentage: '50',
        reserve: '0',
        sortOrder: 1,
        status: 'active',
      });

      mockAccounts.push({
        id: 'acc_1',
        userId: 'user_1',
        name: 'Savings',
        type: 'savings',
        balance: '10000.00',
      });

      const res = await computeGoalProjections('user_1', {
        monthlyInflow: 0,
        projectionMonths: 12,
      });

      const acc = res.accounts[0];
      expect(acc.goals[0].allocatedAmount).toBe(5000);
      expect(acc.goals[0].willFund).toBe(false);
      expect(acc.points.every((p) => p.goalAllocations['goal_partial'] === 5000)).toBe(true);
    });

    it('never double-counts cash across multiple goals sharing an account', async () => {
      mockGoals.push(
        {
          id: 'g1',
          userId: 'user_1',
          name: 'Priority 1',
          type: 'savings',
          linkedAccountId: 'acc_1',
          targetAmount: '3000',
          allocatedAmount: '0',
          percentage: '100',
          reserve: '0',
          sortOrder: 1,
          status: 'active',
        },
        {
          id: 'g2',
          userId: 'user_1',
          name: 'Priority 2',
          type: 'savings',
          linkedAccountId: 'acc_1',
          targetAmount: '2000',
          allocatedAmount: '0',
          percentage: '100',
          reserve: '0',
          sortOrder: 2,
          status: 'active',
        }
      );

      mockAccounts.push({
        id: 'acc_1',
        userId: 'user_1',
        name: 'Checking',
        type: 'checking',
        balance: '1000.00',
      });

      const res = await computeGoalProjections('user_1', {
        monthlyInflow: 500,
        projectionMonths: 24,
      });

      const acc = res.accounts[0];
      const g1 = acc.goals.find((g) => g.goalId === 'g1')!;
      const g2 = acc.goals.find((g) => g.goalId === 'g2')!;

      // Priority 1 needs 2000 more at 500/mo -> month 4 (total 3000, spends 3000 -> balance 0)
      // Priority 2 then needs 2000 from 0 at 500/mo -> month 8 (total 8 months)
      expect(g1.fundingStartMonth).toBe(0);
      expect(g1.monthsToFund).toBe(4);
      expect(g1.isFunded).toBe(false);
      expect(g1.dependsOnGoalId).toBeNull();
      expect(g2.fundingStartMonth).toBe(4);
      expect(g2.monthsToFund).toBe(8);
      expect(g2.isFunded).toBe(false);
      expect(g2.dependsOnGoalId).toBe('g1');
      for (const pt of acc.points) {
        expect(pt.totalAllocated).toBeLessThanOrEqual(pt.accountBalance + 0.01);
      }
    });

    it('uses live account balance at Month 0 even when DB allocatedAmount is stale 0', async () => {
      mockGoals.push({
        id: 'g_live',
        userId: 'user_1',
        name: 'Live Funded',
        type: 'savings',
        linkedAccountId: 'acc_1',
        targetAmount: '4000',
        allocatedAmount: '0',
        percentage: '100',
        reserve: '0',
        sortOrder: 1,
        status: 'active',
      });

      mockAccounts.push({
        id: 'acc_1',
        userId: 'user_1',
        name: 'Savings',
        type: 'savings',
        balance: '5000.00',
      });

      const res = await computeGoalProjections('user_1', {
        monthlyInflow: 0,
        projectionMonths: 12,
      });

      const acc = res.accounts[0];
      expect(acc.goals[0].isFunded).toBe(true);
      expect(acc.goals[0].monthsToFund).toBe(0);
      expect(acc.goals[0].allocatedAmount).toBe(4000);
      expect(acc.allFundedBy).toBe('2026-07');
    });

    it('retains balance when spendOnCompletion is false and earmarks against downstream goals', async () => {
      mockGoals.push(
        {
          id: 'g_ef',
          userId: 'user_1',
          name: 'Emergency Fund',
          type: 'savings',
          spendOnCompletion: false,
          linkedAccountId: 'acc_1',
          targetAmount: '5000',
          percentage: '100',
          reserve: '0',
          sortOrder: 1,
          status: 'active',
        },
        {
          id: 'g_car',
          userId: 'user_1',
          name: 'Car',
          type: 'savings',
          spendOnCompletion: true,
          linkedAccountId: 'acc_1',
          targetAmount: '2000',
          percentage: '100',
          reserve: '0',
          sortOrder: 2,
          status: 'active',
        }
      );

      mockAccounts.push({
        id: 'acc_1',
        userId: 'user_1',
        name: 'HYSA',
        type: 'savings',
        balance: '4000.00',
      });

      const res = await computeGoalProjections('user_1', {
        monthlyInflow: 1000,
        projectionMonths: 12,
      });

      const acc = res.accounts[0];
      const ef = acc.goals.find((g) => g.goalId === 'g_ef')!;
      const car = acc.goals.find((g) => g.goalId === 'g_car')!;
      expect(ef.fundingStartMonth).toBe(0);
      expect(ef.monthsToFund).toBe(1);
      expect(car.fundingStartMonth).toBe(1);
      expect(car.monthsToFund).toBe(3);

      // Month 1: EF hits 5000 (earmarked, spendOutflow = 0)
      const m1 = acc.points.find((p) => p.month === 1)!;
      expect(m1.spendOutflow).toBe(0);
      expect(m1.postSpendBalance).toBe(5000);

      // Month 2: balance = 6000 (5000 EF retained + 1000 for Car)
      const m2 = acc.points.find((p) => p.month === 2)!;
      expect(m2.accountBalance).toBe(6000);
      expect(m2.goalAllocations['g_ef']).toBe(5000);
      expect(m2.goalAllocations['g_car']).toBe(1000);

      // Month 3: Car hits 2000 and spends (spendOutflow = 2000, balance drops to 5000)
      const m3 = acc.points.find((p) => p.month === 3)!;
      expect(m3.spendOutflow).toBe(2000);
      expect(m3.postSpendBalance).toBe(5000);
    });

    it('keeps reserveFloor intact after all goals on the account finish funding', async () => {
      mockGoals.push({
        id: 'g_res',
        userId: 'user_1',
        name: 'Trip',
        type: 'savings',
        spendOnCompletion: true,
        linkedAccountId: 'acc_1',
        targetAmount: '2000',
        percentage: '100',
        reserve: '1500',
        sortOrder: 1,
        status: 'active',
      });

      mockAccounts.push({
        id: 'acc_1',
        userId: 'user_1',
        name: 'Checking',
        type: 'checking',
        balance: '2500.00',
      });

      const res = await computeGoalProjections('user_1', {
        monthlyInflow: 500,
        projectionMonths: 12,
      });

      const acc = res.accounts[0];
      expect(acc.goals[0].monthsToFund).toBe(2);
      expect(acc.points.every((p) => p.reserveFloor === 1500)).toBe(true);
    });

    it('compounds balance when expectedAnnualReturn > 0 on investment goals', async () => {
      mockGoals.push({
        id: 'g_inv',
        userId: 'user_1',
        name: 'Bridge Fund',
        type: 'investment',
        expectedAnnualReturn: '12',
        linkedAccountId: 'acc_inv',
        targetAmount: '15000',
        percentage: '100',
        reserve: '0',
        sortOrder: 1,
        status: 'active',
      });

      mockAccounts.push({
        id: 'acc_inv',
        userId: 'user_1',
        name: 'Brokerage',
        type: 'brokerage',
        balance: '10000.00',
      });

      const withReturn = await computeGoalProjections('user_1', {
        monthlyInflow: 200,
        projectionMonths: 36,
      });
      // With 12% return on $10k + $200/mo (~$300/mo effective growth), takes < 16 months
      // (without return, $5000 / $200 = 25 months)
      const gWith = withReturn.accounts[0].goals[0];
      expect(gWith.willFund).toBe(true);
      expect(gWith.monthsToFund).toBeLessThan(20);
    });

    it('projects payoff goals by reducing debt balance each month', async () => {
      mockGoals.push({
        id: 'g_debt',
        userId: 'user_1',
        name: 'Auto Loan',
        type: 'payoff',
        linkedAccountId: 'acc_loan',
        targetAmount: '0',
        initialAmount: '10000',
        percentage: '100',
        reserve: '0',
        sortOrder: 1,
        status: 'active',
      });

      mockAccounts.push({
        id: 'acc_loan',
        userId: 'user_1',
        name: 'Auto Loan',
        type: 'loan',
        balance: '-3000.00',
      });

      const res = await computeGoalProjections('user_1', {
        monthlyInflow: 500,
        projectionMonths: 24,
      });

      const g = res.accounts[0].goals[0];
      expect(g.allocatedAmount).toBe(3000);
      expect(g.monthsToFund).toBe(6);
      expect(g.willFund).toBe(true);
    });

    it('projects unlinked active goals using monthlyContribution', async () => {
      mockGoals.push({
        id: 'g_manual',
        userId: 'user_1',
        name: 'Manual Trip Fund',
        type: 'savings',
        linkedAccountId: null,
        targetAmount: '2000',
        currentAmount: '500',
        monthlyContribution: '250',
        percentage: '100',
        reserve: '0',
        sortOrder: 1,
        status: 'active',
      });

      const res = await computeGoalProjections('user_1', { projectionMonths: 24 });
      expect(res.unlinkedGoals.length).toBe(1);
      expect(res.unlinkedGoals[0].monthsToFund).toBe(6);
      expect(res.unlinkedGoals[0].willFund).toBe(true);
    });

    it('sets allFundedBy to null when any goal will not fund within horizon', async () => {
      mockGoals.push(
        {
          id: 'g_fast',
          userId: 'user_1',
          name: 'Small Goal',
          type: 'savings',
          linkedAccountId: 'acc_1',
          targetAmount: '1000',
          percentage: '100',
          reserve: '0',
          sortOrder: 1,
          status: 'active',
        },
        {
          id: 'g_huge',
          userId: 'user_1',
          name: 'Huge Goal',
          type: 'savings',
          linkedAccountId: 'acc_1',
          targetAmount: '5000000',
          percentage: '100',
          reserve: '0',
          sortOrder: 2,
          status: 'active',
        }
      );

      mockAccounts.push({
        id: 'acc_1',
        userId: 'user_1',
        name: 'Savings',
        type: 'savings',
        balance: '500.00',
      });

      const res = await computeGoalProjections('user_1', {
        monthlyInflow: 500,
        projectionMonths: 24,
      });

      expect(res.accounts[0].allFundedBy).toBeNull();
    });

    it('does not skip February when projecting from Jan 31', async () => {
      vi.setSystemTime(new Date('2026-01-31T12:00:00Z'));

      mockGoals.push({
        id: 'g_feb',
        userId: 'user_1',
        name: 'Short Goal',
        type: 'savings',
        linkedAccountId: 'acc_1',
        targetAmount: '1000',
        percentage: '100',
        reserve: '0',
        sortOrder: 1,
        status: 'active',
      });

      mockAccounts.push({
        id: 'acc_1',
        userId: 'user_1',
        name: 'Savings',
        type: 'savings',
        balance: '0',
      });

      const res = await computeGoalProjections('user_1', {
        monthlyInflow: 500,
        projectionMonths: 6,
      });

      const dates = res.accounts[0].points.map((p) => p.date);
      expect(dates.slice(0, 4)).toEqual(['2026-01', '2026-02', '2026-03', '2026-04']);
      expect(res.accounts[0].goals[0].projectedFundDate).toBe('2026-03');
    });

    it('handles $0 target goal in projections gracefully', async () => {
      mockGoals.push({
        id: 'goal_zero',
        userId: 'user_1',
        name: 'Zero Goal',
        type: 'savings',
        linkedAccountId: 'acc_1',
        targetAmount: '0',
        percentage: '100',
        reserve: '0',
        sortOrder: 1,
        status: 'active',
      });

      mockAccounts.push({
        id: 'acc_1',
        userId: 'user_1',
        name: 'Savings',
        type: 'savings',
        balance: '500.00',
      });

      const res = await computeGoalProjections('user_1', {
        monthlyInflow: 100,
      });

      expect(res.accounts[0].goals[0].targetAmount).toBe(0);
      expect(res.accounts[0].goals[0].monthsToFund).toBeNull();
    });

    it('chains sequential waterfall dependencies on same-month overflow and keeps parallel splits independent', async () => {
      mockGoals.push(
        {
          id: 'seq_1',
          userId: 'user_1',
          name: 'First Priority',
          type: 'savings',
          linkedAccountId: 'acc_seq',
          targetAmount: '500',
          percentage: '100',
          reserve: '0',
          sortOrder: 1,
          status: 'active',
        },
        {
          id: 'seq_2',
          userId: 'user_1',
          name: 'Second Priority',
          type: 'savings',
          linkedAccountId: 'acc_seq',
          targetAmount: '1500',
          percentage: '100',
          reserve: '0',
          sortOrder: 2,
          status: 'active',
        },
        {
          id: 'par_1',
          userId: 'user_1',
          name: 'Split A',
          type: 'savings',
          linkedAccountId: 'acc_par',
          targetAmount: '2000',
          percentage: '50',
          reserve: '0',
          sortOrder: 1,
          status: 'active',
        },
        {
          id: 'par_2',
          userId: 'user_1',
          name: 'Split B',
          type: 'savings',
          linkedAccountId: 'acc_par',
          targetAmount: '2000',
          percentage: '50',
          reserve: '0',
          sortOrder: 2,
          status: 'active',
        }
      );

      mockAccounts.push(
        {
          id: 'acc_seq',
          userId: 'user_1',
          name: 'Sequential Account',
          type: 'savings',
          balance: '0',
        },
        {
          id: 'acc_par',
          userId: 'user_1',
          name: 'Parallel Account',
          type: 'savings',
          balance: '1000',
        }
      );

      const res = await computeGoalProjections('user_1', {
        monthlyInflow: 1000,
        projectionMonths: 24,
      });

      const seqAcct = res.accounts.find((a) => a.accountId === 'acc_seq')!;
      const seq1 = seqAcct.goals.find((g) => g.goalId === 'seq_1')!;
      const seq2 = seqAcct.goals.find((g) => g.goalId === 'seq_2')!;

      // Month 1 ($1000 inflow): seq_1 funds $500 and leftover $500 overflows into seq_2 (completes Month 2)
      expect(seq1.isFunded).toBe(false);
      expect(seq1.willFund).toBe(true);
      expect(seq1.monthsToFund).toBe(1);
      expect(seq1.dependsOnGoalId).toBeNull();

      expect(seq2.isFunded).toBe(false);
      expect(seq2.willFund).toBe(true);
      expect(seq2.fundingStartMonth).toBe(1);
      expect(seq2.monthsToFund).toBe(2);
      expect(seq2.dependsOnGoalId).toBe('seq_1');

      const parAcct = res.accounts.find((a) => a.accountId === 'acc_par')!;
      const par1 = parAcct.goals.find((g) => g.goalId === 'par_1')!;
      const par2 = parAcct.goals.find((g) => g.goalId === 'par_2')!;

      expect(par1.fundingStartMonth).toBe(0);
      expect(par1.dependsOnGoalId).toBeNull();
      expect(par2.fundingStartMonth).toBe(0);
      expect(par2.dependsOnGoalId).toBeNull();
    });

    it('returns completedGoals with resolved achieved dates without affecting active projections', async () => {
      mockGoals.push(
        {
          id: 'g_done_past_target',
          userId: 'user_1',
          name: 'Past Target Completed',
          type: 'savings',
          linkedAccountId: 'acc_1',
          targetAmount: '2500',
          currentAmount: '2500',
          allocatedAmount: '0',
          targetDate: '2026-03-15',
          createdAt: '2025-11-01T00:00:00Z',
          updatedAt: '2026-07-15T12:00:00Z',
          percentage: '100',
          reserve: '0',
          sortOrder: 1,
          status: 'completed',
        },
        {
          id: 'g_done_early',
          userId: 'user_1',
          name: 'Early Completed',
          type: 'savings',
          linkedAccountId: null,
          targetAmount: '1000',
          currentAmount: '1000',
          allocatedAmount: '0',
          targetDate: '2026-06-01',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-04-10T00:00:00Z',
          percentage: '100',
          reserve: '0',
          sortOrder: 2,
          status: 'completed',
        },
        {
          id: 'g_active',
          userId: 'user_1',
          name: 'Active Goal',
          type: 'savings',
          linkedAccountId: 'acc_1',
          targetAmount: '3000',
          currentAmount: '1000',
          targetDate: '2026-12-01',
          createdAt: '2026-05-01T00:00:00Z',
          percentage: '100',
          reserve: '0',
          sortOrder: 3,
          status: 'active',
        }
      );

      mockAccounts.push({
        id: 'acc_1',
        userId: 'user_1',
        name: 'Quiver Savings',
        type: 'savings',
        balance: '1000.00',
      });

      const res = await computeGoalProjections('user_1', {
        monthlyInflow: 500,
        projectionMonths: 24,
      });

      // Active waterfall projection is untouched by completed goals
      expect(res.totalMonthlyInflow).toBe(500);
      expect(res.accounts.length).toBe(1);
      expect(res.accounts[0].goals.length).toBe(1);
      expect(res.accounts[0].goals[0].goalId).toBe('g_active');
      expect(res.accounts[0].goals[0].monthsToFund).toBe(4);
      expect(res.accounts[0].goals[0].createdAt).toBe('2026-05-01');
      expect(res.accounts[0].points[0].goalAllocations['g_done_past_target']).toBeUndefined();

      // Completed goals are populated with resolved achievedDate, accountName, 100% allocatedAmount, and negative monthsToFund
      expect(res.completedGoals?.length).toBe(2);
      const pastTarget = res.completedGoals!.find((g) => g.goalId === 'g_done_past_target')!;
      expect(pastTarget.status).toBe('completed');
      expect(pastTarget.accountName).toBe('Quiver Savings');
      expect(pastTarget.allocatedAmount).toBe(2500);
      expect(pastTarget.achievedDate).toBe('2026-03');
      expect(pastTarget.projectedFundDate).toBe('2026-03');
      expect(pastTarget.monthsToFund).toBe(-4);
      expect(pastTarget.fundingStartMonth).toBe(-8);
      expect(pastTarget.isFunded).toBe(true);
      expect(pastTarget.willFund).toBe(true);

      const early = res.completedGoals!.find((g) => g.goalId === 'g_done_early')!;
      expect(early.accountName).toBeNull();
      expect(early.achievedDate).toBe('2026-04');
      expect(early.monthsToFund).toBe(-3);
      expect(early.fundingStartMonth).toBe(-6);
    });

    it('sets achievedDate in the past for active funded goals with a past targetDate', async () => {
      mockGoals.push({
        id: 'g_ef',
        userId: 'user_1',
        name: 'Emergency Reserve',
        type: 'savings',
        linkedAccountId: 'acc_ef',
        targetAmount: '10000',
        targetDate: '2025-12-31',
        percentage: '100',
        reserve: '0',
        sortOrder: 1,
        status: 'active',
      });

      mockAccounts.push({
        id: 'acc_ef',
        userId: 'user_1',
        name: 'Emergency HYSA',
        type: 'savings',
        balance: '10000.00',
      });

      const res = await computeGoalProjections('user_1', {
        monthlyInflow: 0,
        projectionMonths: 12,
      });

      const g = res.accounts[0].goals[0];
      expect(g.isFunded).toBe(true);
      expect(g.achievedDate).toBe('2025-12');
      expect(g.status).toBe('active');
    });
  });
});
