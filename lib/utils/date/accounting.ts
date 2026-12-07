import { formatSafeUTCDate } from './format';

export const YEAR_MONTH_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * Validates that a string is strictly formatted as YYYY-MM with a valid month 01..12.
 */
export function isValidYearMonth(value: string | null | undefined): value is string {
  return typeof value === 'string' && YEAR_MONTH_REGEX.test(value);
}

/**
 * Normalizes a YYYY-MM-DD string, ISO timestamp, or Date instance to YYYY-MM-DD without local-TZ shift.
 */
export function normalizeDateStr(date: string | Date): string {
  if (typeof date === 'string') {
    const trimmed = date.trim();
    const match = trimmed.match(/^(\d{4}-\d{2}-\d{2})/);
    if (match) return match[1];
    return trimmed.split('T')[0] || '';
  }
  if (date instanceof Date && !Number.isNaN(date.getTime())) {
    return date.toISOString().split('T')[0];
  }
  return '';
}

/**
 * Resolves the effective reporting month (YYYY-MM) for Cash Flows, Income/Expenses, and Budgets.
 * Prefers an explicit `accountingMonth` override when valid; otherwise falls back to `tx.date`.
 */
export function getEffectiveYearMonth(tx: { date: string | Date; accountingMonth?: string | null }): string {
  if (isValidYearMonth(tx.accountingMonth)) {
    return tx.accountingMonth;
  }
  const normalized = normalizeDateStr(tx.date);
  if (/^\d{4}-\d{2}/.test(normalized)) {
    const ym = normalized.slice(0, 7);
    if (isValidYearMonth(ym)) return ym;
  }
  return new Date().toISOString().slice(0, 7);
}

/**
 * Shifts a YYYY-MM string by `deltaMonths` using pure UTC calendar math.
 */
export function shiftYearMonth(ym: string, deltaMonths: number): string {
  if (!isValidYearMonth(ym)) return '';
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + deltaMonths, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * Returns the number of calendar days in a YYYY-MM month using pure UTC math.
 */
export function getDaysInYearMonth(ym: string): number {
  if (!isValidYearMonth(ym)) return 31;
  const [y, m] = ym.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/**
 * Returns true when startStr..endStr spans whole calendar months (YYYY-MM-01 through YYYY-MM-lastDay).
 */
export function isMonthAlignedRange(startStr: string, endStr: string): boolean {
  if (!/^\d{4}-\d{2}-01$/.test(startStr)) return false;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(endStr)) return false;
  const endYm = endStr.slice(0, 7);
  if (!isValidYearMonth(endYm)) return false;
  const ed = Number(endStr.slice(8, 10));
  return ed === getDaysInYearMonth(endYm);
}

/**
 * Formats a YYYY-MM string as a human-readable month label using UTC-safe formatting.
 */
export function formatYearMonthLabel(ym: string, format: 'short' | 'long' = 'short'): string {
  if (!isValidYearMonth(ym)) return ym;
  return formatSafeUTCDate(`${ym}-01`, {
    month: format === 'long' ? 'long' : 'short',
    year: 'numeric',
  });
}
