// @vitest-environment jsdom
import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MilestonesProjections } from '@/components/goals/milestones-projections';
import { GoalInflowProvider } from '@/components/goals/goal-inflow-context';
import type { ProjectionsResult } from '@/lib/types/goal';

const mockProjectionResult: ProjectionsResult = {
  totalMonthlyInflow: 2500,
  lookbackMonths: 3,
  projectionMonths: 120,
  accounts: [
    {
      accountId: 'acc_quiver',
      accountName: 'Quiver Savings',
      accountBalance: 12500,
      monthlyInflow: 1500,
      calculatedMonthlyInflow: 1500,
      inflowSource: 'snapshots',
      allFundedBy: '2027-04',
      totalTarget: 20000,
      totalCurrent: 12500,
      goals: [
        {
          goalId: 'g_camper',
          goalName: 'Tacoma Camper Shell',
          type: 'savings',
          linkedAccountId: 'acc_quiver',
          accountName: 'Quiver Savings',
          targetAmount: 15000,
          allocatedAmount: 12500,
          initialAmount: 0,
          percentage: 100,
          reserve: 1000,
          sortOrder: 1,
          targetDate: '2027-06-01',
          spendOnCompletion: true,
          expectedAnnualReturn: 0,
          monthlyContribution: 0,
          projectedFundDate: '2027-02',
          fundingStartMonth: 0,
          monthsToFund: 2,
          dependsOnGoalId: null,
          isFunded: false,
          willFund: true,
        },
        {
          goalId: 'g_surf',
          goalName: 'New Longboard',
          type: 'savings',
          linkedAccountId: 'acc_quiver',
          accountName: 'Quiver Savings',
          targetAmount: 3000,
          allocatedAmount: 0,
          initialAmount: 0,
          percentage: 100,
          reserve: 1000,
          sortOrder: 2,
          targetDate: '2027-03-01',
          spendOnCompletion: true,
          expectedAnnualReturn: 0,
          monthlyContribution: 0,
          projectedFundDate: '2027-04',
          fundingStartMonth: 2,
          monthsToFund: 4,
          dependsOnGoalId: 'g_camper',
          isFunded: false,
          willFund: true,
        },
      ],
      points: [
        {
          month: 0,
          date: '2026-12',
          accountBalance: 12500,
          totalAllocated: 11500,
          goalAllocations: { g_camper: 11500, g_surf: 0 },
          goalFunding: [],
          fundingDetails: [],
          reserveFloor: 1000,
          spendOutflow: 0,
          postSpendBalance: 12500,
          availableAfterFunding: 12500,
        },
        {
          month: 2,
          date: '2027-02',
          accountBalance: 16000,
          totalAllocated: 15000,
          goalAllocations: { g_camper: 15000, g_surf: 0 },
          goalFunding: ['Tacoma Camper Shell'],
          fundingDetails: [
            {
              goalId: 'g_camper',
              goalName: 'Tacoma Camper Shell',
              targetAmount: 15000,
              monthsToFund: 2,
              spendOnCompletion: true,
            },
          ],
          reserveFloor: 1000,
          spendOutflow: 15000,
          postSpendBalance: 1000,
          availableAfterFunding: 1000,
        },
        {
          month: 4,
          date: '2027-04',
          accountBalance: 4000,
          totalAllocated: 3000,
          goalAllocations: { g_surf: 3000 },
          goalFunding: ['New Longboard'],
          fundingDetails: [
            {
              goalId: 'g_surf',
              goalName: 'New Longboard',
              targetAmount: 3000,
              monthsToFund: 4,
              spendOnCompletion: true,
            },
          ],
          reserveFloor: 1000,
          spendOutflow: 3000,
          postSpendBalance: 1000,
          availableAfterFunding: 1000,
        },
      ],
    },
    {
      accountId: 'acc_ef',
      accountName: 'Emergency HYSA',
      accountBalance: 45000,
      monthlyInflow: 0,
      calculatedMonthlyInflow: 0,
      inflowSource: 'snapshots',
      allFundedBy: '2026-12',
      totalTarget: 45000,
      totalCurrent: 45000,
      goals: [
        {
          goalId: 'g_ef',
          goalName: '6-Month Emergency Reserve',
          type: 'savings',
          linkedAccountId: 'acc_ef',
          accountName: 'Emergency HYSA',
          targetAmount: 45000,
          allocatedAmount: 45000,
          initialAmount: 0,
          percentage: 100,
          reserve: 0,
          sortOrder: 3,
          targetDate: '2025-12-31',
          spendOnCompletion: false,
          expectedAnnualReturn: 0,
          monthlyContribution: 0,
          projectedFundDate: '2026-12',
          fundingStartMonth: 0,
          monthsToFund: 0,
          isFunded: true,
          willFund: true,
        },
      ],
      points: [
        {
          month: 0,
          date: '2026-12',
          accountBalance: 45000,
          totalAllocated: 45000,
          goalAllocations: { g_ef: 45000 },
          goalFunding: ['6-Month Emergency Reserve'],
          fundingDetails: [
            {
              goalId: 'g_ef',
              goalName: '6-Month Emergency Reserve',
              targetAmount: 45000,
              monthsToFund: 0,
              spendOnCompletion: false,
            },
          ],
          reserveFloor: 0,
          spendOutflow: 0,
          postSpendBalance: 45000,
          availableAfterFunding: 0,
        },
      ],
    },
    {
      accountId: 'acc_brok',
      accountName: 'Brokerage',
      accountBalance: 265400,
      monthlyInflow: 1000,
      calculatedMonthlyInflow: 1000,
      inflowSource: 'snapshots',
      allFundedBy: null,
      totalTarget: 500000,
      totalCurrent: 265400,
      goals: [
        {
          goalId: 'g_fire',
          goalName: 'FIRE Bridge Fund',
          type: 'investment',
          linkedAccountId: 'acc_brok',
          accountName: 'Brokerage',
          targetAmount: 500000,
          allocatedAmount: 265400,
          initialAmount: 0,
          percentage: 100,
          reserve: 0,
          sortOrder: 4,
          targetDate: '2046-06-01',
          spendOnCompletion: false,
          expectedAnnualReturn: 7,
          monthlyContribution: 0,
          projectedFundDate: null,
          fundingStartMonth: 0,
          monthsToFund: null,
          isFunded: false,
          willFund: false,
        },
      ],
      points: [
        {
          month: 0,
          date: '2026-12',
          accountBalance: 265400,
          totalAllocated: 265400,
          goalAllocations: { g_fire: 265400 },
          goalFunding: [],
          fundingDetails: [],
          reserveFloor: 0,
          spendOutflow: 0,
          postSpendBalance: 265400,
          availableAfterFunding: 0,
        },
      ],
    },
  ],
  unlinkedGoals: [],
  completedGoals: [
    {
      goalId: 'g_surf_quiver',
      goalName: 'Custom Surfboard Quiver',
      type: 'savings',
      linkedAccountId: 'acc_quiver',
      accountName: 'Quiver Savings',
      targetAmount: 2500,
      allocatedAmount: 2500,
      initialAmount: 0,
      percentage: 100,
      reserve: 0,
      sortOrder: 0,
      targetDate: '2026-06-01',
      spendOnCompletion: true,
      expectedAnnualReturn: 0,
      monthlyContribution: 0,
      projectedFundDate: '2026-06',
      fundingStartMonth: -6,
      monthsToFund: -6,
      dependsOnGoalId: null,
      isFunded: true,
      willFund: true,
      status: 'completed',
      achievedDate: '2026-06',
    },
  ],
};

vi.mock('@/lib/queries/goals', () => ({
  useGoalProjectionsQuery: () => ({
    data: mockProjectionResult,
    isLoading: false,
    isFetching: false,
    error: null,
  }),
}));

vi.mock('recharts', async () => {
  const ReactActual = await import('react');
  const Box = ({ children }: { children?: React.ReactNode }) => (
    <div data-testid="recharts-mock">{children}</div>
  );
  return {
    ResponsiveContainer: Box,
    ComposedChart: Box,
    Area: () => null,
    Line: () => null,
    XAxis: () => null,
    YAxis: () => null,
    CartesianGrid: () => null,
    ReferenceLine: () => null,
    ReferenceDot: () => null,
    Tooltip: () => null,
  };
});

function renderTimeline() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <GoalInflowProvider>
        <MilestonesProjections />
      </GoalInflowProvider>
    </QueryClientProvider>
  );
}

describe('MilestonesProjections Hybrid Gantt & Account Cashflow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders clean hybrid Gantt rows, status pills, and waterfall group headers', () => {
    renderTimeline();

    // Goal titles & status pills (completed + active)
    expect(screen.getAllByText('Custom Surfboard Quiver').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Tacoma Camper Shell').length).toBeGreaterThan(0);
    expect(screen.getAllByText('New Longboard').length).toBeGreaterThan(0);
    expect(screen.getAllByText('6-Month Emergency Reserve').length).toBeGreaterThan(0);
    expect(screen.getAllByText('FIRE Bridge Fund').length).toBeGreaterThan(0);

    // Status pills: Achieved, 4mo early, 1mo behind, Funded, 10+ yrs
    expect(screen.getAllByText('Achieved').length).toBeGreaterThan(0);
    expect(screen.getAllByText('4mo early').length).toBeGreaterThan(0);
    expect(screen.getAllByText('1mo behind').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Funded').length).toBeGreaterThan(0);
    expect(screen.getAllByText('10+ yrs').length).toBeGreaterThan(0);

    // Past dates and Today render on the single-row axis
    expect(screen.getByText('Today')).toBeTruthy();
    expect(screen.getAllByText("Jun '26").length).toBeGreaterThan(0);

    // Multi-goal waterfall priority header is present ONLY on multi-active-goal account
    expect(screen.getAllByText(/Waterfall priority/i).length).toBe(1);

    // Unified Gantt bars (1 completed + 4 active) & cross-row dependency arrows render
    expect(screen.getAllByTestId('gantt-bar').length).toBe(5);
    expect(screen.getAllByTestId('gantt-dependency-arrow').length).toBe(1);
    expect(screen.getAllByText(/After: Tacoma Camper Shell/i).length).toBeGreaterThan(0);

    // Removed clutter above and below the Gantt chart
    expect(screen.queryByText('Roadmap Goals')).toBeNull();
    expect(screen.queryByText('Current Progress')).toBeNull();
    expect(screen.queryByText('Final Completion')).toBeNull();
    expect(screen.queryByText('Monthly Savings')).toBeNull();
    expect(screen.queryByText('Spends on completion')).toBeNull();
    expect(screen.queryByText('Stays earmarked')).toBeNull();
    expect(screen.queryByText(/Some goals may not be fully funded/i)).toBeNull();

    // Future-funded goals must NEVER be labeled "Funded now" or claim all goals are currently funded
    expect(screen.queryByText('Funded now')).toBeNull();
    expect(screen.queryByText('All active goals are currently funded')).toBeNull();
  });

  it('switches Gantt horizon presets (Auto, 1Y, 3Y, 5Y, 10Y) and renders single-row date axis', () => {
    renderTimeline();

    const horizonGroup = screen.getByLabelText('Gantt timeline horizon');
    expect(horizonGroup).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '1Y' }));
    expect(screen.getByRole('button', { name: '1Y' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('Today')).toBeTruthy();
    expect(screen.getAllByText("Dec '25").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: '10Y' }));
    expect(screen.getByRole('button', { name: '10Y' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('Today')).toBeTruthy();
    expect(screen.getByText('2028')).toBeTruthy();
    // Single-row axis: no separate duplicate year band label for 2026 alongside Today
    expect(screen.queryByText('2026')).toBeNull();
    // Long horizon uses clean 4-digit year labels instead of month+year ticks
    expect(screen.queryByText(/Dec '28/)).toBeNull();
  });

  it('switches to Account Cashflow view and renders chart with Monthly Inflow panel without KPI or milestone strips', () => {
    renderTimeline();

    fireEvent.click(screen.getByRole('button', { name: 'Account Cashflow' }));

    // Chart + compact legend render
    expect(screen.getAllByTestId('recharts-mock').length).toBeGreaterThan(0);
    expect(screen.getByText('Projected balance')).toBeTruthy();
    expect(screen.getByText('Safety reserve')).toBeTruthy();
    expect(screen.getByText('Spend event')).toBeTruthy();

    // Monthly Inflow panel renders below the chart with balance and editable inflow
    expect(screen.getByText('Monthly Inflow')).toBeTruthy();
    expect(screen.getAllByText('$12,500').length).toBeGreaterThan(0);
    const inflowInput = screen.getByLabelText('Monthly inflow for Quiver Savings') as HTMLInputElement;
    expect(inflowInput.value).toBe('1500');

    // Removed 4-KPI Summary Strip and Milestone Chips Strip
    expect(screen.queryByText('Current Balance')).toBeNull();
    expect(screen.queryByText('Safety Reserve')).toBeNull();
    expect(screen.queryByText('Projected Spend')).toBeNull();
    expect(screen.queryByText('-$18,000 (2)')).toBeNull();
    expect(screen.queryByText(/Spends -\$15,000/)).toBeNull();
  });
});
