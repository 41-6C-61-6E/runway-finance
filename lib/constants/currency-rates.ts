import { logger } from '@/lib/logger';

export const EXCHANGE_RATES: Record<string, number> = {
  USD: 1.0,
  EUR: 1.09,
  GBP: 1.27,
  CAD: 0.73,
  AUD: 0.66,
  JPY: 0.0064,
  CHF: 1.11,
  CNY: 0.14,
  INR: 0.012,
  SGD: 0.75,
  NZD: 0.60,
  MXN: 0.055,
  BRL: 0.18,
  KRW: 0.00073,
  SEK: 0.095,
  NOK: 0.092,
  HKD: 0.128,
  TWD: 0.031,
  PLN: 0.25,
  ZAR: 0.056,
  PHP: 0.017,
  THB: 0.029,
  VND: 0.000039,
  COP: 0.00024,
  IDR: 0.000063,
  TRY: 0.029,
  ILS: 0.27,
  AED: 0.272,
  MYR: 0.22,
  CZK: 0.043,
  HUF: 0.0027,
  RON: 0.22,
  CLP: 0.0010,
  ARS: 0.0010,
  EGP: 0.020,
  PKR: 0.0036,
  NGN: 0.00063,
};

export function isSupportedCurrency(code: string): boolean {
  if (!code) return false;
  return Object.prototype.hasOwnProperty.call(EXCHANGE_RATES, code.toUpperCase().trim());
}

export function convertCurrency(amount: number, fromCurrency: string, toCurrency: string): number {
  if (!Number.isFinite(amount)) return 0;
  const from = (fromCurrency || 'USD').toUpperCase().trim();
  const to = (toCurrency || 'USD').toUpperCase().trim();
  if (from === to) return amount;

  if (!isSupportedCurrency(from)) {
    logger.warn(`[convertCurrency] Unsupported source currency "${from}", falling back to 1.0 USD rate.`);
  }
  if (!isSupportedCurrency(to)) {
    logger.warn(`[convertCurrency] Unsupported target currency "${to}", falling back to 1.0 USD rate.`);
  }

  const fromRate = EXCHANGE_RATES[from] ?? 1.0;
  const toRate = EXCHANGE_RATES[to] && EXCHANGE_RATES[to] > 0 ? EXCHANGE_RATES[to] : 1.0;

  const usdAmount = amount * fromRate;
  return usdAmount / toRate;
}
