// @vitest-environment jsdom
import React from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import GoalsPage from '@/app/goals/page';
import { GoalsList } from '@/components/goals/goals-list';

const mockReplace = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: mockReplace,
  }),
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

vi.mock('@/lib/hooks/use-chart-visibility', () => ({
  useChartVisibility: () => ({ isVisible: () => true }),
}));

vi.mock('@/components/page-header', () => ({
  PageHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
}));

vi.mock('@/components/page-content', () => ({
  default: ({ children }: { children: React.ReactNode }) => <main>{children}</main>,
}));

vi.mock('@/components/mobile-subnav-context', () => ({
  useMobileSubNav: () => ({ registerSubNav: () => () => {} }),
}));

vi.mock('@/components/goals/milestones-projections', () => ({
  MilestonesProjections: () => <div data-testid="milestones-projections" />,
}));

vi.mock('@/components/goals/goals-side-panel', () => ({
  GoalsSidePanel: () => <div data-testid="goals-side-panel" />,
}));

vi.mock('@/components/goals/goal-form-drawer', () => ({
  GoalFormDialog: () => null,
}));

vi.mock('@/lib/queries/goals', () => ({
  useGoalsQuery: () => ({
    data: [
      {
        id: 'goal_1',
        name: 'Emergency Fund',
        type: 'savings',
        targetAmount: '10000',
        currentAmount: '4000',
        allocatedAmount: 4000,
        status: 'active',
        linkedAccountId: null,
        percentage: '100',
        reserve: '0',
        sortOrder: 0,
      },
      {
        id: 'goal_2',
        name: 'Old Vacation',
        type: 'savings',
        targetAmount: '2000',
        currentAmount: '2000',
        allocatedAmount: 2000,
        status: 'completed',
        linkedAccountId: null,
        percentage: '100',
        reserve: '0',
        sortOrder: 1,
      },
    ],
    isLoading: false,
    error: null,
    refetch: vi.fn(),
  }),
  useGoalProjectionsQuery: () => ({
    data: {
      accounts: [],
      unlinkedGoals: [],
      totalMonthlyInflow: 0,
      lookbackMonths: 3,
      projectionMonths: 120,
    },
    isLoading: false,
    error: null,
  }),
  useGoalHistoryQuery: () => ({ data: { history: [] }, isLoading: false }),
}));

function renderGoalsPage() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={qc}>
      <GoalsPage />
    </QueryClientProvider>
  );
}

describe('Goals page primary panels (List & Timeline) and SegPill filter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    window.history.pushState({}, '', '/goals');
  });

  it('renders List and Timeline primary tabs with Overview panel and shows only List initially', () => {
    renderGoalsPage();

    expect(screen.getAllByRole('tab', { name: 'List' }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('tab', { name: 'Timeline' }).length).toBeGreaterThan(0);
    expect(screen.getAllByTestId('goals-side-panel').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Emergency Fund').length).toBeGreaterThan(0);
    expect(screen.queryByTestId('milestones-projections')).toBeNull();
  });

  it('switches to Timeline panel and unmounts GoalsList when Timeline tab is clicked', () => {
    renderGoalsPage();

    const timelineTabs = screen.getAllByRole('tab', { name: 'Timeline' });
    fireEvent.click(timelineTabs[0]);

    expect(screen.getAllByTestId('milestones-projections').length).toBeGreaterThan(0);
    expect(screen.queryByText('Emergency Fund')).toBeNull();
    expect(mockReplace).toHaveBeenCalledWith('/goals?tab=timeline', { scroll: false });
  });

  it('selects Timeline from ?tab=timeline and forces List when ?goalId= is present', () => {
    window.history.pushState({}, '', '/goals?tab=timeline');
    const view1 = renderGoalsPage();
    expect(screen.getAllByTestId('milestones-projections').length).toBeGreaterThan(0);
    expect(screen.queryByText('Emergency Fund')).toBeNull();
    view1.unmount();

    window.history.pushState({}, '', '/goals?tab=timeline&goalId=goal_1');
    renderGoalsPage();
    expect(screen.getAllByText('Emergency Fund').length).toBeGreaterThan(0);
    expect(screen.queryByTestId('milestones-projections')).toBeNull();
  });

  it('renders SegPill status selector in GoalsList and filters goals by status', () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={qc}>
        <GoalsList />
      </QueryClientProvider>
    );

    const filterGroup = screen.getByLabelText('Filter goals by status');
    expect(filterGroup).toBeTruthy();
    expect(screen.getByText('Emergency Fund')).toBeTruthy();
    expect(screen.getByText('Old Vacation')).toBeTruthy();

    fireEvent.click(within(filterGroup).getByRole('button', { name: /Completed \(1\)/i }));
    expect(screen.getByText('Old Vacation')).toBeTruthy();
    expect(screen.queryByText('Emergency Fund')).toBeNull();

    fireEvent.click(within(filterGroup).getByRole('button', { name: /Active \(1\)/i }));
    expect(screen.getByText('Emergency Fund')).toBeTruthy();
    expect(screen.queryByText('Old Vacation')).toBeNull();
  });
});
