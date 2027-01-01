export interface GoalBase {
  id: string;
  name: string;
  description?: string | null;
  type: string;
  targetAmount: string;
  currentAmount: string;
  targetDate?: string | null;
  initialAmount?: string;
  allocatedAmount?: number | string;
  isUnderfunded?: boolean;
  accountBalance?: number | null;
  accountName?: string | null;
  remainingOnAccount?: number | null;
  sortOrder?: number;
  category?: { id: string; name: string; color: string } | string | null;
  tags?: Array<{ id: string; name: string; color: string }>;
  status?: string;
  linkedAccountId?: string | null;
  percentage?: string;
  reserve?: string;
  spendOnCompletion?: boolean | null;
  expectedAnnualReturn?: string | null;
  monthlyContribution?: string | null;
}

export interface Goal extends GoalBase {
  status: string;
  linkedAccountId: string | null;
  percentage: string;
  reserve: string;
  sortOrder: number;
  userId?: string;
  createdAt?: string | Date;
  updatedAt?: string | Date;
}

export interface GoalProjection {
  goalId: string;
  goalName: string;
  type: string;
  linkedAccountId: string | null;
  accountName: string | null;
  targetAmount: number;
  allocatedAmount: number;
  initialAmount: number;
  percentage: number;
  reserve: number;
  sortOrder: number;
  targetDate: string | null;
  spendOnCompletion: boolean;
  expectedAnnualReturn: number;
  monthlyContribution: number;
  projectedFundDate: string | null;
  fundingStartMonth: number | null;
  monthsToFund: number | null;
  dependsOnGoalId?: string | null;
  isFunded: boolean;
  willFund: boolean;
  status?: string;
  createdAt?: string | null;
  achievedDate?: string | null;
}

export interface ProjectionFundingDetail {
  goalId: string;
  goalName: string;
  targetAmount: number;
  monthsToFund: number;
  spendOnCompletion: boolean;
}

export interface ProjectionPoint {
  month: number;
  date: string;
  accountBalance: number;
  totalAllocated: number;
  goalAllocations: Record<string, number>;
  goalFunding: string[];
  fundingDetails: ProjectionFundingDetail[];
  reserveFloor: number;
  spendOutflow: number;
  postSpendBalance: number;
  availableAfterFunding: number;
}

export type InflowSource = 'snapshots' | 'history' | 'none' | 'custom';

export interface AccountProjection {
  accountId: string;
  accountName: string;
  accountBalance: number;
  monthlyInflow: number;
  calculatedMonthlyInflow: number;
  inflowSource: InflowSource;
  goals: GoalProjection[];
  points: ProjectionPoint[];
  allFundedBy: string | null;
  totalTarget: number;
  totalCurrent: number;
}

export interface ProjectionsResult {
  accounts: AccountProjection[];
  unlinkedGoals: GoalProjection[];
  completedGoals?: GoalProjection[];
  totalMonthlyInflow: number;
  lookbackMonths: number;
  projectionMonths: number;
}

export interface GoalAllocationHistoryItem {
  id: string;
  goalId: string;
  accountId: string | null;
  snapshotDate: string;
  accountBalance: string;
  allocatedAmount: string;
  desiredAmount: string;
  percentage: string;
  sortOrder: number;
  isUnderfunded: boolean;
  remainingOnAccount: string;
}
