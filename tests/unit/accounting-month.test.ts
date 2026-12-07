import { describe, expect, it } from 'vitest';
import {
  formatYearMonthLabel,
  getDaysInYearMonth,
  getEffectiveYearMonth,
  isMonthAlignedRange,
  isValidYearMonth,
  normalizeDateStr,
  shiftYearMonth,
} from '@/lib/utils/date';
import {
  detectMonthBoundaryDrifts,
  type DriftCandidateTx,
} from '@/lib/finance/recurring-month-alignment';

describe('Accounting month utilities', () => {
  it('validates YYYY-MM format strictly', () => {
    expect(isValidYearMonth('2026-01')).toBe(true);
    expect(isValidYearMonth('2026-12')).toBe(true);
    expect(isValidYearMonth('2026-00')).toBe(false);
    expect(isValidYearMonth('2026-13')).toBe(false);
    expect(isValidYearMonth('2026-1')).toBe(false);
    expect(isValidYearMonth(null)).toBe(false);
    expect(isValidYearMonth(undefined)).toBe(false);
  });

  it('normalizes date strings without timezone shift', () => {
    expect(normalizeDateStr('2026-04-01')).toBe('2026-04-01');
    expect(normalizeDateStr('2026-04-01T23:59:59Z')).toBe('2026-04-01');
    expect(normalizeDateStr(new Date(Date.UTC(2026, 3, 1)))).toBe('2026-04-01');
  });

  it('prefers valid accountingMonth over transaction date', () => {
    expect(getEffectiveYearMonth({ date: '2026-02-28', accountingMonth: '2026-03' })).toBe('2026-03');
    expect(getEffectiveYearMonth({ date: '2026-02-28', accountingMonth: null })).toBe('2026-02');
    expect(getEffectiveYearMonth({ date: '2026-02-28', accountingMonth: 'invalid' })).toBe('2026-02');
  });

  it('shifts months and computes days per month in pure UTC', () => {
    expect(shiftYearMonth('2026-01', -1)).toBe('2025-12');
    expect(shiftYearMonth('2026-12', 1)).toBe('2027-01');
    expect(shiftYearMonth('2026-02', 1)).toBe('2026-03');
    expect(getDaysInYearMonth('2024-02')).toBe(29);
    expect(getDaysInYearMonth('2026-02')).toBe(28);
    expect(getDaysInYearMonth('2026-04')).toBe(30);
    expect(getDaysInYearMonth('2026-03')).toBe(31);
  });

  it('checks whole-calendar-month alignment and formats labels in UTC', () => {
    expect(isMonthAlignedRange('2026-02-01', '2026-02-28')).toBe(true);
    expect(isMonthAlignedRange('2024-02-01', '2024-02-29')).toBe(true);
    expect(isMonthAlignedRange('2026-02-01', '2026-02-27')).toBe(false);
    expect(isMonthAlignedRange('2026-02-02', '2026-02-28')).toBe(false);
    expect(formatYearMonthLabel('2026-03', 'short')).toBe('Mar 2026');
    expect(formatYearMonthLabel('2026-03', 'long')).toBe('March 2026');
  });
});

describe('detectMonthBoundaryDrifts', () => {
  const makeTx = (id: string, date: string, accountingMonth: string | null = null): DriftCandidateTx => ({
    id,
    date,
    accountingMonth,
    amount: 2400,
    description: 'Rent Payment',
    payee: 'Landlord LLC',
  });

  it('moves early month-end posting into the following empty month', () => {
    const txns = [
      makeTx('jan', '2026-01-01'),
      makeTx('feb', '2026-02-01'),
      makeTx('mar-early', '2026-02-28'),
      makeTx('apr', '2026-04-01'),
    ];
    const drifts = detectMonthBoundaryDrifts(txns);
    expect(drifts).toHaveLength(1);
    expect(drifts[0]).toMatchObject({
      transactionId: 'mar-early',
      transactionDate: '2026-02-28',
      currentMonth: '2026-02',
      suggestedMonth: '2026-03',
      direction: 'next',
    });
  });

  it('moves late start-of-month posting back into the preceding empty month', () => {
    const txns = [
      makeTx('jan', '2026-01-31'),
      // Feb is empty because Feb rent posted on Mar 2
      makeTx('feb-late', '2026-03-02'),
      makeTx('mar', '2026-03-31'),
    ];
    const drifts = detectMonthBoundaryDrifts(txns);
    expect(drifts).toHaveLength(1);
    expect(drifts[0]).toMatchObject({
      transactionId: 'feb-late',
      transactionDate: '2026-03-02',
      currentMonth: '2026-03',
      suggestedMonth: '2026-02',
      direction: 'prev',
    });
  });

  it('handles year rollover cleanly (Dec 30 -> next Jan)', () => {
    const txns = [
      makeTx('nov', '2026-11-01'),
      makeTx('dec', '2026-12-01'),
      makeTx('jan-early', '2026-12-30'),
      makeTx('feb', '2027-02-01'),
    ];
    const drifts = detectMonthBoundaryDrifts(txns);
    expect(drifts).toHaveLength(1);
    expect(drifts[0]).toMatchObject({
      transactionId: 'jan-early',
      currentMonth: '2026-12',
      suggestedMonth: '2027-01',
      direction: 'next',
    });
  });

  it('ignores mid-month duplicates outside the boundary window', () => {
    const txns = [
      makeTx('m1', '2026-03-10'),
      makeTx('m2', '2026-03-15'),
    ];
    expect(detectMonthBoundaryDrifts(txns)).toEqual([]);
  });

  it('skips transactions that already have an accountingMonth override', () => {
    const txns = [
      makeTx('feb', '2026-02-01'),
      makeTx('mar-early', '2026-02-28', '2026-03'),
      makeTx('apr', '2026-04-01'),
    ];
    expect(detectMonthBoundaryDrifts(txns)).toEqual([]);
  });

  it('resolves multi-month chains cleanly to 1 per month', () => {
    const txns = [
      makeTx('jan', '2026-01-01'),
      makeTx('feb', '2026-02-01'),
      makeTx('mar-early', '2026-02-28'),
      makeTx('apr', '2026-04-01'),
      makeTx('may', '2026-05-01'),
      makeTx('jun-early', '2026-05-30'),
      makeTx('jul', '2026-07-01'),
    ];
    const drifts = detectMonthBoundaryDrifts(txns);
    expect(drifts).toHaveLength(2);
    expect(drifts.map((d) => [d.transactionId, d.suggestedMonth])).toEqual([
      ['jun-early', '2026-06'],
      ['mar-early', '2026-03'],
    ]);
  });
});
