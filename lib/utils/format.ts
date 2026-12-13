const formatterCache = new Map<string, Intl.NumberFormat>();

function sanitizeCurrency(currency?: string | null): string {
  if (!currency || typeof currency !== 'string') return 'USD';
  const trimmed = currency.trim();
  return trimmed.length > 0 ? trimmed : 'USD';
}

function getCachedFormatter(
  locale: string,
  currency: string,
  options?: Intl.NumberFormatOptions
): Intl.NumberFormat {
  const safeCurrency = sanitizeCurrency(currency);
  const safeLocale = (typeof locale === 'string' && locale.trim()) || 'en-US';
  const key = `${safeLocale}-${safeCurrency}-${JSON.stringify(options || {})}`;
  let formatter = formatterCache.get(key);
  if (!formatter) {
    try {
      formatter = new Intl.NumberFormat(safeLocale, {
        style: 'currency',
        currency: safeCurrency,
        minimumFractionDigits: 0,
        maximumFractionDigits: 0,
        ...options,
      });
    } catch {
      try {
        formatter = new Intl.NumberFormat(safeLocale, {
          style: 'currency',
          currency: 'USD',
          minimumFractionDigits: 0,
          maximumFractionDigits: 0,
          ...options,
        });
      } catch {
        formatter = new Intl.NumberFormat('en-US', {
          style: 'currency',
          currency: 'USD',
        });
      }
    }
    formatterCache.set(key, formatter);
  }
  return formatter;
}

/**
 * Normalize negative zero (`-0`) to `0`.
 */
function normalizeNegZero(n: number): number {
  return Object.is(n, -0) || n === 0 ? 0 : n;
}

/**
 * Resolve the currency symbol for a given ISO 4217 currency code via Intl.NumberFormat.
 */
export function getCurrencySymbol(currency: string | null | undefined = 'USD', locale = 'en-US'): string {
  const safeCurrency = sanitizeCurrency(currency);
  try {
    const parts = getCachedFormatter(locale, safeCurrency, {
      minimumFractionDigits: 0,
      maximumFractionDigits: 0,
    }).formatToParts(0);
    return parts.find((p) => p.type === 'currency')?.value || '$';
  } catch {
    return '$';
  }
}

/**
 * Format a number as currency with options caching
 */
export function formatCurrency(
  amount: number | string | undefined | null,
  currency: string | null | undefined = 'USD',
  locale = 'en-US',
  options?: Intl.NumberFormatOptions
): string {
  const val = amount === undefined || amount === null ? 0 : amount;
  const num = typeof val === 'string' ? parseFloat(val) : val;
  const minFrac = options?.minimumFractionDigits ?? 0;
  const maxFrac = options?.maximumFractionDigits ?? 0;
  const validNum = Number.isFinite(num) ? num : 0;
  const precision = Math.max(minFrac, maxFrac);
  const halfStep = 0.5 * Math.pow(10, -precision);
  const safeNum = Math.abs(validNum) < halfStep ? 0 : normalizeNegZero(validNum);

  return getCachedFormatter(locale, currency || 'USD', options).format(safeNum);
}

/**
 * Format a number as a percentage
 */
export function formatPercent(
  value: number | string | undefined | null,
  decimals = 2,
): string {
  const zeroStr = `+${(0).toFixed(decimals)}%`;
  if (value === undefined || value === null) return zeroStr;
  const num = typeof value === 'string' ? parseFloat(value) : value;
  if (!Number.isFinite(num)) return zeroStr;
  const halfStep = 0.5 * Math.pow(10, -decimals);
  const safeNum = Math.abs(num) < halfStep ? 0 : normalizeNegZero(num);
  return `${safeNum >= 0 ? '+' : ''}${safeNum.toFixed(decimals)}%`;
}

/**
 * The *measurement* percent role (R-7): a share or rate, not a signed delta.
 * One decimal by default, no forced `+`, negatives print bare (`-0.2%`),
 * exactly zero prints `0%` without a trailing decimal.
 *
 *   formatPlainPercent(12.34)   // "12.3%"
 *   formatPlainPercent(-0.21)   // "-0.2%"
 *   formatPlainPercent(0)       // "0%"
 *
 * Use `formatPercent` for signed deltas (`+0.00%`) instead.
 */
export function formatPlainPercent(
  value: number | string | undefined | null,
  decimals = 1,
  options: { trimZero?: boolean } = { trimZero: true }
): string {
  const zeroFormatted = options.trimZero === false ? `${(0).toFixed(decimals)}%` : '0%';
  if (value === undefined || value === null) return zeroFormatted;
  const num = typeof value === 'string' ? parseFloat(value) : value;
  if (!Number.isFinite(num)) return zeroFormatted;
  const halfStep = 0.5 * Math.pow(10, -decimals);
  const safeNum = Math.abs(num) < halfStep ? 0 : normalizeNegZero(num);
  const fixed = safeNum.toFixed(decimals);
  if (Number(fixed) === 0 && options.trimZero !== false) return '0%';
  const trimmed = options.trimZero === false ? fixed : fixed.replace(/\.0+$/, '');
  return `${trimmed}%`;
}

/**
 * Format date consistently across the app.
 * If date is a YYYY-MM-DD string, appends T00:00:00 to parse as local time
 * (preventing off-by-one-day shifts); ISO timestamps with a time component parse directly.
 *
 * variant: "short" (default) → locale short date (e.g. "7/7/2026");
 *          "mdy"             → "Jul 7, 2026" for dense lists and charts;
 *          "long"            → "July 7, 2026" for page headers and report titles.
 */
export function formatDate(date: Date | string, variant: 'long' | 'short' | 'mdy' = 'short', locale = 'en-US'): string {
  let d: Date;
  if (typeof date === 'string') {
    d = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(date + 'T00:00:00') : new Date(date);
  } else {
    d = date;
  }
  if (isNaN(d.getTime())) return '';
  if (variant === 'long') {
    return d.toLocaleDateString(locale, { month: 'long', day: 'numeric', year: 'numeric' });
  }
  if (variant === 'mdy') {
    return d.toLocaleDateString(locale, { month: 'short', day: 'numeric', year: 'numeric' });
  }
  return d.toLocaleDateString(locale);
}

/**
 * Safely rounds a number or numeric string to 2 decimal places (cents)
 */
export function roundToCents(val: number | string | null | undefined): number {
  if (val === null || val === undefined) return 0;
  const num = typeof val === 'string' ? parseFloat(val) : val;
  if (!Number.isFinite(num)) return 0;
  const rounded = Math.round((num + Number.EPSILON * Math.sign(num)) * 100) / 100;
  return normalizeNegZero(rounded);
}

/**
 * Sum numeric values in integer cents to eliminate IEEE-754 accumulation drift.
 */
export function sumCents(values: Array<number | string | null | undefined>): number {
  let totalCents = 0;
  for (const val of values) {
    if (val === null || val === undefined) continue;
    const num = typeof val === 'string' ? parseFloat(val) : val;
    if (!Number.isFinite(num)) continue;
    totalCents += Math.round((num + Number.EPSILON * Math.sign(num)) * 100);
  }
  return normalizeNegZero(totalCents / 100);
}

/**
 * Canonical 2-decimal money string representation for database storage and numeric strings.
 * E.g. 42.5 -> '42.50', 0 -> '0.00'.
 */
export function toMoneyString(val: number | string | null | undefined): string {
  if (val === null || val === undefined) return '0.00';
  const num = typeof val === 'string' ? parseFloat(val) : val;
  if (!Number.isFinite(num)) return '0.00';
  return roundToCents(num).toFixed(2);
}

/** @alias toMoneyString */
export const formatToCents = toMoneyString;

/**
 * Role-aware money formatters (G3 / W-3). One rule table for every place a
 * number is printed — balances vs amounts vs projections were drifting:
 *   - **balance**   → whole dollars              $98,635   (cards, lists, net worth)
 *   - **amount**    → exactly 2 decimals         -$48.02   (per-transaction, ledger lines)
 *   - **projected** → 1 decimal, no trailing .0  $420 / $1.5 (forecasts, milestones)
 *
 * Trailing zeros never appear; the sign is preserved (negatives print "-$48.02").
 */

/** Whole dollars — use where a number represents a *position* (balance, net worth, card totals). */
export function formatBalance(
  amount: number | string | null | undefined,
  currency: string | null | undefined = 'USD',
  locale = 'en-US'
): string {
  return formatCurrency(amount, currency || 'USD', locale, {
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  });
}

/** Exactly 2 decimals — use for individual movements (per-transaction amounts, ledger lines). */
export function formatAmount(
  amount: number | string | null | undefined,
  currency: string | null | undefined = 'USD',
  locale = 'en-US'
): string {
  return formatCurrency(amount, currency || 'USD', locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** Split formatted currency text and sign for layout and styling */
export function splitCurrencySign(
  amount: number | string | null | undefined,
  role: 'balance' | 'amount' = 'balance',
  currency = 'USD',
  locale = 'en-US'
): { text: string; sign: '+' | '-' | '' } {
  const val = amount === undefined || amount === null ? 0 : amount;
  const num = typeof val === 'string' ? parseFloat(val) : val;
  const n = Number.isFinite(num) ? num : 0;
  const formatted = role === 'balance' ? formatBalance(Math.abs(n), currency, locale) : formatAmount(Math.abs(n), currency, locale);
  const threshold = role === 'balance' ? 0.5 : 0.005;
  const sign = Math.abs(n) < threshold ? '' : n < 0 ? '-' : '+';
  return { text: formatted, sign };
}

/**
 * Forecasts / milestones. One decimal when the decimals matter, otherwise
 * whole dollars, so "$420.0" never renders — e.g. `$420`, `$1.5`, `$0`.
 */
export function formatProjected(
  amount: number | string | null | undefined,
  currency: string | null | undefined = 'USD',
  locale = 'en-US'
): string {
  const val = amount === undefined || amount === null ? 0 : amount;
  const num = typeof val === 'string' ? parseFloat(val) : val;
  const safe = Number.isFinite(num) ? num : 0;
  const rounded = normalizeNegZero(Math.round(safe * 10) / 10);
  const isWhole = rounded % 1 === 0;
  return isWhole
    ? formatCurrency(rounded, currency || 'USD', locale, { minimumFractionDigits: 0, maximumFractionDigits: 0 })
    : formatCurrency(rounded, currency || 'USD', locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

/**
 * Compact currency for chart axes and dense tick labels: `$1.2M`, `$340k`, `$98`.
 */
export function formatCompactCurrency(
  amount: number | string | null | undefined,
  locale = 'en-US',
  currency: string | null | undefined = 'USD'
): string {
  const val = amount === undefined || amount === null ? 0 : amount;
  const num = typeof val === 'string' ? parseFloat(val) : val;
  const n = Number.isFinite(num) ? num : 0;
  const symbol = getCurrencySymbol(currency, locale);
  const abs = Math.abs(n);
  if (abs < 0.5) return `${symbol}0`;
  const sign = n < 0 ? '-' : '';
  const roundedWhole = Math.round(abs);
  if (roundedWhole < 1_000) return `${sign}${symbol}${roundedWhole}`;
  const roundedK = Math.round(abs / 1_000);
  if (abs < 1_000_000 && roundedK < 1_000) return `${sign}${symbol}${roundedK}k`;
  const roundedM = Math.round((abs / 1_000_000) * 10) / 10;
  if (abs < 1_000_000_000 && roundedM < 1_000) return `${sign}${symbol}${trimOneDecimal(abs / 1_000_000)}M`;
  return `${sign}${symbol}${trimOneDecimal(abs / 1_000_000_000)}B`;
}

/** "1.0" → "1", "1.5" → "1.5" (drops a single trailing zero). */
function trimOneDecimal(n: number): string {
  const s = n.toFixed(1);
  return s.endsWith('.0') ? s.slice(0, -2) : s;
}

/**
 * Format raw byte size into human-readable string (KB, MB, GB).
 */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes)) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${trimOneDecimal(kb)} KB`;
  const mb = kb / 1024;
  return `${trimOneDecimal(mb)} MB`;
}

/**
 * Format ratio multiplier (e.g. 1.4x).
 */
export function formatMultiplier(ratio: number): string {
  if (!Number.isFinite(ratio)) return ratio === Infinity ? '∞' : '0x';
  return `${trimOneDecimal(normalizeNegZero(ratio))}x`;
}

/**
 * Format duration in years (e.g. 5.1 yrs).
 */
export function formatDurationYears(years: number): string {
  if (years === Infinity) return '∞';
  if (!Number.isFinite(years)) return '0 yrs';
  return `${trimOneDecimal(normalizeNegZero(years))} yrs`;
}

/**
 * R-7 number-formatting role table — the single source of truth for "how many
 * decimals does this kind of number get?" (resolves P2-5 / mobile C-4).
 *
 * Pick the role by what the number *means*, never by where it is rendered:
 *
 *   role        formatter                  example     where
 *   ----------  -------------------------  ---------   -----------------------------
 *   balance     formatBalance()            $98,635     positions: net worth, card totals
 *   amount      formatAmount()             -$48.02     ledger / per-transaction (2dp is CORRECT there)
 *   projected   formatProjected()          $420 / $1.5 forecasts, milestones (1dp max, no trailing .0)
 *   percent     formatPlainPercent()       12.3%       shares, rates; negative prints -0.2%, zero prints 0%
 *   signed %    formatPercent()            +4.50%      deltas that earn an explicit sign
 *   axis $      formatChartYAxisCurrency() $15 / $1.9K whole $ below $1,000, 3-sig-fig K/M above
 *   compact $   formatCompactCurrency()    $340k       dense ticks, non-currency axes
 *
 * Rules:
 *  - Never render a raw `$${n}` template — commas must come from `Intl`.
 *  - A local `.toFixed(1)` on a *percent* (including per-second/per-year
 *    rates printed with a unit suffix like "12.3s" or "2.5 yrs") should be
 *    `formatPlainPercent(value)`. The `.toFixed(1)`s that legitimately remain
 *    in the code base format non-money, non-percent *sizes and ratios* that
 *    no role formatter owns (e.g. "1.4x" card ratio, "4.8 KB" file size) —
 *    those are intentional and pinned by the R-7 ratchet baseline (count 2).
 */
export const MONEY_ROLES = {
  balance: 'formatBalance',
  amount: 'formatAmount',
  projected: 'formatProjected',
  percent: 'formatPlainPercent',
  signedPercent: 'formatPercent',
  axisCurrency: 'formatChartYAxisCurrency',
  compactCurrency: 'formatCompactCurrency',
} as const;

