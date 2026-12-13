import { formatSafeUTCDate } from './date';
import { getCurrencySymbol } from './format';

/**
 * Dynamically formats values on the Y-axis.
 * Automatically adjusts precision based on the range of data being displayed.
 * Helps prevent repeated labels (e.g. all labels showing "$1.3M") when range is narrow.
 *
 * Axis role (R-7 role table, see lib/utils/format.ts JSDoc): below $1,000 the
 * axis prints **whole dollars** — `$15`, never `$15.0`. Above that, 3-sig-fig
 * K/M compaction (unchanged: `$1.9K`, `$3.2M`).
 */
export function formatChartYAxisCurrency(
  value: number,
  min: number = 0,
  max: number = 0,
  currency: string | null | undefined = 'USD'
): string {
  const symbol = getCurrencySymbol(currency);
  if (!Number.isFinite(value)) return `${symbol}0`;
  const safeMin = Number.isFinite(min) ? min : 0;
  const safeMax = Number.isFinite(max) ? max : 0;
  const range = Math.abs(safeMax - safeMin);
  const absV = Math.abs(value);
  if (absV < 0.5) return `${symbol}0`;
  const sign = value < 0 ? '-' : '';

  // Calculate dynamic sigFigs for the entire axis based on range and step size
  const step = range / 4;
  let sigFigs = 3;
  if (step > 0) {
    const maxAbs = Math.max(Math.abs(safeMin), Math.abs(safeMax));
    if (maxAbs > 0) {
      sigFigs = Math.max(3, Math.ceil(Math.log10(maxAbs / step)) + 1);
    }
  }

  const formatWithSigFigs = (x: number, sf: number): string => {
    if (x === 0) return '0';
    const integerDigits = Math.floor(Math.log10(x)) + 1;
    if (integerDigits > sf) {
      const factor = Math.pow(10, integerDigits - sf);
      const rounded = Math.round(x / factor) * factor;
      return rounded.toFixed(0);
    }
    const decimals = Math.max(0, sf - integerDigits);
    return x.toFixed(decimals);
  };

  if (absV >= 1000000) {
    const vM = absV / 1000000;
    return `${sign}${symbol}${formatWithSigFigs(vM, sigFigs)}M`;
  }

  if (absV >= 1000) {
    const vK = absV / 1000;
    const formattedK = formatWithSigFigs(vK, sigFigs);
    if (parseFloat(formattedK) >= 1000) {
      return `${sign}${symbol}${formatWithSigFigs(absV / 1000000, sigFigs)}M`;
    }
    return `${sign}${symbol}${formattedK}K`;
  }

  // Sub-$1,000 axis ticks are whole dollars — money axes don't earn decimals
  // here (this is what used to print "$15.0").
  const whole = Math.round(absV);
  if (whole >= 1000) {
    return `${sign}${symbol}${formatWithSigFigs(absV / 1000, sigFigs)}K`;
  }
  return `${sign}${symbol}${whole}`;
}

/**
 * Formats a date range cleanly for a chart pill: "Month dd, YYYY to Month dd, YYYY"
 */
export function formatChartDateRange(firstDate: string | Date, lastDate: string | Date): string {
  if (!firstDate || !lastDate) return '';
  const fmt = (d: string | Date) => formatSafeUTCDate(d, { month: 'long', day: '2-digit', year: 'numeric' });
  return `${fmt(firstDate)} to ${fmt(lastDate)}`;
}

/**
 * Formats a date string safely for chart X-axis ticks, complying with guidelines.
 * - Month/Year resolution: e.g. "Jun 26'"
 * - Day resolution:
 *    - Current year: "MMM DD" (e.g. "Jul 02")
 *    - Different years: "MMM DD, YY'" (e.g. "Dec 25, 25'")
 * - Year resolution: "YYYY" (e.g. "2026")
 */
export function formatChartXAxisDate(
  dateInput: string | Date,
  timeframe: string,
  options?: { isMonthly?: boolean }
): string {
  if (!dateInput) return '';
  const dateStr = typeof dateInput === 'string' ? dateInput.split('T')[0] : dateInput.toISOString().split('T')[0];
  const parts = dateStr.split('-');
  const yearVal = parseInt(parts[0], 10);
  const currentYear = new Date().getFullYear();

  // If monthly resolution is specified or if it's multi-year timeframe (transitioning at year boundary)
  // However, short daily timeframes (1m, 7d, 30d) must use day resolution regardless of the isMonthly prop.
  const isShort = timeframe === '1m' || timeframe === '7d' || timeframe === '30d';
  if (options?.isMonthly && !isShort) {
    const formatted = formatSafeUTCDate(dateInput, { month: 'short' });
    return `${formatted} ${yearVal}`;
  }

  if (timeframe === '3y' || timeframe === '5y' || timeframe === 'all') {
    return `${yearVal}`;
  }

  // Day resolution (e.g. timeframe 1m, 7d, 30d)
  if (timeframe === '1m' || timeframe === '7d' || timeframe === '30d') {
    return formatSafeUTCDate(dateInput, { month: 'short', day: '2-digit' });
  }

  // Medium range daily/weekly snapshots (3m, 6m, 1y, ytd)
  if (yearVal === currentYear) {
    return formatSafeUTCDate(dateInput, { month: 'short', day: '2-digit' });
  } else {
    const formatted = formatSafeUTCDate(dateInput, { month: 'short', day: '2-digit' });
    return `${formatted}, ${yearVal}`;
  }
}

/**
 * Generates an array of date strings to use as custom XAxis ticks.
 * Adapts to screen size by setting different tick limits for mobile vs desktop.
 */
export function getChartXTicksUnified<T extends { [key: string]: any }>(
  data: T[],
  timeframe: string,
  isMobile: boolean,
  dateKey: string = 'date'
): string[] {
  if (!data || data.length === 0) return [];

  const dates = data.map((d) => String(d[dateKey]));
  
  // Dynamically determine the maximum number of ticks based on screen width if client-side
  let maxTicks = isMobile ? 6 : 12;
  if (typeof window !== 'undefined') {
    const width = window.innerWidth;
    if (isMobile) {
      if (width < 375) {
        maxTicks = 4;
      } else if (width < 600) {
        maxTicks = 6;
      } else {
        maxTicks = 8;
      }
    } else {
      if (width < 900) {
        maxTicks = 10;
      } else if (width < 1200) {
        maxTicks = 14;
      } else if (width < 1600) {
        maxTicks = 18;
      } else {
        maxTicks = 24;
      }
    }
  }

  if (dates.length <= maxTicks) {
    return dates;
  }

  // For short timeframes (usually daily snapshot), space ticks evenly by index
  if (timeframe === '1m' || timeframe === '7d' || timeframe === '30d') {
    const ticks: string[] = [];
    const step = (data.length - 1) / (maxTicks - 1);
    for (let i = 0; i < maxTicks; i++) {
      const idx = Math.round(step * i);
      if (idx < data.length && !ticks.includes(dates[idx])) {
        ticks.push(dates[idx]);
      }
    }
    return ticks;
  }

  const getYearMonth = (dateStr: string) => dateStr.slice(0, 7); // 'YYYY-MM'
  const getYear = (dateStr: string) => dateStr.slice(0, 4); // 'YYYY'

  const isMultiYear = timeframe === '3y' || timeframe === '5y' || timeframe === 'all';

  // Find transition points where the month (or year) changes
  const transitions: string[] = [dates[0]];
  for (let i = 1; i < dates.length; i++) {
    const prevKey = isMultiYear ? getYear(dates[i - 1]) : getYearMonth(dates[i - 1]);
    const currKey = isMultiYear ? getYear(dates[i]) : getYearMonth(dates[i]);
    if (prevKey !== currKey) {
      transitions.push(dates[i]);
    }
  }

  if (transitions.length <= maxTicks) {
    return transitions;
  }

  // Downsample transition points evenly to fit within maxTicks
  const filtered: string[] = [transitions[0]];
  const step = (transitions.length - 1) / (maxTicks - 1);
  for (let i = 1; i < maxTicks - 1; i++) {
    const idx = Math.round(step * i);
    if (idx < transitions.length && !filtered.includes(transitions[idx])) {
      filtered.push(transitions[idx]);
    }
  }
  const lastTransition = transitions[transitions.length - 1];
  if (!filtered.includes(lastTransition)) {
    filtered.push(lastTransition);
  }

  return filtered;
}
