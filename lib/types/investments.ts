/**
 * Shared client-side holdings types for the investments UI.
 *
 * Each component previously re-declared its own `Holding` interface; keep
 * those as thin extensions and use the helper below for ticker resolution.
 */

export interface InvestmentHolding {
  accountId: string;
  accountName?: string;
  institutionName?: string;
  securityId?: string;
  ticker: string | null;
  /** User override for the display ticker (set in the holding detail drawer). */
  tickerOverride?: string | null;
  /** User-assigned public ETF equivalent used as the price source. */
  publicEquivalent?: string | null;
  /**
   * Effective display ticker resolved server-side: tickerOverride (if set
   * and valid) → ticker → null. Prefer this for display & lookups.
   */
  displayTicker?: string | null;
  name: string;
  quantity?: number;
  price?: number;
  value: number;
  costBasis: number | null;
  unrealizedGainLoss: number | null;
  unrealizedReturnPct: number | null;
  portfolioWeight: number;
  currency?: string;
}

/**
 * Effective ticker for a holding: user override → Plaid-reported ticker →
 * user-assigned public equivalent → null. Mirrors server-side
 * `resolveDisplayTicker`.
 */
export function getDisplayTicker(
  holding?: Pick<InvestmentHolding, 'ticker' | 'tickerOverride' | 'displayTicker' | 'publicEquivalent'> | null,
): string | null {
  if (!holding) return null;
  const t = (holding.ticker ?? '').trim().toUpperCase();
  const override = (holding.tickerOverride ?? '').trim().toUpperCase();
  if (override) return override;
  const dt = (holding.displayTicker ?? '').trim().toUpperCase();
  if (dt) return dt;
  if (t) return t;
  const eq = (holding.publicEquivalent ?? '').trim().toUpperCase();
  return eq || null;
}

export function isProxyQuote(
  holding?: Pick<InvestmentHolding, 'ticker' | 'tickerOverride' | 'publicEquivalent'> | null,
  quote?: Pick<QuoteData, 'priceSource'> | null,
): boolean {
  if (!quote?.priceSource) return false;
  const effTicker = (holding?.tickerOverride || holding?.ticker || '').trim().toUpperCase();
  if (!effTicker) return true;
  return quote.priceSource.trim().toUpperCase() !== effTicker;
}

export function computeLiveHoldingValue(
  holding: Pick<InvestmentHolding, 'value' | 'quantity' | 'ticker' | 'tickerOverride' | 'publicEquivalent'>,
  quote?: QuoteData | null,
): number {
  if (!quote?.price || quote.price <= 0) return holding.value;
  if (isProxyQuote(holding, quote)) {
    // Proxy / public-equivalent quotes reflect another security's share price;
    // scale market value by the proxy's daily % change rather than qty * proxyPrice.
    return holding.value * (1 + (quote.changePercent ?? 0) / 100);
  }
  return (holding.quantity ?? 0) * quote.price;
}

export function computeLiveHoldingDayChange(
  holding: Pick<InvestmentHolding, 'value' | 'quantity' | 'price' | 'ticker' | 'tickerOverride' | 'publicEquivalent'>,
  quote?: QuoteData | null,
): number | null {
  if (!quote || quote.change == null) return null;
  if (isProxyQuote(holding, quote)) {
    return holding.value * ((quote.changePercent ?? 0) / 100);
  }
  const qty = holding.quantity != null
    ? holding.quantity
    : (holding.price && holding.price > 0 ? holding.value / holding.price : 0);
  return quote.change * qty;
}

export interface QuoteData {
  ticker: string;
  price: number | null;
  change: number | null;
  changePercent: number | null;
  high52: number | null;
  low52: number | null;
  marketCap: number | null;
  shortName: string | null;
  priceSource?: string;
  error?: string;
}

