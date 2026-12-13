'use client';

import { useState, useMemo } from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { buildWealthFlowLink } from '@/lib/utils/deep-links';
import { formatCurrency } from '@/lib/utils/format';
import { formatCompactCurrency, formatPlainPercent } from '@/lib/utils/format';
import { isAssetAccount, isReportableAccount } from '@/lib/utils/account-scope';
import { convertCurrency } from '@/lib/constants/currency-rates';
import { computeNetWorthTotals } from '@/lib/utils/account-scope';
import { formatInTimezone } from '@/lib/utils/timeframe';
import { useUserSettings } from '@/components/user-settings-provider';
import { EstimatePill } from '@/components/net-worth/estimate-pill';
import type { AccountData, ChartPoint } from '@/lib/types/financial';
import { computeMovingAverage, computeMedianFilter } from '@/lib/utils/chart-aggregation';
import { useCardCollapsed } from '@/lib/hooks/use-card-collapsed';
import { SidebarCollapseButton } from '@/components/ui/sidebar-collapse-button';
import { TooltipRow, TooltipHeader } from '@/components/charts/chart-tooltip';
import { ChartHoverTooltip } from '@/components/charts/chart-hover-tooltip';

import {
  ShieldCheck,
  Percent,
  ArrowUpRight,
  ArrowDownRight,
  Info,
  HelpCircle,
  Droplets,
  Flag,
} from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { cn } from '@/lib/utils';

interface ChartResponse {
  data: ChartPoint[];
  summary: {
    current: number;
    previous: number;
    change: number;
    percentChange: number;
  };
}

interface InvestmentHistoryPoint {
  date: string;
  value: number;
}

interface InvestmentHistoryResponse {
  data: InvestmentHistoryPoint[];
  summary: {
    current: number;
    previous: number;
    change: number;
    percentChange: number;
  };
};


const LIQUID_TYPES = new Set([
  'checking', 'savings', 'cash', 'hsachecking', 'investment', 'brokerage',
  'otherinvestment', 'crypto', 'metals',
]);

const MILESTONE_TIERS = [
  0, 10_000, 25_000, 50_000, 75_000, 100_000, 150_000, 200_000, 250_000,
  500_000, 750_000, 1_000_000, 1_500_000, 2_000_000, 2_500_000, 5_000_000, 10_000_000,
];

function formatMilestone(value: number): string {
  return formatCompactCurrency(value);
}

function getNextMilestone(netWorth: number) {
  if (netWorth < 0) {
    return { previous: netWorth, next: 0, label: '$0', previousLabel: formatMilestone(0) };
  }
  for (let i = 0; i < MILESTONE_TIERS.length; i++) {
    if (netWorth < MILESTONE_TIERS[i]) {
      return {
        previous: i > 0 ? MILESTONE_TIERS[i - 1] : 0,
        next: MILESTONE_TIERS[i],
        label: formatMilestone(MILESTONE_TIERS[i]),
        previousLabel: formatMilestone(i > 0 ? MILESTONE_TIERS[i - 1] : 0),
      };
    }
  }
  // Beyond all tiers — round up to next $10M
  const nextTen = Math.ceil(netWorth / 10_000_000) * 10_000_000;
  const target = nextTen === netWorth ? nextTen + 10_000_000 : nextTen;
  return {
    previous: MILESTONE_TIERS[MILESTONE_TIERS.length - 1],
    next: target,
    label: formatMilestone(target),
    previousLabel: formatMilestone(MILESTONE_TIERS[MILESTONE_TIERS.length - 1]),
  };
}

const RATING_THRESHOLDS = [
  { max: 0.35, label: 'Excellent', colorVar: 'var(--status-positive)', badgeClass: 'bg-status-positive/10 text-status-positive border-status-positive/20', barClass: 'bg-status-positive' },
  { max: 0.45, label: 'Good', colorVar: 'var(--chart-2)', badgeClass: 'bg-chart-2/10 text-chart-2 border-chart-2/20', barClass: 'bg-chart-2' },
  { max: 0.55, label: 'Fair', colorVar: 'var(--status-warning)', badgeClass: 'bg-status-warning/10 text-status-warning border-status-warning/20', barClass: 'bg-status-warning' },
  { max: 0.75, label: 'Poor', colorVar: 'var(--chart-3)', badgeClass: 'bg-chart-3/10 text-chart-3 border-chart-3/20', barClass: 'bg-chart-3' },
  { max: Infinity, label: 'Critical', colorVar: 'var(--destructive)', badgeClass: 'bg-destructive/10 text-destructive border-destructive/20', barClass: 'bg-destructive' },
];

function getDebtRatioRating(rawRatio: number) {
  for (const t of RATING_THRESHOLDS) {
    if (rawRatio < t.max) return t;
  }
  return RATING_THRESHOLDS[RATING_THRESHOLDS.length - 1];
}

export function NetWorthSidePanel() {
  const [isCollapsed, setIsCollapsed] = useCardCollapsed('netWorthSidePanel');
  const { settings } = useUserSettings() ?? {};
  const baseCurrency = settings?.currency || 'USD';


  const { data: accounts = [], isLoading: accountsLoading, error: accountsError } = useQuery<AccountData[]>({
    queryKey: ['accounts-all'],
    queryFn: async () => {
      const res = await fetch('/api/accounts?includeHidden=true&includeVirtual=true', { credentials: 'include' });
      if (!res.ok) throw new Error('Failed to fetch accounts');
      return res.json();
    },
    staleTime: 5 * 60 * 1000,
  });

  const { data: chartResponse, isLoading: chartLoading, error: chartError } = useQuery<ChartResponse>({
    queryKey: ['net-worth-chart', '1y'],
    queryFn: async () => {
      const res = await fetch('/api/net-worth/chart?timeframe=1y', { credentials: 'include' });
      if (!res.ok) throw new Error('Failed to fetch net worth chart');
      return res.json();
    },
    staleTime: 5 * 60 * 1000,
  });

  const { data: investResponse, isLoading: investLoading } = useQuery<InvestmentHistoryResponse>({
    queryKey: ['investments-history', '1y'],
    queryFn: async () => {
      const res = await fetch('/api/investments/history?timeframe=1y', { credentials: 'include' });
      if (!res.ok) return { data: [], summary: { current: 0, previous: 0, change: 0, percentChange: 0 } };
      return res.json();
    },
    staleTime: 5 * 60 * 1000,
  });

  const chartData = chartResponse?.data || [];
  const investmentData = investResponse?.data || [];
  const investmentSummary = investResponse?.summary || null;
  const hasEstimated = chartData.some((d: ChartPoint) => d.isSynthetic);

  const loading = accountsLoading || chartLoading;
  const error = (accountsError || chartError) ? 'Failed to fetch net worth data' : null;

  const totals = useMemo(() => {
    // Canonical scoped calculation — includes only reportable (visible, not
    // net-worth-excluded) accounts, currency-converted, matching the chart.
    const todayStr = formatInTimezone(new Date(), settings?.timezone || 'America/New_York');
    return computeNetWorthTotals(accounts, baseCurrency, todayStr);
  }, [accounts, baseCurrency, settings?.timezone]);

  const processedData = useMemo(() => {
    if (chartData.length === 0) return [];
    const targetSpikeDays = 4;
    const targetSmaDays = 7;
    const first = new Date(chartData[0].date + 'T00:00:00Z').getTime();
    const last = new Date(chartData[chartData.length - 1].date + 'T00:00:00Z').getTime();
    const totalDays = (last - first) / (1000 * 60 * 60 * 24);
    const gap = chartData.length > 1 ? totalDays / (chartData.length - 1) : 1;
    const targetPoints = Math.ceil(targetSpikeDays / (gap || 1));
    const windowSize = 2 * targetPoints + 1;
    const maxAllowed = Math.floor(chartData.length * 0.15);
    const finalWindow = Math.min(windowSize, maxAllowed % 2 === 0 ? maxAllowed + 1 : maxAllowed);
    const medianWindow = Math.max(1, finalWindow % 2 === 0 ? finalWindow - 1 : finalWindow);
    const smaTargetPoints = Math.round(targetSmaDays / (gap || 1));
    const maxSmaAllowed = Math.floor(chartData.length * 0.15);
    const finalSmaWindow = Math.min(smaTargetPoints, maxSmaAllowed);
    const smaWindow = Math.max(1, finalSmaWindow);

    const fields: (keyof ChartPoint & string)[] = ['netWorth', 'totalAssets', 'totalLiabilities'];
    const medianFiltered = computeMedianFilter(chartData, fields, medianWindow);
    if (smaWindow > 1) {
      return computeMovingAverage(medianFiltered, fields, smaWindow);
    }
    return medianFiltered;
  }, [chartData]);

  const deltas = useMemo(() => {
    if (chartData.length < 2) return { assets: 0, liabilities: 0, netWorth: 0, pctAssets: 0, pctLiabilities: 0, pctNetWorth: 0 };
    const cur = chartData[chartData.length - 1];
    const prev = chartData[0];
    const dAssets = cur.totalAssets - prev.totalAssets;
    const dLiabilities = cur.totalLiabilities - prev.totalLiabilities;
    const dNetWorth = cur.netWorth - prev.netWorth;
    return {
      assets: dAssets,
      liabilities: dLiabilities,
      netWorth: dNetWorth,
      pctAssets: prev.totalAssets !== 0 ? (dAssets / Math.abs(prev.totalAssets)) * 100 : 0,
      pctLiabilities: prev.totalLiabilities !== 0 ? (dLiabilities / Math.abs(prev.totalLiabilities)) * 100 : 0,
      pctNetWorth: prev.netWorth !== 0 ? (dNetWorth / Math.abs(prev.netWorth)) * 100 : 0,
    };
  }, [chartData]);

  // Debt-to-Asset Ratio & Rating calculation matching old DebtToAssetRatio card
  const { rawRatio, debtPct, rating } = useMemo(() => {
    const raw = totals.totalAssets > 0
      ? totals.totalLiabilities / totals.totalAssets
      : totals.totalLiabilities > 0
        ? Infinity
        : 0;
    return {
      rawRatio: raw,
      debtPct: raw === Infinity ? Infinity : raw * 100,
      rating: getDebtRatioRating(raw),
    };
  }, [totals.totalAssets, totals.totalLiabilities]);

  // Asset proportion calculation
  const assetRatio = useMemo(() => {
    const posAssets = Math.max(0, totals.totalAssets);
    const sum = posAssets + totals.totalLiabilities;
    if (sum === 0) return { assetPct: totals.totalLiabilities > 0 ? 0 : 100, liabilityPct: totals.totalLiabilities > 0 ? 100 : 0 };
    return {
      assetPct: (posAssets / sum) * 100,
      liabilityPct: (totals.totalLiabilities / sum) * 100,
    };
  }, [totals.totalAssets, totals.totalLiabilities]);

  // Liquid vs Illiquid calculation
  const liquidity = useMemo(() => {
    let liquid = 0;
    let illiquid = 0;
    for (const acc of accounts) {
      // Same canonical scope as the totals above so the split can never
      // include hidden / net-worth-excluded accounts (this list is fetched
      // with includeHidden=true for the account tree) or mix currencies.
      if (!isReportableAccount(acc)) continue;
      if (!isAssetAccount(acc.type)) continue;
      const balance = typeof acc.balance === 'string' ? parseFloat(acc.balance) : acc.balance;
      const converted = convertCurrency(balance, acc.currency || 'USD', baseCurrency);
      if (LIQUID_TYPES.has(acc.type.toLowerCase())) {
        liquid += converted;
      } else {
        illiquid += converted;
      }
    }
    const total = liquid + illiquid;
    return {
      liquid,
      illiquid,
      total,
      liquidPct: total > 0 ? (liquid / total) * 100 : 0,
      illiquidPct: total > 0 ? (illiquid / total) * 100 : 0,
    };
  }, [accounts, baseCurrency]);


  // Net Worth Milestone
  const milestone = useMemo(() => {
    const nw = totals.netWorth;
    const ms = getNextMilestone(nw);
    const range = ms.next - ms.previous;
    const progress = range > 0 ? Math.max(0, Math.min(((nw - ms.previous) / range) * 100, 100)) : 0;
    const remaining = ms.next - nw;
    return { ...ms, progress, remaining, netWorth: nw };
  }, [totals.netWorth]);

  if (loading) {
    return (
      <Card className="shadow-sm border border-sidebar-border bg-sidebar rounded-2xl animate-pulse">
        <CardContent className="p-5 space-y-4">
          <div className="h-5 bg-muted/60 rounded w-40" />
          <div className="h-16 bg-card rounded-xl" />
          <div className="h-32 bg-card rounded-xl" />
          <div className="h-24 bg-card rounded-xl" />
        </CardContent>
      </Card>
    );
  }

  if (error) {
    return (
      <Card className="shadow-sm border border-sidebar-border bg-sidebar rounded-2xl">
        <CardContent className="p-5 text-sm text-destructive">
          Failed to load Net Worth summary: {error}
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="relative bg-sidebar border border-sidebar-border rounded-2xl shadow-sm overflow-hidden text-sidebar-foreground">
      <SidebarCollapseButton
        onClick={() => setIsCollapsed(true)}
        label="Collapse overview"
      />

      {!isCollapsed && (
        <div className="p-4 sm:p-5 divide-y divide-sidebar-border/50">
          {/* Section 1: Hero Net Worth */}
          <div className="py-4 first:pt-0 last:pb-0">
            <ChartHoverTooltip
              content={
                <>
                  <TooltipHeader>Total Net Worth Calculation</TooltipHeader>
                  <TooltipRow label="Total Assets" value={formatCurrency(totals.totalAssets, baseCurrency)} color="var(--color-chart-1)" />
                  <TooltipRow label="Total Liabilities" value={formatCurrency(totals.totalLiabilities, baseCurrency)} color="var(--color-destructive)" />
                  <div className="mt-2 border-t border-border/40 pt-1.5">
                    <TooltipRow
                      label="1-Year Growth"
                      value={`${deltas.netWorth >= 0 ? '+' : ''}${formatCurrency(deltas.netWorth, baseCurrency)} (${formatPlainPercent(deltas.pctNetWorth)})`}
                      color={deltas.netWorth >= 0 ? 'var(--color-chart-1)' : 'var(--color-status-negative)'}
                    />
                  </div>
                </>
              }
            >
              <div className="space-y-2 cursor-help">
                <div className="flex items-center justify-between sm:pr-8">
                  <span className="text-xs font-semibold text-muted-foreground uppercase tracking-wider flex items-center gap-1">
                    Total Net Worth
                    <Info className="w-3 h-3 text-muted-foreground/50 hover:text-muted-foreground transition-colors shrink-0" />
                  </span>
                  {hasEstimated ? <EstimatePill /> : null}
                </div>
              <div className="flex flex-col">
                <span className="text-2xl sm:text-3xl font-extrabold text-foreground font-mono blur-number">
                  {formatCurrency(totals.netWorth, baseCurrency)}
                </span>
                <Link
                  href={buildWealthFlowLink({ timeframe: '365d' })}
                  className="inline-flex items-center gap-1.5 mt-1 group hover:opacity-85 transition-opacity"
                  title="View 1-year wealth flow"
                >
                    <div
                      className={cn(
                        'inline-flex items-center gap-0.5 text-[11px] font-bold px-2.5 py-0.5 rounded-full border font-mono',
                        deltas.netWorth >= 0
                          ? 'bg-chart-1/10 text-chart-1 border-chart-1/20'
                          : 'bg-destructive/10 text-destructive border-destructive/20'
                      )}
                    >
                      {deltas.netWorth >= 0 ? <ArrowUpRight className="w-3 h-3" /> : <ArrowDownRight className="w-3 h-3" />}
                      <span className="blur-number">{formatCurrency(Math.abs(deltas.netWorth), baseCurrency)}</span>
                      <span className="opacity-80">({deltas.pctNetWorth >= 0 ? '+' : ''}{formatPlainPercent(deltas.pctNetWorth)})</span>
                    </div>
                    <span className="text-[11px] text-muted-foreground group-hover:text-primary transition-colors">past 1 year</span>
                  </Link>
                </div>
              </div>
            </ChartHoverTooltip>
          </div>

          {/* Section 2: Assets vs Liabilities */}
          <div className="py-4 first:pt-0 last:pb-0">
            <ChartHoverTooltip
              content={
                <>
                  <TooltipHeader>Assets vs. Liabilities</TooltipHeader>
                  <TooltipRow label="Total Assets" value={`${formatCurrency(totals.totalAssets, baseCurrency)} (${formatPlainPercent(assetRatio.assetPct)})`} color="var(--color-chart-1)" />
                  <TooltipRow label="Total Liabilities" value={`${formatCurrency(totals.totalLiabilities, baseCurrency)} (${formatPlainPercent(assetRatio.liabilityPct)})`} color="var(--color-destructive)" />
                  <div className="mt-2 border-t border-border/40 pt-1.5">
                    <TooltipRow label="Net Worth" value={formatCurrency(totals.netWorth, baseCurrency)} color="var(--color-chart-1)" />
                  </div>
                </>
              }
            >
              <div className="space-y-2 cursor-help">
                <div className="flex items-center justify-between text-xs font-bold">
                  <span className="text-foreground flex items-center gap-1">
                    <ShieldCheck className="w-3.5 h-3.5 text-chart-1 shrink-0" />
                    Assets vs. Liabilities
                    <HelpCircle className="w-3 h-3 text-muted-foreground/50 hover:text-muted-foreground transition-colors shrink-0" />
                  </span>
                  <span className="text-muted-foreground font-mono text-[11px]">
                    {formatPlainPercent(assetRatio.assetPct)} / {formatPlainPercent(assetRatio.liabilityPct)}
                  </span>
                </div>
                <div className="h-2.5 w-full bg-muted/50 rounded-full overflow-hidden flex">
                  <div
                    className="h-full bg-chart-1 transition-all duration-500 rounded-l-full"
                    style={{ width: `${assetRatio.assetPct}%` }}
                  />
                  <div
                    className="h-full bg-destructive transition-all duration-500 rounded-r-full"
                    style={{ width: `${assetRatio.liabilityPct}%` }}
                  />
                </div>
              </div>
            </ChartHoverTooltip>
          </div>

          {/* Section 3: Debt to Asset Ratio Rating Card */}
          <div className="py-4 first:pt-0 last:pb-0">
            <ChartHoverTooltip
              content={
                <>
                  <TooltipHeader>Debt-to-Asset Ratio</TooltipHeader>
                  <TooltipRow label="Liabilities" value={formatCurrency(totals.totalLiabilities, baseCurrency)} color="var(--color-destructive)" />
                  <TooltipRow label="Assets" value={formatCurrency(totals.totalAssets, baseCurrency)} color="var(--color-chart-1)" />
                  <TooltipRow label="Ratio" value={debtPct === Infinity ? '>100%' : formatPlainPercent(debtPct)} color="var(--color-primary)" />
                  <div className="mt-2 border-t border-border/40 pt-1.5 space-y-1">
                    <div className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">Benchmark</div>
                    <div className="flex justify-between gap-4 text-[11px] font-mono"><span className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-status-positive" />Excellent: &lt;35%</span><span>Healthy</span></div>
                    <div className="flex justify-between gap-4 text-[11px] font-mono"><span className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-chart-2" />Good: 35% - 45%</span><span>Moderate</span></div>
                    <div className="flex justify-between gap-4 text-[11px] font-mono"><span className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-status-warning" />Fair: 45% - 55%</span><span>Elevated</span></div>
                    <div className="flex justify-between gap-4 text-[11px] font-mono"><span className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-chart-3" />Poor: 55% - 75%</span><span>High Risk</span></div>
                    <div className="flex justify-between gap-4 text-[11px] font-mono"><span className="flex items-center gap-1.5"><span className="w-2 h-2 rounded-full bg-destructive" />Critical: &gt;75%</span><span>Very High</span></div>
                  </div>
                </>
              }
            >
              <div className="space-y-2 cursor-help">
                <div className="flex items-center justify-between text-xs font-bold">
                  <span className="text-foreground flex items-center gap-1">
                    <Percent className="w-3.5 h-3.5 text-primary shrink-0" />
                    Debt-to-Asset Ratio
                    <Info className="w-3 h-3 text-muted-foreground/50 hover:text-muted-foreground transition-colors shrink-0" />
                  </span>
                  <div className="flex items-center gap-2">
                    <span className="text-base font-extrabold text-foreground font-mono blur-number">
                      {debtPct === Infinity ? '>100%' : `${debtPct.toFixed(0)}%`}
                    </span>
                    <span className={cn('text-[11px] font-bold px-2 py-0.5 rounded-full border font-mono', rating.badgeClass)}>
                      {rating.label}
                    </span>
                  </div>
                </div>
                <div className="h-2.5 w-full bg-muted/50 rounded-full overflow-hidden">
                  <div
                    className={cn('h-full transition-all duration-500 rounded-full', rating.barClass)}
                    style={{ width: `${debtPct === Infinity ? 100 : Math.min(debtPct, 100)}%` }}
                  />
                </div>
              </div>
            </ChartHoverTooltip>
          </div>

          {/* Section 4: Liquid vs Illiquid Assets */}
          {liquidity.total > 0 && (
            <div className="py-4 first:pt-0 last:pb-0">
              <ChartHoverTooltip
                content={
                  <>
                    <TooltipHeader>Liquid vs. Illiquid Assets</TooltipHeader>
                    <TooltipRow label="Liquid" value={`${formatCurrency(liquidity.liquid, baseCurrency)} (${formatPlainPercent(liquidity.liquidPct)})`} color="var(--color-chart-2)" />
                    <TooltipRow label="Illiquid" value={`${formatCurrency(liquidity.illiquid, baseCurrency)} (${formatPlainPercent(liquidity.illiquidPct)})`} color="var(--color-chart-4)" />
                    <div className="mt-2 border-t border-border/40 pt-1.5 space-y-1">
                      <div className="text-[11px] font-semibold text-muted-foreground uppercase tracking-wider">Classification</div>
                      <div className="text-[11px] text-muted-foreground">Liquid: Checking, savings, brokerage, crypto, metals</div>
                      <div className="text-[11px] text-muted-foreground">Illiquid: Retirement, real estate, vehicles, HSA, 529</div>
                    </div>
                  </>
                }
              >
                <div className="space-y-2 cursor-help">
                  <div className="flex items-center justify-between text-xs font-bold">
                    <span className="text-foreground flex items-center gap-1">
                      <Droplets className="w-3.5 h-3.5 text-chart-2 shrink-0" />
                      Liquid vs. Illiquid
                      <HelpCircle className="w-3 h-3 text-muted-foreground/50 hover:text-muted-foreground transition-colors shrink-0" />
                    </span>
                    <span className="text-muted-foreground font-mono text-[11px]">
                      {formatPlainPercent(liquidity.liquidPct)} / {formatPlainPercent(liquidity.illiquidPct)}
                    </span>
                  </div>
                  <div className="h-2.5 w-full bg-muted/50 rounded-full overflow-hidden flex">
                    <div
                      className="h-full bg-chart-2 transition-all duration-500 rounded-l-full"
                      style={{ width: `${liquidity.liquidPct}%` }}
                    />
                    <div
                      className="h-full bg-chart-4 transition-all duration-500 rounded-r-full"
                      style={{ width: `${liquidity.illiquidPct}%` }}
                    />
                  </div>
                </div>
              </ChartHoverTooltip>
            </div>
          )}


          {/* Section 5: Net Worth Milestone Tracker */}
          <div className="py-4 first:pt-0 last:pb-0">
            <ChartHoverTooltip
              content={
                <>
                  <TooltipHeader>Net Worth Milestone</TooltipHeader>
                  <TooltipRow label="Current Net Worth" value={formatCurrency(milestone.netWorth, baseCurrency)} color="var(--color-chart-1)" />
                  <TooltipRow label="Previous Milestone" value={milestone.previousLabel} color="var(--color-muted-foreground)" />
                  <TooltipRow label="Next Milestone" value={milestone.label} color="var(--color-primary)" />
                  <div className="mt-2 border-t border-border/40 pt-1.5">
                    <TooltipRow label="Remaining" value={formatCurrency(milestone.remaining, baseCurrency)} color="var(--color-chart-5)" />
                    <TooltipRow label="Progress" value={formatPlainPercent(milestone.progress)} color="var(--color-primary)" />
                  </div>
                </>
              }
            >
              <div className="space-y-2 cursor-help">
                <div className="flex items-center justify-between text-xs font-bold">
                  <span className="text-foreground flex items-center gap-1">
                    <Flag className="w-3.5 h-3.5 text-primary shrink-0" />
                    Next Milestone
                    <Info className="w-3 h-3 text-muted-foreground/50 hover:text-muted-foreground transition-colors shrink-0" />
                  </span>
                  <span className="text-muted-foreground font-mono text-[11px] blur-number">
                    {formatCurrency(milestone.remaining, baseCurrency)} to go
                  </span>
                </div>
                <div className="flex items-baseline justify-between">
                  <span className="text-xl font-bold text-foreground font-mono blur-number">
                    {milestone.label}
                  </span>
                  <span className="inline-flex items-center gap-0.5 text-[11px] font-bold px-2 py-0.5 rounded-full border font-mono bg-primary/10 text-primary border-primary/20">
                    {milestone.progress.toFixed(0)}%
                  </span>
                </div>
                <div className="h-2.5 w-full bg-muted/50 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-primary transition-all duration-500 rounded-full"
                    style={{ width: `${milestone.progress}%` }}
                  />
                </div>
              </div>
            </ChartHoverTooltip>
          </div>
        </div>
      )}
    </div>
  );
}
