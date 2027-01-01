import { describe, it, expect, vi, beforeEach } from 'vitest';
import { GET, POST, PATCH } from '@/app/api/financial-goals/route';
import { NextRequest } from 'next/server';
import { standardSession, unauthed } from './mocks/session';
import { getTableName } from 'drizzle-orm';

const mockGoals: any[] = [];
const mockAccounts: any[] = [];
let lastUpdatedSet: any = null;
let authFn = standardSession();

vi.mock('@/lib/auth', () => ({
  auth: () => authFn(),
}));

vi.mock('@/lib/crypto-context', () => ({
  getSessionDEK: vi.fn().mockResolvedValue(new Uint8Array(32)),
}));

vi.mock('@/lib/crypto', () => ({
  decryptRows: vi.fn((_table, rows) => Promise.resolve(rows.map((r: any) => ({ ...r })))),
  decryptRow: vi.fn((_table, row) => Promise.resolve({ ...row })),
  decryptField: vi.fn((val) => Promise.resolve(String(val ?? ''))),
  encryptRow: vi.fn((_table, data) => Promise.resolve(data)),
  encryptField: vi.fn((val) => Promise.resolve(String(val ?? ''))),
}));

vi.mock('@/lib/services/goal-allocation', () => ({
  computeGoalAllocations: vi.fn().mockResolvedValue({ accounts: [], totalAllocated: 0 }),
  findSharedAccounts: vi.fn().mockResolvedValue(new Map()),
  getGoalAllocation: vi.fn().mockResolvedValue(null),
  updateGoalAllocations: vi.fn().mockResolvedValue(undefined),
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
        leftJoin: vi.fn(() => chain),
        innerJoin: vi.fn(() => chain),
        limit: vi.fn(() => chain),
        insert: vi.fn(() => ({
          values: vi.fn((val: any) => ({
            returning: () => Promise.resolve([{ id: 'goal_created_1', ...val }]),
            then: (resolve: (v: any) => any) => Promise.resolve([{ id: 'goal_created_1', ...val }]).then(resolve),
          })),
        })),
        update: vi.fn(() => ({
          set: vi.fn((val: any) => {
            lastUpdatedSet = val;
            return {
              where: vi.fn(() => ({
                returning: () => Promise.resolve([{ ...mockGoals[0], ...val }]),
              })),
            };
          }),
        })),
        delete: vi.fn(() => ({
          where: vi.fn(() => Promise.resolve([])),
        })),
        then: (resolve: (v: any) => any) => {
          const name = getTableName(currentTable) || '';
          if (name === 'accounts') {
            return Promise.resolve(mockAccounts).then(resolve);
          }
          if (name === 'goal_tags') {
            return Promise.resolve([]).then(resolve);
          }
          if (mockGoals.length > 0 && currentTable && name === 'financial_goals') {
            // Return both raw rows and joined shape safely depending on caller
            return Promise.resolve(
              mockGoals.map((g) => ({
                ...g,
                goal: g,
                category: { id: 'cat_1', name: 'Savings', color: '#10b981' },
              }))
            ).then(resolve);
          }
          return Promise.resolve([]).then(resolve);
        },
      };
      return chain;
    };
    return createChain();
  },
}));

describe('API Route: /api/financial-goals', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGoals.length = 0;
    mockAccounts.length = 0;
    lastUpdatedSet = null;
    authFn = standardSession();
  });

  describe('GET /api/financial-goals', () => {
    it('returns 401 unauthorized when unauthenticated', async () => {
      authFn = unauthed();
      const req = new NextRequest('http://localhost:3000/api/financial-goals');
      const res = await GET(req);
      expect(res.status).toBe(401);
    });

    it('returns list of user goals with categories', async () => {
      mockGoals.push({
        id: 'goal_1',
        userId: 'test-user-id',
        name: 'Emergency Fund',
        targetAmount: '10000.00',
        currentAmount: '0.00',
        sortOrder: 1,
        status: 'active',
      });

      const req = new NextRequest('http://localhost:3000/api/financial-goals');
      const res = await GET(req);
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(Array.isArray(json)).toBe(true);
      expect(json.length).toBe(1);
      expect(json[0].name).toBe('Emergency Fund');
    });

    it('preserves persisted allocatedAmount and accountName on completed linked goals', async () => {
      mockAccounts.push({
        id: 'acc_1',
        userId: 'test-user-id',
        name: 'Quiver Savings',
        balance: '15000.00',
      });

      mockGoals.push({
        id: 'goal_done',
        userId: 'test-user-id',
        name: 'Surfboard Quiver',
        type: 'savings',
        targetAmount: '2500.00',
        currentAmount: '0.00',
        allocatedAmount: '2500.00',
        linkedAccountId: 'acc_1',
        sortOrder: 1,
        status: 'completed',
      });

      const req = new NextRequest('http://localhost:3000/api/financial-goals?status=completed');
      const res = await GET(req);
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json[0].allocatedAmount).toBe(2500);
      expect(json[0].accountName).toBe('Quiver Savings');
    });
  });

  describe('POST /api/financial-goals', () => {
    it('creates a new goal and returns 201', async () => {
      const payload = {
        name: 'New House Downpayment',
        type: 'savings',
        targetAmount: 50000,
        linkedAccountId: 'a1b2c3d4-e5f6-7a8b-9c0d-1e2f3a4b5c6d',
        percentage: 100,
        reserve: 0,
      };

      const req = new NextRequest('http://localhost:3000/api/financial-goals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const res = await POST(req);
      expect(res.status).toBe(201);
      const json = await res.json();
      expect(json.id).toBe('goal_created_1');
    });

    it('accepts targetAmount = 0 for payoff goals', async () => {
      const payload = {
        name: 'Pay Off Credit Card',
        type: 'payoff',
        targetAmount: 0,
        currentAmount: 2500,
        initialAmount: 4000,
        monthlyContribution: 400,
      };

      const req = new NextRequest('http://localhost:3000/api/financial-goals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const res = await POST(req);
      expect(res.status).toBe(201);
      const json = await res.json();
      expect(json.targetAmount).toBe('0.00');
      expect(json.monthlyContribution).toBe('400.00');
    });
  });

  describe('PATCH /api/financial-goals', () => {
    it('persists type, spendOnCompletion, expectedAnnualReturn, and monthlyContribution', async () => {
      mockGoals.push({
        id: 'goal_1',
        userId: 'test-user-id',
        name: 'Bridge Fund',
        type: 'savings',
        targetAmount: '10000.00',
        currentAmount: '1000.00',
        linkedAccountId: null,
        status: 'active',
      });

      const req = new NextRequest('http://localhost:3000/api/financial-goals', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'goal_1',
          type: 'investment',
          spendOnCompletion: false,
          expectedAnnualReturn: 7.5,
          monthlyContribution: 500,
        }),
      });

      const res = await PATCH(req);
      expect(res.status).toBe(200);
      expect(lastUpdatedSet.type).toBe('investment');
      expect(lastUpdatedSet.spendOnCompletion).toBe(false);
      expect(lastUpdatedSet.expectedAnnualReturn).toBe('7.5');
      expect(lastUpdatedSet.monthlyContribution).toBe('500.00');
    });

    it('marks a linked goal completed and persists allocatedAmount and currentAmount', async () => {
      const { getGoalAllocation } = await import('@/lib/services/goal-allocation');
      vi.mocked(getGoalAllocation).mockResolvedValueOnce({
        goalId: 'goal_linked',
        goalName: 'Tacoma Camper Shell',
        type: 'savings',
        linkedAccountId: 'acc_quiver',
        accountName: 'Quiver Savings',
        accountBalance: 12500,
        percentage: 100,
        reserve: 0,
        targetAmount: 15000,
        desiredAllocation: 12500,
        allocatedAmount: 12500,
        remainingOnAccount: 0,
        isUnderfunded: false,
        sortOrder: 1,
        status: 'active',
      });

      mockGoals.push({
        id: 'goal_linked',
        userId: 'test-user-id',
        name: 'Tacoma Camper Shell',
        type: 'savings',
        targetAmount: '15000.00',
        currentAmount: '10000.00',
        allocatedAmount: '10000.00',
        linkedAccountId: 'acc_quiver',
        status: 'active',
      });

      const req = new NextRequest('http://localhost:3000/api/financial-goals', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'goal_linked',
          status: 'completed',
        }),
      });

      const res = await PATCH(req);
      expect(res.status).toBe(200);
      expect(lastUpdatedSet.status).toBe('completed');
      expect(lastUpdatedSet.allocatedAmount).toBe('12500.00');
      expect(lastUpdatedSet.currentAmount).toBe('12500.00');
    });
  });
});
