import { formatSafeUTCDate } from '@/lib/utils/date';
export { formatCurrency } from './format';

/**
 * Format date consistently without UTC timezone shift.
 */
export function formatDate(date: string | null): string {
  if (!date) return 'No deadline';
  return formatSafeUTCDate(date, { month: 'short', day: 'numeric', year: 'numeric' });
}

/**
 * Format a YYYY-MM string (or YYYY-MM-DD) as "Mon YYYY" or "Month YYYY" in UTC.
 * Avoids off-by-one-month errors in UTC-negative timezones.
 */
export function formatMonthYearUTC(
  ym: string | null | undefined,
  monthStyle: 'short' | 'long' = 'short'
): string {
  if (!ym) return '';
  const dateInput = ym.length === 7 ? `${ym}-01` : ym;
  return formatSafeUTCDate(dateInput, { month: monthStyle, year: 'numeric' });
}

/**
 * Add offsetMonths to a (year, 1-based month) pair using pure integer math
 * so end-of-month dates (e.g. Jan 31) never skip February.
 */
export function addMonthsYM(year: number, month1Based: number, offsetMonths: number): string {
  const totalMonths = year * 12 + (month1Based - 1) + offsetMonths;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12 + 1;
  return `${targetYear}-${String(targetMonth).padStart(2, '0')}`;
}

/**
 * Calculate calendar days remaining until a YYYY-MM-DD date using UTC calendar midnights.
 */
export function getDaysRemaining(date: string | null): number | null {
  if (!date) return null;
  const datePart = String(date).split('T')[0];
  const parts = datePart.split('-');
  if (parts.length < 3) return null;
  const y = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  const d = parseInt(parts[2], 10);
  if (isNaN(y) || isNaN(m) || isNaN(d)) return null;

  const targetUTC = Date.UTC(y, m - 1, d);
  const now = new Date();
  const todayUTC = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Math.ceil((targetUTC - todayUTC) / (1000 * 60 * 60 * 24));
}

/**
 * Calculate whole-month difference from today's (year, month) to a YYYY-MM-DD target date.
 */
export function getMonthsUntilDate(date: string | null | undefined, referenceDate = new Date()): number | null {
  if (!date) return null;
  const datePart = String(date).split('T')[0];
  const parts = datePart.split('-');
  if (parts.length < 2) return null;
  const y = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10);
  if (isNaN(y) || isNaN(m)) return null;
  const refTotal = referenceDate.getUTCFullYear() * 12 + referenceDate.getUTCMonth();
  const targetTotal = y * 12 + (m - 1);
  return targetTotal - refTotal;
}

/**
 * Get goal type icon and label
 */
export function getGoalTypeInfo(_type: string): { icon: string; label: string; color: string } {
  const types: Record<string, { icon: string; label: string; color: string }> = {
    savings: { icon: '💰', label: 'Savings', color: 'bg-emerald-500/10 text-emerald-400' },
    payoff: { icon: '💳', label: 'Payoff', color: 'bg-red-500/10 text-red-400' },
    investment: { icon: '📈', label: 'Investment', color: 'bg-blue-500/10 text-blue-400' },
    other: { icon: '🎯', label: 'Other', color: 'bg-purple-500/10 text-purple-400' },
  };
  return types[_type] || types.other;
}

/**
 * Get progress color class based on percentage
 */
export function getProgressColorClass(progress: number): string {
  if (progress >= 75) return 'text-chart-1';
  if (progress >= 50) return 'text-chart-3';
  if (progress >= 25) return 'text-status-warning';
  return 'text-destructive';
}

/**
 * Get progress bar background color class based on percentage
 */
export function getProgressBgClass(progress: number): string {
  if (progress >= 75) return 'bg-chart-1';
  if (progress >= 50) return 'bg-chart-3';
  if (progress >= 25) return 'bg-status-warning';
  return 'bg-destructive';
}

/**
 * Calculate goal progress percentage
 */
export function calcGoalProgress(
  targetAmount: number | string,
  currentAmount: number | string,
  type?: string,
  initialAmount?: number | string
): number {
  const target = typeof targetAmount === 'string' ? parseFloat(targetAmount) : targetAmount;
  const current = typeof currentAmount === 'string' ? parseFloat(currentAmount) : currentAmount;
  if (isNaN(current)) return 0;

  if (type === 'payoff') {
    const starting = typeof initialAmount === 'string' ? parseFloat(initialAmount) : (initialAmount ?? 0);
    const targetVal = isNaN(target) ? 0 : Math.max(0, target);
    const totalToPayOff = starting > targetVal ? starting - targetVal : starting;
    if (totalToPayOff <= 0) {
      return current <= targetVal ? 100 : 0;
    }
    const paidOff = starting - current;
    return Math.max(0, Math.min(100, (paidOff / totalToPayOff) * 100));
  }

  if (!target || target <= 0 || isNaN(target)) return 0;
  if (current <= 0) return 0;
  return Math.max(0, Math.min(100, (current / target) * 100));
}

/**
 * Calculate remaining amount
 */
export function calcRemaining(
  targetAmount: number | string,
  currentAmount: number | string,
  type?: string,
  _initialAmount?: number | string
): number {
  const target = typeof targetAmount === 'string' ? parseFloat(targetAmount) : targetAmount;
  const current = typeof currentAmount === 'string' ? parseFloat(currentAmount) : currentAmount;
  if (isNaN(current)) return 0;

  if (type === 'payoff') {
    const targetVal = isNaN(target) ? 0 : Math.max(0, target);
    return Math.max(current - targetVal, 0);
  }

  return Math.max((isNaN(target) ? 0 : target) - current, 0);
}

/**
 * Calculate monthly savings needed to meet goal.
 * Caps at `remaining` when <= 30 days remain (never extrapolates 1-day shortfalls to absurd monthly rates).
 * Returns null if no target date or remaining is 0.
 */
export function calcMonthlySavings(
  remaining: number,
  daysRemaining: number | null,
  expectedAnnualReturn?: number,
  currentAmount?: number,
  targetAmount?: number
): number | null {
  if (remaining <= 0 || daysRemaining === null || daysRemaining <= 0) return null;
  if (daysRemaining <= 30) {
    return Math.ceil(remaining * 100) / 100;
  }
  const months = daysRemaining / 30.4375;
  if (months <= 0) return null;
  const annualRate = expectedAnnualReturn && expectedAnnualReturn > 0 ? expectedAnnualReturn : 0;
  if (annualRate > 0) {
    const rm = Math.pow(1 + annualRate / 100, 1 / 12) - 1;
    const compoundFactor = Math.pow(1 + rm, months);
    const inferredTarget = targetAmount !== undefined && targetAmount > 0
      ? targetAmount
      : (currentAmount ?? 0) + remaining;
    const inferredCurrent = currentAmount !== undefined
      ? currentAmount
      : Math.max(0, inferredTarget - remaining);
    const fvCurrent = inferredCurrent * compoundFactor;
    if (fvCurrent >= inferredTarget) return 0;
    const denom = compoundFactor - 1;
    if (denom > 0) {
      return Math.ceil((((inferredTarget - fvCurrent) * rm) / denom) * 100) / 100;
    }
  }
  return Math.ceil((remaining / months) * 100) / 100;
}

/**
 * Compute dynamic projection horizon (120–240 months) from goal target dates.
 */
export function calcDynamicProjectionMonths(
  goals: Array<{ status?: string | null; targetDate?: string | null }> | null | undefined,
  defaultMonths: number = 120,
  maxMonths: number = 240
): number {
  if (!goals || goals.length === 0) return defaultMonths;
  let horizon = defaultMonths;
  for (const g of goals) {
    if (g.status && g.status !== 'active') continue;
    const months = getMonthsUntilDate(g.targetDate);
    if (months !== null && months > horizon) {
      horizon = months;
    }
  }
  return Math.min(maxMonths, Math.max(defaultMonths, horizon));
}

/**
 * Effective completion behavior for a goal:
 * - Explicit boolean overrides default.
 * - Otherwise `savings` and `other` spend down upon funding; `investment` and `payoff` do not.
 */
export function getEffectiveSpendOnCompletion(goal: {
  type: string;
  spendOnCompletion?: boolean | null;
}): boolean {
  if (goal.spendOnCompletion !== null && goal.spendOnCompletion !== undefined) {
    return goal.spendOnCompletion;
  }
  return goal.type === 'savings' || goal.type === 'other';
}
