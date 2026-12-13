import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';

// Simple server-side cache
const cache = new Map<string, { points: { date: string; close: number }[]; expiresAt: number }>();
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour for benchmark data

const ALLOWED_TICKER_RE = /^[A-Z0-9.\-=^]{1,15}$/;
const ALLOWED_RANGES = new Set(['1d', '5d', '1mo', '3mo', '6mo', '1y', '2y', '5y', '10y', 'ytd', 'max']);

function parseDateOrEpoch(raw: string | null): number | null {
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    return Math.floor(new Date(raw + 'T00:00:00Z').getTime() / 1000);
  }
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : null;
}

export async function GET(request: Request) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  }

  const { searchParams } = new URL(request.url);
  const ticker = (searchParams.get('ticker') ?? 'SPY').toUpperCase().trim();
  if (!ALLOWED_TICKER_RE.test(ticker)) {
    return NextResponse.json({ error: 'invalid_ticker' }, { status: 400 });
  }

  const rawRange = searchParams.get('range') ?? '1y';
  const range = ALLOWED_RANGES.has(rawRange) ? rawRange : '1y';
  const p1 = parseDateOrEpoch(searchParams.get('period1'));
  const p2 = parseDateOrEpoch(searchParams.get('period2'));

  const cacheKey = p1 !== null && p2 !== null ? `${ticker}:${p1}:${p2}` : `${ticker}:${range}`;
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return NextResponse.json({ points: cached.points });
  }

  try {
    const queryWindow = p1 !== null && p2 !== null
      ? `period1=${p1}&period2=${p2 + 86400}`
      : `range=${encodeURIComponent(range)}`;
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1d&${queryWindow}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });

    if (!res.ok) {
      return NextResponse.json({ points: [] });
    }

    const json = await res.json();
    const result = json?.chart?.result?.[0];
    if (!result) return NextResponse.json({ points: [] });

    const timestamps: number[] = result.timestamp ?? [];
    // Use dividend/split-adjusted total return closes when available, falling back to raw close
    const adjCloses: Array<number | null> | undefined = result.indicators?.adjclose?.[0]?.adjclose;
    const rawCloses: Array<number | null> = result.indicators?.quote?.[0]?.close ?? [];

    const points = timestamps
      .map((ts, i) => ({
        date: new Date(ts * 1000).toISOString().split('T')[0],
        close: Number(adjCloses?.[i] ?? rawCloses[i] ?? 0),
      }))
      .filter((p) => Number.isFinite(p.close) && p.close > 0);

    cache.set(cacheKey, { points, expiresAt: Date.now() + CACHE_TTL_MS });
    return NextResponse.json({ points });
  } catch {
    return NextResponse.json({ points: [] });
  }
}
