export type AggregationLevel = 'daily' | 'weekly' | 'monthly' | 'quarterly' | 'yearly';

export interface AggregatablePoint {
  date: string;
  [key: string]: string | number | boolean | undefined;
}

export function getAggregationLevel(pointCount: number): AggregationLevel {
  if (pointCount <= 366) return 'daily';
  if (pointCount <= 1500) return 'weekly';
  if (pointCount <= 5000) return 'monthly';
  if (pointCount <= 20000) return 'quarterly';
  return 'yearly';
}

function getWeekKey(dateStr: string): string {
  const [y, m, d] = dateStr.slice(0, 10).split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  const day = date.getUTCDay();
  date.setUTCDate(date.getUTCDate() - day);
  return date.toISOString().split('T')[0];
}

function getMonthKey(dateStr: string): string {
  return dateStr.slice(0, 7);
}

function getQuarterKey(dateStr: string): string {
  const m = parseInt(dateStr.slice(5, 7), 10);
  const q = Math.ceil(m / 3);
  return `${dateStr.slice(0, 4)}-Q${q}`;
}

function getYearKey(dateStr: string): string {
  return dateStr.slice(0, 4);
}

function getBucketKey(dateStr: string, level: AggregationLevel): string {
  switch (level) {
    case 'weekly': return getWeekKey(dateStr);
    case 'monthly': return getMonthKey(dateStr);
    case 'quarterly': return getQuarterKey(dateStr);
    case 'yearly': return getYearKey(dateStr);
    default: return dateStr;
  }
}

function getBucketDate(bucketKey: string, level: AggregationLevel): string {
  switch (level) {
    case 'weekly': {
      const [y, m, day] = bucketKey.slice(0, 10).split('-').map(Number);
      const d = new Date(Date.UTC(y, m - 1, day + 3));
      return d.toISOString().split('T')[0];
    }
    case 'monthly': return `${bucketKey}-15`;
    case 'quarterly': {
      const [year, q] = bucketKey.split('-Q');
      const month = (parseInt(q) - 1) * 3 + 2;
      return `${year}-${String(month).padStart(2, '0')}-15`;
    }
    case 'yearly': return `${bucketKey}-07-01`;
    default: return bucketKey;
  }
}

export function aggregateChartData<T extends AggregatablePoint>(
  data: T[],
  numericFields: (keyof T & string)[],
  level?: AggregationLevel,
  mode: 'average' | 'sum' = 'average',
): T[] {
  if (data.length === 0) return [];
  const effectiveLevel = level || getAggregationLevel(data.length);
  if (effectiveLevel === 'daily') return data;

  const buckets = new Map<string, Map<string, number>>();
  const fieldCounts = new Map<string, Map<string, number>>();
  const sampleMap = new Map<string, T>();

  for (const point of data) {
    const key = getBucketKey(point.date, effectiveLevel);
    if (!buckets.has(key)) {
      buckets.set(key, new Map());
      fieldCounts.set(key, new Map());
      sampleMap.set(key, point);
    }
    const bucket = buckets.get(key)!;
    const counts = fieldCounts.get(key)!;
    for (const field of numericFields) {
      const val = point[field];
      if (typeof val === 'number' && Number.isFinite(val)) {
        bucket.set(field, (bucket.get(field) || 0) + val);
        counts.set(field, (counts.get(field) || 0) + 1);
      }
    }
  }

  return Array.from(buckets.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([bucketKey, sums]) => {
      const counts = fieldCounts.get(bucketKey)!;
      const sample = sampleMap.get(bucketKey)!;
      const result = { ...sample, date: getBucketDate(bucketKey, effectiveLevel) };
      for (const field of numericFields) {
        const sum = sums.get(field);
        const count = counts.get(field) || 0;
        if (sum !== undefined && count > 0) {
          const val = mode === 'sum' ? sum : sum / count;
          (result as Record<string, unknown>)[field] = Math.round(val * 100) / 100;
        }
      }
      return result;
    });
}

/**
 * Find the first index in an array where the given key is truthy.
 * Returns 0 if not found. Useful for trimming leading empty data in charts.
 */
export function findFirstDataIndex(data: Record<string, unknown>[], hasDataKey: string): number {
  const idx = data.findIndex((d) => d[hasDataKey]);
  return idx !== -1 ? idx : 0;
}

/**
 * Downsample an array to at most `maxPoints` elements via uniform sampling.
 * Useful for large chart datasets where rendering all points is expensive.
 */
export function sampleData<T>(data: T[], maxPoints: number): T[] {
  if (data.length <= maxPoints) return data;
  const sampled: T[] = [];
  const len = data.length;
  for (let i = 0; i < maxPoints; i++) {
    const index = Math.min(Math.floor((i * (len - 1)) / (maxPoints - 1)), len - 1);
    sampled.push(data[index]);
  }
  return sampled;
}

/**
 * Calculate Y-axis chart bounds from an array of numeric values,
 * applying a padding factor (default 15%). Ensures a minimum range.
 */
export function calculateChartBounds(
  values: number[],
  defaultMax = 1000,
  paddingFactor = 0.15,
): { maxValue: number; minValue: number } {
  let rawMax = -Infinity;
  let rawMin = 0;
  let hasPositive = false;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (typeof v === 'number' && Number.isFinite(v)) {
      if (v > rawMax) rawMax = v;
      if (v < rawMin) rawMin = v;
      if (v > 0) hasPositive = true;
    }
  }
  if (rawMax === -Infinity) rawMax = defaultMax;
  else if (!hasPositive && rawMax <= 0) rawMax = 0;
  return {
    maxValue: rawMax > 0 ? rawMax * (1 + paddingFactor) : 0,
    minValue: rawMin < 0 ? rawMin * (1 + paddingFactor) : 0,
  };
}

/**
 * Computes a Simple Moving Average (SMA) over specified numeric fields in a dataset.
 */
export function computeMovingAverage<T extends Record<string, any>>(
  data: T[],
  numericFields: (keyof T & string)[],
  windowSize = 7
): T[] {
  if (data.length === 0 || windowSize <= 1) return data;
  return data.map((point, index) => {
    const start = Math.max(0, index - windowSize + 1);
    const subset = data.slice(start, index + 1);

    const smoothedPoint = { ...point };
    for (const field of numericFields) {
      let sum = 0;
      let count = 0;
      for (const p of subset) {
        const raw = p[field];
        const v = typeof raw === 'number' ? raw : parseFloat(String(raw ?? ''));
        if (Number.isFinite(v)) {
          sum += v;
          count++;
        }
      }
      if (count > 0) {
        (smoothedPoint as Record<string, unknown>)[field] = Math.round((sum / count) * 100) / 100;
      }
    }
    return smoothedPoint;
  });
}

/**
 * Computes a Median Filter over specified numeric fields in a dataset to remove sharp outliers/spikes.
 */
export function computeMedianFilter<T extends Record<string, any>>(
  data: T[],
  numericFields: (keyof T & string)[],
  windowSize = 7
): T[] {
  if (data.length === 0 || windowSize <= 1) return data;
  const half = Math.floor(windowSize / 2);

  return data.map((point, index) => {
    const start = Math.max(0, index - half);
    const end = Math.min(data.length - 1, index + half);
    const subset = data.slice(start, end + 1);

    const smoothedPoint = { ...point };
    for (const field of numericFields) {
      const values = subset
        .map((p) => {
          const raw = p[field];
          return typeof raw === 'number' ? raw : parseFloat(String(raw ?? ''));
        })
        .filter((v) => Number.isFinite(v))
        .sort((a, b) => a - b);
      if (values.length > 0) {
        const mid = Math.floor(values.length / 2);
        const median = values.length % 2 !== 0
          ? values[mid]
          : (values[mid - 1] + values[mid]) / 2;
        (smoothedPoint as Record<string, unknown>)[field] = Math.round(median * 100) / 100;
      }
    }
    return smoothedPoint;
  });
}

/**
 * Period boundary start date helpers
 */
export function getWeekStart(dateStr: string): string {
  const d = new Date(dateStr + 'T00:00:00Z');
  const day = d.getUTCDay();
  d.setUTCDate(d.getUTCDate() - day);
  return d.toISOString().split('T')[0];
}

export function getBiweeklyStart(dateStr: string): string {
  const d = new Date(dateStr + 'T00:00:00Z');
  const startOfYear = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const dayOfYear = Math.floor((d.getTime() - startOfYear.getTime()) / 86400000);
  const periodStartDay = Math.floor(dayOfYear / 14) * 14;
  d.setUTCMonth(0, 1 + periodStartDay);
  return d.toISOString().split('T')[0];
}

export function getMonthStart(dateStr: string): string {
  return dateStr.slice(0, 7) + '-01';
}

export function getQuarterStart(dateStr: string): string {
  const month = parseInt(dateStr.slice(5, 7), 10);
  const qMonth = (Math.ceil(month / 3) - 1) * 3 + 1;
  return dateStr.slice(0, 4) + '-' + String(qMonth).padStart(2, '0') + '-01';
}

export function getYearStart(dateStr: string): string {
  return dateStr.slice(0, 4) + '-01-01';
}

/**
 * Pick the top N series keys with highest average absolute value.
 */
export function pickTopSeries(
  keys: string[],
  rows: Array<Record<string, unknown>>,
  topN = 6
): string[] {
  const avgs = new Map<string, number>();
  for (const key of keys) {
    let sum = 0;
    let count = 0;
    for (const row of rows) {
      const v = row[key];
      if (typeof v === 'number' && Number.isFinite(v)) {
        sum += Math.abs(v);
        count += 1;
      }
    }
    avgs.set(key, count > 0 ? sum / count : 0);
  }
  return [...keys]
    .sort((a, b) => avgs.get(b)! - avgs.get(a)! || a.localeCompare(b))
    .slice(0, topN);
}

/**
 * Merge hidden series keys into a single aggregated row value.
 */
export function buildAggregatedValues(
  rows: Array<Record<string, unknown>>,
  hiddenKeys: string[]
): Array<{ value: number | undefined; hasData: boolean }> {
  return rows.map((row: Record<string, unknown>) => {
    let acc = 0;
    let hasData = false;
    for (const key of hiddenKeys) {
      const v = row[key];
      if (typeof v === 'number' && Number.isFinite(v)) {
        acc += v;
        hasData = true;
      }
    }
    return { value: hasData ? acc : undefined, hasData };
  });
}

