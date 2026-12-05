import { snapshotAllocationsToHistory, getGoalAllocationHistory, computeGoalAllocations } from '@/lib/services/goal-allocation';
import { calculateMonthlyInflow, computeGoalProjections } from '@/lib/services/goal-projections';
import {
  addMonthsYM,
  calcGoalProgress,
  calcMonthlySavings,
  formatDate,
  formatMonthYearUTC,
} from '@/lib/utils/goals';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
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
  encryptRow: vi.fn((_table, data) => Promise.resolve(data)),
}));

vi.mock('@/lib/db', () => ({
  getDb: () => {
    const createChain = () => {
      let currentTable: any = null;
      let whereCond: any = null;
      const chain: any = {
        select: vi.fn(() => createChain()),
        from: vi.fn((table: any) => {
          currentTable = table;
          return chain;
        }),
        where: vi.fn((cond: any) => {
          whereCond = cond;
          return chain;
        }),
        orderBy: vi.fn(() => chain),
        limit: vi.fn(() => chain),
        delete: vi.fn((table: any) => ({
          where: vi.fn(() => {
            const name = getTableName(table) || '';
            if (name === 'goal_allocation_history') {
              const today = new Date().toISOString().split('T')[0];
              for (let i = mockHistory.length - 1; i >= 0; i--) {
                if (mockHistory[i].snapshotDate === today) {
                  mockHistory.splice(i, 1);
                }
              }
            }
            return Promise.resolve([]);
          }),
        })),
        insert: vi.fn(() => ({
          values: vi.fn((val: any) => {
            mockHistory.push(val);
            return Promise.resolve([val]);
          }),
        })),
        then: (resolve: (v: any) => any) => {
          const name = getTableName(currentTable) || currentTable?._?.name || currentTable?.name || '';
          if (name === 'accounts') {
            return Promise.resolve(mockAccounts).then(resolve);
          }
          if (name === 'account_snapshots') {
            let cutoff = '';
            const seen = new Set();
            const extractDate = (obj: any, depth = 0) => {
              if (!obj || depth > 8 || seen.has(obj)) return;
              if (typeof obj === 'string') {
                if (/^\d{4}-\d{2}-\d{2}$/.test(obj)) {
                  cutoff = obj;
                }
                return;
              }
              if (typeof obj === 'object') {
                seen.add(obj);
                for (const k of Object.keys(obj)) {
                  extractDate(obj[k], depth + 1);
                  if (cutoff) return;
                }
              }
            };
            extractDate(whereCond);

            let filtered = mockSnapshots;
            if (cutoff) {
              filtered = mockSnapshots.filter((s) => s.snapshotDate >= cutoff);
            }
            return Promise.resolve(filtered).then(resolve);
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

describe('Goal Allocation Service (goal-allocation.ts)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGoals.length = 0;
    mockAccounts.length = 0;
    mockSnapshots.length = 0;
    mockHistory.length = 0;
  });

  it('handles $0 target goal without producing NaN or Infinity', async () => {
    mockGoals.push({
      id: 'goal_zero',
      userId: 'user_1',
      name: 'Zero Dollar Goal',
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
      name: 'Checking',
      type: 'checking',
      balance: '1000.00',
    });

    const res = await computeGoalAllocations('user_1');
    expect(res.accounts.length).toBe(1);
    expect(res.accounts[0].goals[0].allocatedAmount).toBe(0);
    expect(Number.isFinite(res.accounts[0].goals[0].allocatedAmount)).toBe(true);
    expect(Number.isFinite(res.totalAllocated)).toBe(true);
  });

  it('allocates funds by priority sortOrder across multiple goals on the same account', async () => {
    mockGoals.push(
      {
        id: 'goal_high_pri',
        userId: 'user_1',
        name: 'Emergency Fund',
        type: 'savings',
        linkedAccountId: 'acc_1',
        targetAmount: '800',
        percentage: '100',
        reserve: '0',
        sortOrder: 1,
        status: 'active',
      },
      {
        id: 'goal_low_pri',
        userId: 'user_1',
        name: 'Vacation',
        type: 'savings',
        linkedAccountId: 'acc_1',
        targetAmount: '500',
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
      balance: '1000.00',
    });

    const res = await computeGoalAllocations('user_1');
    const acc = res.accounts[0];
    expect(acc.goals[0].goalName).toBe('Emergency Fund');
    expect(acc.goals[0].allocatedAmount).toBe(800);
    expect(acc.goals[1].goalName).toBe('Vacation');
    expect(acc.goals[1].allocatedAmount).toBe(200);
    expect(acc.totalAllocated).toBe(1000);
    expect(acc.remaining).toBe(0);
  });

  it('deducts reserve before allocating available balance', async () => {
    mockGoals.push({
      id: 'goal_1',
      userId: 'user_1',
      name: 'New Car',
      type: 'savings',
      linkedAccountId: 'acc_1',
      targetAmount: '5000',
      percentage: '100',
      reserve: '500',
      sortOrder: 1,
      status: 'active',
    });

    mockAccounts.push({
      id: 'acc_1',
      userId: 'user_1',
      name: 'Savings',
      type: 'savings',
      balance: '2000.00',
    });

    const res = await computeGoalAllocations('user_1');
    const goal = res.accounts[0].goals[0];
    expect(goal.desiredAllocation).toBe(1500);
    expect(goal.allocatedAmount).toBe(1500);
    expect(res.accounts[0].remaining).toBe(0);
  });

  it('identifies overallocated accounts', async () => {
    mockGoals.push(
      {
        id: 'goal_1',
        userId: 'user_1',
        name: 'Goal 1',
        type: 'savings',
        linkedAccountId: 'acc_1',
        targetAmount: '1000',
        percentage: '70',
        reserve: '0',
        sortOrder: 1,
        status: 'active',
      },
      {
        id: 'goal_2',
        userId: 'user_1',
        name: 'Goal 2',
        type: 'savings',
        linkedAccountId: 'acc_1',
        targetAmount: '1000',
        percentage: '60',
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

    const res = await computeGoalAllocations('user_1');
    expect(res.accounts[0].isOverallocated).toBe(true);
    expect(res.accounts[0].totalDesired).toBe(1300);
    expect(res.accounts[0].totalAllocated).toBe(1000);
  });

  it('does not falsely flag overallocation when combined targets are below available balance', async () => {
    mockGoals.push(
      {
        id: 'goal_1',
        userId: 'user_1',
        name: 'Goal 1',
        type: 'savings',
        linkedAccountId: 'acc_1',
        targetAmount: '3000',
        percentage: '100',
        reserve: '0',
        sortOrder: 1,
        status: 'active',
      },
      {
        id: 'goal_2',
        userId: 'user_1',
        name: 'Goal 2',
        type: 'savings',
        linkedAccountId: 'acc_1',
        targetAmount: '4000',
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
      balance: '10000.00',
    });

    const res = await computeGoalAllocations('user_1');
    expect(res.accounts[0].totalDesired).toBe(7000);
    expect(res.accounts[0].isOverallocated).toBe(false);
    expect(res.accounts[0].totalAllocated).toBe(7000);
    expect(res.accounts[0].remaining).toBe(3000);
  });

  it('prevents lower-priority goal reserve from starving higher-priority goals', async () => {
    mockAccounts.push({
      id: 'acc_1',
      userId: 'user_1',
      name: 'Checking',
      type: 'checking',
      balance: '5000.00',
    });

    mockGoals.push(
      {
        id: 'goal_1',
        userId: 'user_1',
        name: 'Priority 1',
        type: 'savings',
        linkedAccountId: 'acc_1',
        targetAmount: '3000',
        percentage: '100',
        reserve: '0',
        sortOrder: 1,
        status: 'active',
      },
      {
        id: 'goal_2',
        userId: 'user_1',
        name: 'Priority 2',
        type: 'savings',
        linkedAccountId: 'acc_1',
        targetAmount: '3000',
        percentage: '100',
        reserve: '4000',
        sortOrder: 2,
        status: 'active',
      }
    );

    const res = await computeGoalAllocations('user_1');
    const acc = res.accounts[0];
    expect(acc.goals[0].allocatedAmount).toBe(3000);
    expect(acc.goals[1].allocatedAmount).toBe(0);
    expect(acc.totalAllocated).toBe(3000);
  });

  it('tracks payoff goal debt balance without capping at targetAmount=0', async () => {
    mockAccounts.push({
      id: 'acc_cc',
      userId: 'user_1',
      name: 'Sapphire Reserve',
      type: 'credit',
      balance: '-3500.00',
    });

    mockGoals.push({
      id: 'goal_payoff',
      userId: 'user_1',
      name: 'Pay off card',
      type: 'payoff',
      linkedAccountId: 'acc_cc',
      targetAmount: '0',
      initialAmount: '5000',
      percentage: '100',
      reserve: '0',
      sortOrder: 1,
      status: 'active',
    });

    const res = await computeGoalAllocations('user_1');
    expect(res.accounts[0].goals[0].allocatedAmount).toBe(3500);
    expect(res.accounts[0].isOverallocated).toBe(false);
  });
});

describe('Goal Allocation & Projection Financial Soundness Fixes (Review F08)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-20T12:00:00Z'));
    mockGoals.length = 0;
    mockAccounts.length = 0;
    mockSnapshots.length = 0;
    mockHistory.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('F08-8: calcGoalProgress & Utilities', () => {
    it('clamps negative current balances/amounts to 0%', () => {
      expect(calcGoalProgress(1000, -250)).toBe(0);
      expect(calcGoalProgress(5000, -100)).toBe(0);
    });

    it('clamps amounts exceeding target to 100%', () => {
      expect(calcGoalProgress(1000, 1500)).toBe(100);
      expect(calcGoalProgress(2000, 2500)).toBe(100);
    });

    it('calculates exact progress percentage for normal values', () => {
      expect(calcGoalProgress(1000, 250)).toBe(25);
      expect(calcGoalProgress(1000, 500)).toBe(50);
      expect(calcGoalProgress(1000, 750)).toBe(75);
    });

    it('returns 0% for zero or invalid target amounts', () => {
      expect(calcGoalProgress(0, 500)).toBe(0);
      expect(calcGoalProgress(-100, 500)).toBe(0);
      expect(calcGoalProgress('invalid', 500)).toBe(0);
    });

    it('formats YYYY-MM and YYYY-MM-DD in UTC without timezone off-by-one shifts', () => {
      expect(formatMonthYearUTC('2027-06', 'long')).toBe('June 2027');
      expect(formatMonthYearUTC('2027-06', 'short')).toBe('Jun 2027');
      expect(formatDate('2027-06-01')).toBe('Jun 1, 2027');
    });

    it('adds months with pure integer math without skipping February', () => {
      expect(addMonthsYM(2026, 1, 1)).toBe('2026-02');
      expect(addMonthsYM(2026, 12, 1)).toBe('2027-01');
    });

    it('caps calcMonthlySavings at remaining when <= 30 days remain', () => {
      expect(calcMonthlySavings(1000, 5)).toBe(1000);
      expect(calcMonthlySavings(1000, 30)).toBe(1000);
      expect(calcMonthlySavings(1000, 61)).toBeGreaterThan(400);
      expect(calcMonthlySavings(1000, 61)).toBeLessThan(600);
    });
  });

  describe('F08-2: Multi-Account Reserve Deduplication', () => {
    it('deducts reserve once per account rather than summing across goals', async () => {
      mockAccounts.push({
        id: 'acc_1',
        userId: 'user_1',
        name: 'Checking',
        type: 'checking',
        balance: '5000.00',
      });

      mockGoals.push(
        {
          id: 'goal_1',
          userId: 'user_1',
          name: 'Emergency Fund',
          type: 'savings',
          linkedAccountId: 'acc_1',
          targetAmount: '2000',
          percentage: '100',
          reserve: '1000',
          sortOrder: 1,
          status: 'active',
        },
        {
          id: 'goal_2',
          userId: 'user_1',
          name: 'Vacation',
          type: 'savings',
          linkedAccountId: 'acc_1',
          targetAmount: '2000',
          percentage: '100',
          reserve: '1000',
          sortOrder: 2,
          status: 'active',
        },
        {
          id: 'goal_3',
          userId: 'user_1',
          name: 'Gadgets',
          type: 'savings',
          linkedAccountId: 'acc_1',
          targetAmount: '2000',
          percentage: '100',
          reserve: '1000',
          sortOrder: 3,
          status: 'active',
        }
      );

      const res = await computeGoalAllocations('user_1');
      const acc = res.accounts[0];

      expect(acc.goals[0].allocatedAmount).toBe(2000);
      expect(acc.goals[1].allocatedAmount).toBe(2000);
      expect(acc.goals[2].allocatedAmount).toBe(0);
      expect(acc.totalAllocated).toBe(4000);
      expect(acc.remaining).toBe(0);
    });
  });

  describe('F08-1: Completed Goal Fund Release Integrity (No Phantom Money)', () => {
    it('never produces totalAllocated greater than physical accountBalance when completed goals exist', async () => {
      mockAccounts.push({
        id: 'acc_1',
        userId: 'user_1',
        name: 'Savings',
        type: 'savings',
        balance: '10000.00',
      });

      mockGoals.push(
        {
          id: 'goal_completed',
          userId: 'user_1',
          name: 'Old Completed Goal',
          type: 'savings',
          linkedAccountId: 'acc_1',
          targetAmount: '4000',
          allocatedAmount: '4000',
          percentage: '100',
          reserve: '0',
          sortOrder: 1,
          status: 'completed',
        },
        {
          id: 'goal_active_1',
          userId: 'user_1',
          name: 'Active Goal 1',
          type: 'savings',
          linkedAccountId: 'acc_1',
          targetAmount: '8000',
          percentage: '50',
          reserve: '0',
          sortOrder: 2,
          status: 'active',
        },
        {
          id: 'goal_active_2',
          userId: 'user_1',
          name: 'Active Goal 2',
          type: 'savings',
          linkedAccountId: 'acc_1',
          targetAmount: '8000',
          percentage: '60',
          reserve: '0',
          sortOrder: 3,
          status: 'active',
        }
      );

      const res = await computeGoalAllocations('user_1');
      const acc = res.accounts[0];

      expect(acc.totalAllocated).toBeLessThanOrEqual(10000);
      expect(acc.goals[0].allocatedAmount).toBe(5000);
      expect(acc.goals[1].allocatedAmount).toBe(5000);
      expect(acc.totalAllocated).toBe(10000);
    });
  });

  describe('F08-3: Pre-Funded Goals in Projections', () => {
    it('deducts pre-funded goal targets before projecting downstream active goals', async () => {
      mockAccounts.push({
        id: 'acc_1',
        userId: 'user_1',
        name: 'HYSA',
        type: 'savings',
        balance: '10000.00',
      });

      mockGoals.push(
        {
          id: 'goal_prefunded',
          userId: 'user_1',
          name: 'Fully Funded Goal',
          type: 'savings',
          linkedAccountId: 'acc_1',
          targetAmount: '8000',
          allocatedAmount: '8000',
          percentage: '100',
          reserve: '0',
          sortOrder: 1,
          status: 'active',
        },
        {
          id: 'goal_active',
          userId: 'user_1',
          name: 'Active Goal',
          type: 'savings',
          linkedAccountId: 'acc_1',
          targetAmount: '5000',
          allocatedAmount: '2000',
          percentage: '100',
          reserve: '0',
          sortOrder: 2,
          status: 'active',
        }
      );

      const res = await computeGoalProjections('user_1', {
        monthlyInflow: 1000,
        projectionMonths: 24,
      });

      const acc = res.accounts[0];
      const activeGoal = acc.goals.find((g) => g.goalId === 'goal_active')!;

      expect(activeGoal.monthsToFund).toBe(3);
      expect(activeGoal.willFund).toBe(true);
    });
  });

  describe('F08-4: Lookback Months Inflow Customization', () => {
    it('respects lookbackMonths parameter for historical snapshot window', async () => {
      mockSnapshots.push(
        { balance: '1000', snapshotDate: '2026-05-20' },
        { balance: '1600', snapshotDate: '2026-08-05' }
      );

      const defaultInflow = await calculateMonthlyInflow('acc_1', 'user_1', 2);
      expect(defaultInflow).toBe(0);

      const fourMonthInflow = await calculateMonthlyInflow('acc_1', 'user_1', 4);
      expect(fourMonthInflow).toBeGreaterThan(200);
      expect(fourMonthInflow).toBeLessThan(300);
    });
  });

  describe('F08-7: Snapshot Allocations History Encryption & Deduplication', () => {
    it('encrypts goal allocation history records on snapshot and deduplicates same-day snapshots', async () => {
      mockAccounts.push({
        id: 'acc_1',
        userId: 'user_1',
        name: 'Checking',
        type: 'checking',
        balance: '5000.00',
      });

      mockGoals.push({
        id: 'goal_1',
        userId: 'user_1',
        name: 'Emergency Fund',
        type: 'savings',
        linkedAccountId: 'acc_1',
        targetAmount: '3000',
        percentage: '100',
        reserve: '0',
        sortOrder: 1,
        status: 'active',
      });

      await snapshotAllocationsToHistory('user_1');
      await snapshotAllocationsToHistory('user_1');
      expect(mockHistory.length).toBe(1);

      const history = await getGoalAllocationHistory('goal_1', 'user_1');
      expect(history.length).toBe(1);
      expect(history[0].allocatedAmount).toBe('3000.00');
    });
  });
});
