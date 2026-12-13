import { z } from 'zod';
import { getDb } from '@/lib/db';
import { holdings } from '@/lib/db/schema';
import { inArray } from 'drizzle-orm';
import { decryptRows } from '@/lib/crypto';
import { filterReportableAccounts, isInvestmentAccount } from '@/lib/utils/account-scope';
import { convertCurrency } from '@/lib/constants/currency-rates';
import { formatDollar, formatPercent } from '../redact';
import type { FinanceContext } from '@/lib/finance/context';
import type { AskPack } from './index';

export const InvestmentsParams = z.object({}).default({});
export type InvestmentsParams = z.infer<typeof InvestmentsParams>;

export const investmentsPack: AskPack<InvestmentsParams> = {
  id: 'investments',
  label: 'Investment Portfolio',
  href: () => '/investments',
  paramsSchema: InvestmentsParams,
  describe: 'Portfolio asset allocation by account type and top ticker holdings with portfolio %',
  maxTokens: 600,
  async build(ctx: FinanceContext) {
    const baseCurrency = ctx.settings?.currency || 'USD';
    const allAccounts = filterReportableAccounts(await ctx.getAccounts());
    const invAccounts = allAccounts.filter((a) => isInvestmentAccount(a.type));

    if (invAccounts.length === 0) {
      return { text: 'No investment or retirement accounts found.' };
    }

    const accountIds = invAccounts.map((a) => a.id);
    const accountCurrencyMap = new Map(invAccounts.map((a) => [a.id, a.currency || 'USD']));
    const db = getDb();
    const rawHoldings = await db
      .select()
      .from(holdings)
      .where(inArray(holdings.accountId, accountIds));

    const decHoldings = await decryptRows('holdings', rawHoldings, ctx.dek);

    // Allocation by account type
    const allocByType = new Map<string, number>();
    let totalPortfolioVal = 0;
    let totalMarginDebt = 0;

    for (const acc of invAccounts) {
      const bal = typeof acc.balance === 'string' ? parseFloat(acc.balance) : acc.balance;
      const rawBal = Number.isFinite(bal) ? bal : 0;
      const validBal = convertCurrency(rawBal, acc.currency || 'USD', baseCurrency);
      totalPortfolioVal += validBal;
      if (validBal > 0) {
        allocByType.set(acc.type, (allocByType.get(acc.type) || 0) + validBal);
      } else if (validBal < 0) {
        totalMarginDebt += Math.abs(validBal);
      }
    }

    // Ticker breakdown
    const tickerVals = new Map<string, number>();
    for (const h of decHoldings) {
      const ticker = (h.tickerOverride || h.ticker || h.publicEquivalent || '').toUpperCase().trim();
      const rawVal = parseFloat(h.value) || 0;
      const val = convertCurrency(rawVal, accountCurrencyMap.get(h.accountId) || 'USD', baseCurrency);
      if (ticker && val > 0) {
        tickerVals.set(ticker, (tickerVals.get(ticker) || 0) + val);
      }
    }

    const grossLongVal = Array.from(allocByType.values()).reduce((sum, v) => sum + v, 0);

    const lines: string[] = [];
    lines.push('### Investment Portfolio Overview');
    lines.push(`- Total Investable Portfolio (Net): **${formatDollar(totalPortfolioVal)}**`);
    if (totalMarginDebt > 0) {
      lines.push(`- Margin / Negative Cash Offset: **-${formatDollar(totalMarginDebt)}** (Gross Long: ${formatDollar(grossLongVal)})`);
    }

    lines.push('\n**Allocation by Account Type:**');
    lines.push('| Account Type | Balance | % of Portfolio |');
    lines.push('|---|---|---|');
    for (const [type, val] of allocByType.entries()) {
      const pct = grossLongVal > 0 ? (val / grossLongVal) * 100 : 0;
      lines.push(`| ${type} | ${formatDollar(val)} | ${formatPercent(pct)} |`);
    }

    if (tickerVals.size > 0) {
      const sortedTickers = Array.from(tickerVals.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10);

      lines.push('\n**Top Holdings (Tickers and % of Portfolio Only):**');
      lines.push('| Ticker | % of Portfolio |');
      lines.push('|---|---|');
      for (const [ticker, val] of sortedTickers) {
        const pct = grossLongVal > 0 ? (val / grossLongVal) * 100 : 0;
        lines.push(`| ${ticker} | ${formatPercent(pct)} |`);
      }
    } else {
      lines.push('\nNo individual security tickers synced.');
    }

    return { text: lines.join('\n') };
  },
};
