import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { accounts, holdings, holdingSnapshots, userSettings } from '@/lib/db/schema';
import { eq, and, gte, inArray, asc } from 'drizzle-orm';
import { logger } from '@/lib/logger';
import { getSessionDEK } from '@/lib/crypto-context';
import { decryptRows } from '@/lib/crypto';
import { filterReportableAccounts, isInvestmentAccount } from '@/lib/utils/account-scope';
import { convertCurrency } from '@/lib/constants/currency-rates';
import {
  isConstantPriceTicker,
  resolvePriceSourceTicker,
} from '@/lib/utils/ticker-mappings';

const LOG_TAG = '[api-investments-holding-history]';

// In-memory cache for ticker historical daily prices (1 hour TTL)
const tickerPriceCache = new Map<string, { prices: Map<string, number>; expiresAt: number }>();
const CACHE_TTL_MS = 60 * 60 * 1000;

async function fetchTickerDailyPrices(
  ticker: string,
  days: number = 30,
  priceSource?: string | null,
): Promise<Map<string, number>> {
  const cleanTicker = ticker.trim().toUpperCase();
  const source = (priceSource ?? cleanTicker).trim().toUpperCase() || cleanTicker;
  const cacheKey = `${source}:${days}`;
  const cached = tickerPriceCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.prices;
  }

  const priceMap = new Map<string, number>();

  if (isConstantPriceTicker(cleanTicker)) {
    const today = new Date();
    for (let i = days; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(d.getDate() - i);
      priceMap.set(d.toISOString().split('T')[0], 1.00);
    }
    tickerPriceCache.set(cacheKey, { prices: priceMap, expiresAt: Date.now() + CACHE_TTL_MS });
    return priceMap;
  }

  try {
    const mappedTicker = resolvePriceSourceTicker(cleanTicker, priceSource);
    const startTs = Math.floor((Date.now() - (days + 5) * 24 * 60 * 60 * 1000) / 1000);
    const endTs = Math.floor(Date.now() / 1000);
    const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(mappedTicker)}?period1=${startTs}&period2=${endTs}&interval=1d`;

    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
      signal: AbortSignal.timeout(6000),
    });

    if (res.ok) {
      const json = await res.json() as any;
      const timestamps = json?.chart?.result?.[0]?.timestamp as number[] | undefined;
      const closes = json?.chart?.result?.[0]?.indicators?.quote?.[0]?.close as number[] | undefined;

      if (timestamps && closes) {
        for (let i = 0; i < timestamps.length; i++) {
          const dateStr = new Date(timestamps[i] * 1000).toISOString().split('T')[0];
          const price = parseFloat(String(closes[i]));
          if (!isNaN(price) && price > 0) {
            priceMap.set(dateStr, price);
          }
        }
      }
    }
  } catch (err) {
    logger.warn(`${LOG_TAG} Failed to fetch Yahoo Finance price history for ${ticker}`, {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  if (priceMap.size > 0) {
    tickerPriceCache.set(cacheKey, { prices: priceMap, expiresAt: Date.now() + CACHE_TTL_MS });
  }

  return priceMap;
}

export async function GET(request: Request) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: 'unauthenticated' }, { status: 401 });
  }

  const userId = session.user.id;
  const dek = await getSessionDEK();
  const { searchParams } = new URL(request.url);

  // Optional filters
  const tickerParam = searchParams.get('ticker');
  const securityIdParam = searchParams.get('securityId');
  const days = Math.min(Math.max(parseInt(searchParams.get('days') ?? '30', 10), 7), 365);

  const startDate = new Date();
  startDate.setDate(startDate.getDate() - days);
  const startStr = startDate.toISOString().split('T')[0];

  // Generate target daily date list
  const dailyDates: string[] = [];
  const curr = new Date(startDate);
  const stop = new Date();
  while (curr <= stop) {
    dailyDates.push(curr.toISOString().split('T')[0]);
    curr.setDate(curr.getDate() + 1);
  }

  try {
    // 1. Get all reportable investment accounts & base currency
    const [userAccounts, settingsRows] = await Promise.all([
      getDb()
        .select()
        .from(accounts)
        .where(eq(accounts.userId, userId)),
      getDb()
        .select({ currency: userSettings.currency })
        .from(userSettings)
        .where(eq(userSettings.userId, userId))
        .limit(1),
    ]);
    const baseCurrency = settingsRows[0]?.currency || 'USD';

    const decryptedAccounts = await decryptRows('accounts', userAccounts, dek);
    const investmentAccounts = filterReportableAccounts(decryptedAccounts).filter((acc) =>
      isInvestmentAccount(acc.type)
    );

    if (investmentAccounts.length === 0) {
      return NextResponse.json({ history: [] });
    }

    const accountIds = investmentAccounts.map((acc) => acc.id);
    const accCurrencyById = new Map(investmentAccounts.map((acc) => [acc.id, acc.currency || 'USD']));

    // 2. Fetch current holdings
    const dbHoldings = await getDb()
      .select()
      .from(holdings)
      .where(inArray(holdings.accountId, accountIds));

    const decryptedHoldings = await decryptRows('holdings', dbHoldings, dek);

    // Filter holdings if specified
    let filteredHoldings = decryptedHoldings;
    if (tickerParam) {
      filteredHoldings = filteredHoldings.filter(
        (h) =>
          (h.tickerOverride ?? '').toUpperCase() === tickerParam.toUpperCase() ||
          h.ticker?.toUpperCase() === tickerParam.toUpperCase()
      );
    }
    if (securityIdParam) {
      filteredHoldings = filteredHoldings.filter((h) => h.securityId === securityIdParam);
    }

    // 3. Fetch snapshots (filter ticker AFTER decrypting since ticker is encrypted at rest)
    const snapshotConditions = [
      eq(holdingSnapshots.userId, userId),
      inArray(holdingSnapshots.accountId, accountIds),
      gte(holdingSnapshots.snapshotDate, startStr),
    ];
    if (securityIdParam) {
      snapshotConditions.push(eq(holdingSnapshots.securityId, securityIdParam));
    }

    const rawSnapshots = await getDb()
      .select()
      .from(holdingSnapshots)
      .where(and(...snapshotConditions))
      .orderBy(asc(holdingSnapshots.snapshotDate));

    const allDecryptedSnapshots = rawSnapshots.length > 0
      ? await decryptRows('holding_snapshots', rawSnapshots, dek)
      : [];
    const decryptedSnapshots = tickerParam
      ? allDecryptedSnapshots.filter((s) => (s.ticker ?? '').toUpperCase() === tickerParam.toUpperCase())
      : allDecryptedSnapshots;

    // Group snapshots by security key
    const snapshotsByKey = new Map<string, typeof decryptedSnapshots>();
    for (const snap of decryptedSnapshots) {
      const key = (snap.ticker ? snap.ticker.toUpperCase() : '') || snap.securityId || snap.name || '';
      if (!snapshotsByKey.has(key)) {
        snapshotsByKey.set(key, []);
      }
      snapshotsByKey.get(key)!.push(snap);
    }

    // 4. Collect unique tickers to fetch Yahoo market price history in parallel
    const uniqueTickers = new Set<string>();
    // ticker → resolved Yahoo price source (public equivalent / proxy table)
    const priceSourceByTicker = new Map<string, string>();
    for (const h of filteredHoldings) {
      const display = (h.tickerOverride ?? '').trim().toUpperCase()
        || (h.ticker ?? '').trim().toUpperCase();
      if (display && !priceSourceByTicker.has(display)) {
        uniqueTickers.add(display);
        priceSourceByTicker.set(display, resolvePriceSourceTicker(display, h.publicEquivalent));
      }
    }

    const tickerPricesMap = new Map<string, Map<string, number>>();
    if (uniqueTickers.size > 0) {
      await Promise.all(
        Array.from(uniqueTickers).map(async (t) => {
          const prices = await fetchTickerDailyPrices(t, days, priceSourceByTicker.get(t));
          if (prices.size > 0) {
            tickerPricesMap.set(t, prices);
          }
        })
      );
    }

    // 5. Build daily point series for each holding
    const groupedHoldings: Record<
      string,
      {
        ticker: string | null;
        name: string | null;
        totalQuantity: number;
        currentPrice: number;
        currentValue: number;
        points: { date: string; price: number; value: number }[];
      }
    > = {};

    for (const h of filteredHoldings) {
      const displayTicker =
        (h.tickerOverride ?? '').trim().toUpperCase() ||
        (h.ticker ?? '').trim().toUpperCase() ||
        null;
      const key = displayTicker || h.securityId || h.name || 'unknown';
      const holdingCurrency = h.currency || accCurrencyById.get(h.accountId) || 'USD';
      const qty = parseFloat(h.quantity) || 0;
      const price = convertCurrency(parseFloat(h.price) || 0, holdingCurrency, baseCurrency);
      const rawVal = h.value != null && String(h.value).trim() !== '' && Number.isFinite(Number(h.value))
        ? Number(h.value)
        : qty * (parseFloat(h.price) || 0);
      const val = convertCurrency(rawVal, holdingCurrency, baseCurrency);

      if (!groupedHoldings[key]) {
        groupedHoldings[key] = {
          ticker: displayTicker,
          name: h.name ?? null,
          totalQuantity: 0,
          currentPrice: price,
          currentValue: 0,
          points: [],
        };
      }

      groupedHoldings[key].totalQuantity += qty;
      groupedHoldings[key].currentValue += val;
      if (price > 0) {
        groupedHoldings[key].currentPrice = price;
      }
    }

    // Generate daily points for each grouped holding
    for (const [key, item] of Object.entries(groupedHoldings)) {
      const tickerUpper = item.ticker?.toUpperCase().trim();
      const rawMarketPrices = tickerUpper ? tickerPricesMap.get(tickerUpper) : undefined;
      const isProxy = Boolean(
        tickerUpper &&
        priceSourceByTicker.get(tickerUpper) &&
        priceSourceByTicker.get(tickerUpper) !== tickerUpper
      );
      const snaps = snapshotsByKey.get(key) || [];

      if (rawMarketPrices && rawMarketPrices.size > 0) {
        // If ticker uses a proxy ETF, scale proxy prices by holding price / latest proxy price
        let proxyScale = 1;
        if (isProxy && item.currentPrice > 0) {
          const sortedDates = Array.from(rawMarketPrices.keys()).sort();
          const latestProxyPrice = sortedDates.length > 0 ? rawMarketPrices.get(sortedDates[sortedDates.length - 1]) : undefined;
          if (latestProxyPrice && latestProxyPrice > 0) {
            proxyScale = item.currentPrice / latestProxyPrice;
          }
        }
        let lastKnownPrice = item.currentPrice;

        // Find the earliest available price to avoid 0 at start
        for (const d of dailyDates) {
          if (rawMarketPrices.has(d)) {
            lastKnownPrice = rawMarketPrices.get(d)! * proxyScale;
            break;
          }
        }

        for (const dateStr of dailyDates) {
          if (rawMarketPrices.has(dateStr)) {
            lastKnownPrice = rawMarketPrices.get(dateStr)! * proxyScale;
          }
          item.points.push({
            date: dateStr,
            price: lastKnownPrice,
            value: Number((item.totalQuantity * lastKnownPrice).toFixed(2)),
          });
        }
      } else if (snaps.length > 0) {
        // Accumulate value across accounts per snapshot date instead of overwriting
        const snapPriceByDate = new Map<string, { totalQty: number; weightedPriceSum: number; value: number }>();
        for (const s of snaps) {
          const sDate = String(s.snapshotDate);
          const sCurrency = accCurrencyById.get(s.accountId) || 'USD';
          const sQty = parseFloat(s.quantity) || 0;
          const sPrice = convertCurrency(parseFloat(s.price) || item.currentPrice, sCurrency, baseCurrency);
          const sVal = convertCurrency(parseFloat(s.value) || sQty * (parseFloat(s.price) || 0), sCurrency, baseCurrency);
          const existing = snapPriceByDate.get(sDate);
          if (existing) {
            existing.totalQty += sQty;
            existing.weightedPriceSum += sPrice * sQty;
            existing.value += sVal;
          } else {
            snapPriceByDate.set(sDate, { totalQty: sQty, weightedPriceSum: sPrice * sQty, value: sVal });
          }
        }

        const firstSnapEntry = snapPriceByDate.get(String(snaps[0].snapshotDate));
        let lastPrice = firstSnapEntry && firstSnapEntry.totalQty > 0
          ? firstSnapEntry.weightedPriceSum / firstSnapEntry.totalQty
          : item.currentPrice;
        let lastVal = firstSnapEntry ? firstSnapEntry.value : item.currentValue;

        for (const dateStr of dailyDates) {
          if (snapPriceByDate.has(dateStr)) {
            const sp = snapPriceByDate.get(dateStr)!;
            lastPrice = sp.totalQty > 0 ? sp.weightedPriceSum / sp.totalQty : item.currentPrice;
            lastVal = sp.value;
          }
          item.points.push({
            date: dateStr,
            price: lastPrice,
            value: Number(lastVal.toFixed(2)),
          });
        }
      } else {
        for (const dateStr of dailyDates) {
          item.points.push({
            date: dateStr,
            price: item.currentPrice,
            value: item.currentValue,
          });
        }
      }
    }

    const history = Object.entries(groupedHoldings).map(([key, { ticker: t, name, points }]) => ({
      key,
      ticker: t,
      name,
      points,
    }));

    return NextResponse.json({ history });
  } catch (error) {
    logger.error(`${LOG_TAG} Error fetching holding history`, {
      error: error instanceof Error ? error.message : String(error),
    });
    return NextResponse.json(
      { error: 'internal_error', message: 'Failed to fetch holding history' },
      { status: 500 }
    );
  }
}
