import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ENCRYPTED_FIELDS, encryptRow, decryptRow } from '@/lib/crypto';
import { isFireEligibleAccount } from '@/lib/utils/account-scope';
import { syncPlanAccountsWithLiveFinances } from '@/lib/services/plan-auto-populator';

const mockDbState = {
  accounts: [] as any[],
  planAccounts: [] as any[],
  insertedPlanAccounts: [] as any[],
  updatedPlanAccounts: [] as Array<{ id: string; values: any }>,
  insertedPlanSettings: [] as any[],
};

vi.mock('@/lib/db', () => ({
  getDb: () => ({
    select: () => ({
      from: (table: any) => ({
        where: () => {
          const tableName = table[Symbol.for('drizzle:Name')] || '';
          const rows =
            tableName === 'accounts'
              ? mockDbState.accounts
              : tableName === 'plan_accounts'
                ? mockDbState.planAccounts
                : [];
          const res: any = Promise.resolve(rows);
          res.limit = (n: number) => Promise.resolve(rows.slice(0, n));
          return res;
        },
      }),
    }),
    insert: (table: any) => ({
      values: (vals: any) => {
        const tableName = table[Symbol.for('drizzle:Name')] || '';
        if (tableName === 'plan_accounts') {
          mockDbState.insertedPlanAccounts.push(vals);
          return {
            returning: async () => [{ id: `new-pa-${mockDbState.insertedPlanAccounts.length}`, ...vals }],
          };
        }
        if (tableName === 'plan_settings') {
          mockDbState.insertedPlanSettings.push(vals);
          return {
            onConflictDoNothing: async () => [],
          };
        }
        return {
          returning: async () => [vals],
          onConflictDoNothing: async () => [],
        };
      },
    }),
    update: (table: any) => ({
      set: (vals: any) => ({
        where: async () => {
          const tableName = table[Symbol.for('drizzle:Name')] || '';
          if (tableName === 'plan_accounts') {
            mockDbState.updatedPlanAccounts.push({ id: vals.id, values: vals });
          }
          return [];
        },
      }),
    }),
  }),
}));

describe('FIRE plan settings encryption, account eligibility & live sync', () => {
  const dek = new Uint8Array(32).fill(7);

  beforeEach(() => {
    mockDbState.accounts = [];
    mockDbState.planAccounts = [];
    mockDbState.insertedPlanAccounts = [];
    mockDbState.updatedPlanAccounts = [];
    mockDbState.insertedPlanSettings = [];
  });

  it('does not encrypt boolean enableAmt in plan_settings', async () => {
    expect(ENCRYPTED_FIELDS.plan_settings).not.toContain('enableAmt');

    const encrypted = await encryptRow(
      'plan_settings',
      {
        fixedInflationRate: '3.0',
        enableAmt: false,
      },
      dek,
    );

    expect(encrypted.enableAmt).toBe(false);
    expect(typeof encrypted.enableAmt).toBe('boolean');
    expect(encrypted.fixedInflationRate).not.toBe('3.0');

    const decrypted = await decryptRow('plan_settings', encrypted, dek);
    expect(decrypted.enableAmt).toBe(false);
    expect(decrypted.fixedInflationRate).toBe('3.0');
  });

  it('recognizes stock_option, equity, and investable accounts even when name contains land/credit', () => {
    expect(isFireEligibleAccount({ type: 'stock_option', name: 'Acme Equity' })).toBe(true);
    expect(isFireEligibleAccount({ type: 'equity', name: 'RSU Grant' })).toBe(true);
    expect(isFireEligibleAccount({ type: 'investment', name: 'Highland Brokerage' })).toBe(true);
    expect(isFireEligibleAccount({ type: 'brokerage', name: 'Credit Union Brokerage' })).toBe(true);
    expect(isFireEligibleAccount({ type: '401k', name: 'Employer 401k' })).toBe(true);
    expect(isFireEligibleAccount({ type: 'rothira', name: 'Vanguard Roth IRA' })).toBe(true);
    expect(isFireEligibleAccount({ type: 'hsa', name: 'Fidelity HSA' })).toBe(true);
    expect(isFireEligibleAccount({ type: 'health', name: 'Health Savings' })).toBe(true);

    expect(isFireEligibleAccount({ type: 'checking', name: 'Main Checking' })).toBe(false);
    expect(isFireEligibleAccount({ type: 'credit', name: 'Sapphire Card' })).toBe(false);
    expect(isFireEligibleAccount({ type: 'mortgage', name: 'Home Mortgage' })).toBe(false);
    expect(isFireEligibleAccount({ type: 'loan', name: 'Auto Loan' })).toBe(false);
    expect(isFireEligibleAccount({ type: 'realestate', name: 'Primary Home' })).toBe(false);
    expect(isFireEligibleAccount({ type: 'vehicle', name: 'Car' })).toBe(false);
    expect(isFireEligibleAccount({ type: 'hsachecking', name: 'HSA Cash' })).toBe(false);
  });

  it('syncs new stock_option/investment accounts and updates balances while preserving contribution config', async () => {
    mockDbState.accounts = [
      {
        id: 'live-401k',
        name: 'Workplace 401k',
        type: '401k',
        balance: '150000',
        isHidden: false,
        isExcludedFromNetWorth: false,
      },
      {
        id: 'live-equity',
        name: 'Startup Equity',
        type: 'stock_option',
        balance: '45000',
        isHidden: false,
        isExcludedFromNetWorth: false,
      },
      {
        id: 'live-checking',
        name: 'Daily Checking',
        type: 'checking',
        balance: '8000',
        isHidden: false,
        isExcludedFromNetWorth: false,
      },
    ];

    mockDbState.planAccounts = [
      {
        id: 'pa-401k',
        name: 'Workplace 401k',
        type: 'traditional_401k',
        balance: '120000',
        costBasis: '100000',
        isIncluded: true,
        contributionMode: 'percentage',
        contributionValue: '10.0',
        companyMatchRate: '1.0',
        companyMatchLimit: '5.0',
        isSurplusDestination: false,
      },
    ];

    const result = await syncPlanAccountsWithLiveFinances('plan-1', 'user-1', dek, {
      addAllNew: true,
      updateBalances: true,
    });

    expect(result.updatedCount).toBe(1);
    expect(result.addedCount).toBe(1);
    expect(mockDbState.updatedPlanAccounts).toHaveLength(1);

    const updatedDec = await decryptRow('plan_accounts', mockDbState.updatedPlanAccounts[0].values, dek);
    expect(updatedDec.balance).toBe('150000');
    expect(updatedDec.costBasis).toBe('100000');
    expect(updatedDec.contributionMode).toBe('percentage');
    expect(updatedDec.contributionValue).toBe('10.0');
    expect(updatedDec.companyMatchRate).toBe('1.0');

    expect(mockDbState.insertedPlanAccounts).toHaveLength(1);
    const addedDec = await decryptRow('plan_accounts', mockDbState.insertedPlanAccounts[0], dek);
    expect(addedDec.name).toBe('Startup Equity');
    expect(addedDec.type).toBe('stock_option');
    expect(addedDec.balance).toBe('45000');
  });
});
