'use client';

import { useState, useMemo } from 'react';
import { usePersistentState } from '@/lib/hooks/use-persistent-state';
import { PieChart, Pie, Cell, ResponsiveContainer, Tooltip } from 'recharts';
import { formatCurrency } from '@/lib/utils/format';
import { formatCompactCurrency, formatPlainPercent } from '@/lib/utils/format';
import { ChartTooltip, TooltipRow, TooltipHeader } from '@/components/charts/chart-tooltip';
import { ChartEmptyState } from '@/components/charts/chart-empty-state';
import { AppTabs } from '@/components/ui/app-tabs';
import { getDisplayTicker } from '@/lib/types/investments';
import { TaxWrapper, getTaxWrapper } from '@/lib/utils/account-scope';
import { isConstantPriceTicker } from '@/lib/utils/ticker-mappings';

interface Holding {
  accountId: string;
  accountName: string;
  institutionName: string;
  securityId: string;
  ticker: string | null;
  name: string;
  quantity: number;
  price: number;
  value: number;
  costBasis: number | null;
  unrealizedGainLoss: number | null;
  unrealizedReturnPct: number | null;
  portfolioWeight: number;
  currency: string;
}

interface Account {
  id: string;
  name: string;
  balance: number;
  institution: string | null;
  type: string;
  metadata?: any;
}

interface HoldingsAllocationProps {
  holdings: Holding[];
  accounts: Account[];
}

type GroupByOption = 'security' | 'account' | 'taxCategory' | 'assetClass';

// Classify tickers into broad asset classes by name/ticker heuristics
const FIXED_INCOME_TICKERS = new Set([
  'bnd', 'bndx', 'agg', 'shy', 'iei', 'ief', 'tlt', 'tips', 'vtip',
  'lqd', 'hyg', 'mub', 'vgsh', 'vgit', 'vglt', 'vbmfx', 'schz',
  'fxnax', 'fthrx', 'sgov', 'bil', 'shv', 'vcit', 'mbb', 'bsv', 'biv', 'blv',
]);

const EQUITY_KEYWORDS = [
  'stock', 'equity', 'index', 's&p', 'growth', 'value', 'cap', 'etf', 'fund', 'trust', 'shares',
];

const getAssetClass = (ticker: string | null, name: string): string => {
  const t = (ticker ?? '').trim().toLowerCase();
  const n = name.toLowerCase();
  if (
    isConstantPriceTicker(ticker) ||
    t === 'cash' ||
    t === 'usd' ||
    n.includes('cash') ||
    n.includes('money market') ||
    n.includes('settlement') ||
    n.includes('sweep') ||
    n.includes('stable value') ||
    n.includes('usd')
  ) {
    return 'Cash';
  }
  if (
    FIXED_INCOME_TICKERS.has(t) ||
    n.includes('bond') ||
    n.includes('treasury') ||
    n.includes('fixed income') ||
    n.includes('income fund') ||
    n.includes('credit') ||
    n.includes('municipal')
  ) {
    return 'Fixed Income';
  }
  if (n.includes('real estate') || n.includes('reit') || t === 'vnq' || t === 'o') {
    return 'Real Estate';
  }
  if (n.includes('commodity') || n.includes('gold') || n.includes('oil') || t === 'gld' || t === 'slv') {
    return 'Commodities';
  }
  if (t || EQUITY_KEYWORDS.some((kw) => n.includes(kw))) {
    return 'Equities';
  }
  return 'Unclassified / Other';
};

interface ChartItem {
  name: string;
  /** Fund/security display name (used by "By Asset"). */
  fundName?: string;
  /** Ticker symbol (used by "By Asset"). */
  ticker?: string;
  value: number;
  percentage: number;
  color: string;
}

const WRAPPER_COLORS: Record<TaxWrapper, string> = {
  'Tax-Free':     'var(--color-chart-1)',
  'Tax-Deferred': 'var(--color-chart-2)',
  'Taxable':      'var(--color-chart-4)',
  'Other':        'var(--color-muted-foreground)',
};

export function HoldingsAllocation({ holdings, accounts }: HoldingsAllocationProps) {
  const [groupBy, setGroupBy] = usePersistentState<GroupByOption>(
    'finance:investments:allocation:groupBy',
    'security'
  );
  const [showAll, setShowAll] = usePersistentState<boolean>(
    'finance:investments:allocation:showAll',
    false
  );

  const accountMap = useMemo(() => {
    const m = new Map<string, Account>();
    for (const acc of accounts) {
      m.set(acc.id, acc);
    }
    return m;
  }, [accounts]);

  const positiveHoldings = useMemo(() => holdings.filter((h) => h.value > 0), [holdings]);
  const marginTotal = useMemo(
    () => holdings.filter((h) => h.value < 0).reduce((sum, h) => sum + Math.abs(h.value), 0),
    [holdings]
  );

  const { chartData, effectiveTotalValue, totalGroupedCount } = useMemo((): {
    chartData: ChartItem[];
    effectiveTotalValue: number;
    totalGroupedCount: number;
  } => {
    if (positiveHoldings.length === 0 && accounts.length === 0) {
      return { chartData: [], effectiveTotalValue: 0, totalGroupedCount: 0 };
    }

    const groupedValues: Record<string, number> = {};
    const holdingsByAccount: Record<string, number> = {};

    // For "By Asset": remember the fund name + ticker for each security key.
    const securityMeta: Record<string, { name: string; ticker: string | null }> = {};

    const addAccountToTaxWrapper = (acc: Account | undefined, fallbackName: string, amount: number) => {
      if (amount <= 0) return;
      const type = acc?.type || 'investment';
      const name = acc?.name || fallbackName || '';

      let rothPct: number | null = null;
      if (acc?.metadata) {
        try {
          const meta = typeof acc.metadata === 'string' ? JSON.parse(acc.metadata) : acc.metadata;
          if (typeof meta?.rothPercentage === 'number' && Number.isFinite(meta.rothPercentage)) {
            rothPct = Math.max(0, Math.min(100, meta.rothPercentage));
          }
        } catch {}
      }

      if (rothPct !== null) {
        const rothVal = amount * (rothPct / 100);
        const nonRothVal = amount * (1 - rothPct / 100);

        if (rothVal > 0) groupedValues['Tax-Free'] = (groupedValues['Tax-Free'] ?? 0) + rothVal;

        if (nonRothVal > 0) {
          const nonRothWrapper = getTaxWrapper({
            type,
            name: name.replace(/roth/gi, ''),
            metadata: null,
          });
          const finalNonRothWrapper = nonRothWrapper === 'Tax-Free' ? 'Tax-Deferred' : nonRothWrapper;
          groupedValues[finalNonRothWrapper] = (groupedValues[finalNonRothWrapper] ?? 0) + nonRothVal;
        }
        return;
      }

      const wrapper = getTaxWrapper({ type, name, metadata: acc?.metadata });
      groupedValues[wrapper] = (groupedValues[wrapper] ?? 0) + amount;
    };

    for (const h of positiveHoldings) {
      holdingsByAccount[h.accountId] = (holdingsByAccount[h.accountId] ?? 0) + h.value;

      let key = 'Other';

      if (groupBy === 'security') {
        key = getDisplayTicker(h) || h.name || 'Other';
        if (getDisplayTicker(h)) {
          if (!securityMeta[key]) {
            securityMeta[key] = { name: h.name, ticker: getDisplayTicker(h) };
          }
        } else {
          securityMeta[key] = { name: h.name, ticker: null };
        }
      } else if (groupBy === 'account') {
        key = `${h.institutionName} - ${h.accountName}`;
      } else if (groupBy === 'taxCategory') {
        addAccountToTaxWrapper(accountMap.get(h.accountId), h.accountName, h.value);
        continue;
      } else if (groupBy === 'assetClass') {
        key = getAssetClass(getDisplayTicker(h), h.name);
      }

      groupedValues[key] = (groupedValues[key] || 0) + h.value;
    }

    // Include unallocated account cash in Account & Tax Wrapper views when account balance exceeds positive holdings.
    if (groupBy === 'account' || groupBy === 'taxCategory') {
      for (const acc of accounts) {
        const heldSum = holdingsByAccount[acc.id] ?? 0;
        if (typeof acc.balance === 'number' && acc.balance > heldSum + 0.01) {
          const unallocatedCash = acc.balance - heldSum;
          if (groupBy === 'account') {
            const label = acc.institution ? `${acc.institution} - ${acc.name}` : acc.name;
            groupedValues[label] = (groupedValues[label] || 0) + unallocatedCash;
          } else {
            addAccountToTaxWrapper(acc, acc.name, unallocatedCash);
          }
        }
      }
    }

    const totalSliceValue = Object.values(groupedValues).reduce((s, v) => s + v, 0);
    if (totalSliceValue <= 0) return { chartData: [], effectiveTotalValue: 0, totalGroupedCount: 0 };

    const items: ChartItem[] = Object.entries(groupedValues).map(([name, value]) => {
      const meta = groupBy === 'security' ? securityMeta[name] : undefined;
      return {
        name,
        fundName: meta?.name,
        ticker: meta?.ticker ?? undefined,
        value,
        percentage: (value / totalSliceValue) * 100,
        color: '',
      };
    });

    // Sort descending
    items.sort((a, b) => b.value - a.value);

    let finalItems: typeof items = [];
    const INITIAL_LIMIT = 6;
    if (items.length > INITIAL_LIMIT + 1 && groupBy !== 'taxCategory' && groupBy !== 'assetClass' && !showAll) {
      finalItems = items.slice(0, INITIAL_LIMIT);
      const otherValue = items.slice(INITIAL_LIMIT).reduce((sum, item) => sum + item.value, 0);
      const otherPct = (otherValue / totalSliceValue) * 100;
      finalItems.push({
        name: `+${items.length - INITIAL_LIMIT} more`,
        value: otherValue,
        percentage: otherPct,
        color: '',
        fundName: undefined,
        ticker: undefined,
      });
    } else {
      finalItems = items;
    }

    return {
      effectiveTotalValue: totalSliceValue,
      totalGroupedCount: items.length,
      chartData: finalItems.map((item, idx) => ({
        ...item,
        color: groupBy === 'taxCategory' && WRAPPER_COLORS[item.name as TaxWrapper]
          ? WRAPPER_COLORS[item.name as TaxWrapper]
          : item.name === 'Other Assets' || item.name === 'Unclassified / Other'
          ? 'var(--color-muted-foreground)'
          : `var(--color-chart-${(idx % 5) + 1})`,
      })),
    };
  }, [positiveHoldings, accounts, groupBy, accountMap, showAll]);

  const totalValue = effectiveTotalValue;

  if (holdings.length === 0) {
    return (
      <div className="bg-card border border-border rounded-xl shadow-sm">
        <div className="p-5">
          <ChartEmptyState variant="nodata" description="No allocation data available" />
        </div>
      </div>
    );
  }

  const groupOptions: { value: GroupByOption; label: string }[] = [
    { value: 'security', label: 'Asset' },
    { value: 'account', label: 'Account' },
    { value: 'assetClass', label: 'Class' },
    { value: 'taxCategory', label: 'Wrapper' },
  ];

  return (
    <div className="bg-card border border-border rounded-xl shadow-sm flex flex-col h-full">
      <div className="flex-1 flex flex-col p-4 sm:p-5">
        {/* Secondary Controls: Grouping Filter */}
          <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wider select-none">
                Group by
              </span>
              <AppTabs
                tabs={groupOptions.map((opt) => ({ id: opt.value, label: opt.label }))}
                activeTab={groupBy}
                onChange={(tabId) => setGroupBy(tabId as GroupByOption)}
                variant="pills"
                size="sm"
                aria-label="Group holdings by"
              />
            </div>
          </div>

          <div className="flex-1 flex flex-col sm:flex-row items-center justify-center gap-4 min-h-[240px]">
            {/* Donut Chart */}
            <div className="w-52 h-52 shrink-0 relative">
              <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
                <span className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider">Total</span>
                <span className="text-sm font-bold text-foreground blur-number">
                  {formatCompactCurrency(totalValue)}
                </span>
              </div>
              <ResponsiveContainer width="100%" height="100%" minWidth={0} minHeight={0} initialDimension={{ width: 100, height: 100 }}>
                <PieChart>
                  <Pie
                    data={chartData}
                    dataKey="value"
                    nameKey="name"
                    cx="50%"
                    cy="50%"
                    innerRadius="65%"
                    outerRadius="85%"
                    paddingAngle={1}
                    cornerRadius={3}
                    stroke="none"
                  >
                    {chartData.map((entry, index) => (
                      <Cell key={`cell-${index}`} fill={entry.color} />
                    ))}
                  </Pie>
                  <Tooltip
                    content={({ active, payload }) => {
                      if (!active || !payload || !payload.length) return null;
                      const d = payload[0].payload as ChartItem;
                      return (
                        <ChartTooltip>
                          <TooltipHeader>
                            <div className="flex items-center gap-1.5">
                              <span className="w-2.5 h-2.5 rounded-full" style={{ background: d.color }} />
                              <span>{d.name}</span>
                            </div>
                          </TooltipHeader>
                          <TooltipRow label="Value" value={formatCurrency(d.value)} />
                          <TooltipRow label="Portfolio %" value={formatPlainPercent(d.percentage)} />
                        </ChartTooltip>
                      );
                    }}
                  />
                </PieChart>
              </ResponsiveContainer>
            </div>

            {/* Legend Details */}
            <div className="flex-1 w-full flex flex-col justify-center min-w-0">
              <div className="space-y-2 max-h-[200px] sm:max-h-[220px] overflow-y-auto pr-1">
                {chartData.map((item, idx) => (
                  <div key={idx} className="flex items-center justify-between text-xs py-0.5 border-b border-border/10">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="w-2.5 h-2.5 rounded-sm shrink-0" style={{ background: item.color }} />
                      {groupBy === 'security' ? (
                        item.ticker ? (
                          <span className="flex items-center gap-1.5 min-w-0" title={`${item.fundName ?? ''} (${item.ticker})`.trim()}>
                            <span className="font-semibold font-mono text-foreground shrink-0">{item.ticker}</span>
                            {item.fundName && item.fundName !== item.ticker ? (
                              <span className="truncate text-foreground/80">{item.fundName}</span>
                            ) : null}
                          </span>
                        ) : (
                          <span className="truncate text-foreground/80" title={item.fundName ?? item.name}>{item.fundName ?? item.name}</span>
                        )
                      ) : (
                        <span className="text-muted-foreground truncate" title={item.name}>{item.name}</span>
                      )}
                    </div>
                    <div className="flex items-center gap-3 shrink-0 ml-2 font-medium">
                      <span className="text-foreground font-mono tabular-nums blur-number">{formatCurrency(item.value)}</span>
                      <span className="text-muted-foreground/80 font-mono w-10 text-right tabular-nums">{formatPlainPercent(item.percentage)}</span>
                    </div>
                  </div>
                ))}
              </div>
              {groupBy === 'security' || groupBy === 'account' ? (
                totalGroupedCount > 7 && (
                  <div className="pt-2 mt-1 border-t border-border/30 shrink-0">
                    <button
                      type="button"
                      onClick={() => setShowAll(!showAll)}
                      className="text-xs font-semibold text-primary hover:text-primary/80 transition-colors w-full text-center py-1 rounded hover:bg-primary/5 cursor-pointer"
                    >
                      {showAll
                        ? 'Show less'
                        : `Show all ${totalGroupedCount} ${groupBy === 'account' ? 'accounts' : 'holdings'}`}
                    </button>
                  </div>
                )
              ) : null}
              {marginTotal > 0 ? (
                <p className="pt-1 text-[10px] text-muted-foreground text-right tabular-nums">
                  Excludes {formatCurrency(marginTotal)} margin / short balance
                </p>
              ) : null}
            </div>
          </div>
        </div>
    </div>
  );
}
