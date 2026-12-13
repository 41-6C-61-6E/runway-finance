import { useQuery } from '@tanstack/react-query';
import { queryKeys } from '@/lib/query-keys';
import { apiFetch } from '@/lib/utils/api-client';
import type {
  Goal,
  ProjectionsResult,
  GoalAllocationHistoryItem,
} from '@/lib/types/goal';

export interface GoalAllocationsApiResult {
  allocations: {
    accounts: Array<{
      accountId: string;
      accountName: string;
      accountBalance: number;
      totalDesired: number;
      totalAllocated: number;
      remaining: number;
      isOverallocated: boolean;
    }>;
    totalAllocated: number;
    totalDesired: number;
  };
  sharedAccounts: Array<{
    accountId: string;
    goalCount: number;
    goalIds: string[];
  }>;
}

export function useGoalsQuery(params: { status?: string; type?: string; enabled?: boolean } = {}) {
  const { status, type, enabled = true } = params;
  return useQuery<Goal[]>({
    queryKey: [...queryKeys.goals.all, status, type] as const,
    queryFn: async () => {
      const search = new URLSearchParams();
      if (status) search.set('status', status);
      if (type) search.set('type', type);
      const qs = search.toString() ? `?${search.toString()}` : '';
      return apiFetch<Goal[]>(`/api/goals${qs}`);
    },
    enabled,
    staleTime: 60 * 1000,
  });
}

export function useGoalProjectionsQuery(params: {
  accountInflows?: Record<string, number>;
  projectionMonths?: number;
  lookbackMonths?: number;
  enabled?: boolean;
} = {}) {
  const {
    accountInflows,
    projectionMonths,
    lookbackMonths = 3,
    enabled = true,
  } = params;

  const inflowsKey = accountInflows && Object.keys(accountInflows).length > 0
    ? JSON.stringify(
        Object.keys(accountInflows)
          .sort()
          .reduce<Record<string, number>>((acc, k) => {
            acc[k] = accountInflows[k];
            return acc;
          }, {})
      )
    : '';

  return useQuery<ProjectionsResult>({
    queryKey: [...queryKeys.goals.projections, inflowsKey, projectionMonths ?? 'auto', lookbackMonths] as const,
    queryFn: async () => {
      const search = new URLSearchParams();
      if (projectionMonths !== undefined) {
        search.set('projectionMonths', String(projectionMonths));
      }
      search.set('lookbackMonths', String(lookbackMonths));
      if (inflowsKey) {
        search.set('accountInflows', inflowsKey);
      }
      return apiFetch<ProjectionsResult>(`/api/goals/projections?${search.toString()}`);
    },
    enabled,
    staleTime: 60 * 1000,
  });
}

export function useGoalAllocationsQuery(enabled = true) {
  return useQuery<GoalAllocationsApiResult>({
    queryKey: queryKeys.goals.allocation,
    queryFn: () => apiFetch<GoalAllocationsApiResult>('/api/goals/allocation'),
    enabled,
    staleTime: 60 * 1000,
  });
}

export function useGoalHistoryQuery(goalId: string | null, limit = 30) {
  return useQuery<{ history: GoalAllocationHistoryItem[] }>({
    queryKey: [...queryKeys.goals.history, goalId, limit] as const,
    queryFn: () =>
      apiFetch<{ history: GoalAllocationHistoryItem[] }>(
        `/api/goals/history?goalId=${encodeURIComponent(goalId!)}&limit=${limit}`
      ),
    enabled: Boolean(goalId),
    staleTime: 60 * 1000,
  });
}
