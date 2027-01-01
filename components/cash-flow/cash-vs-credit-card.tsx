'use client';

import { useState, useEffect, useMemo, useCallback } from 'react';
import { usePersistentState } from '@/lib/hooks/use-persistent-state';
import { useQuery } from '@tanstack/react-query';

import {
  Area,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip as RechartsTooltip,
  ResponsiveContainer,
  ReferenceLine,
  Line,
  ComposedChart,
} from 'recharts';
import { formatCurrency, formatPlainPercent, formatMultiplier } from '@/lib/utils/format';
import { formatSafeUTCDate } from '@/lib/utils/date';
import { formatChartYAxisCurrency, formatChartXAxisDate, getChartXTicksUnified, formatChartDateRange } from '@/lib/utils/chart-format';
import { ChartTooltip, TooltipRow, TooltipHeader } from '@/components/charts/chart-tooltip';
import { ChartEmptyState } from '@/components/charts/chart-empty-state';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { ChartTimeframeBar } from '@/components/charts/chart-timeframe-bar';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useDateWindow } from '@/lib/hooks/use-date-window';
import { DateWindowNav } from '@/components/charts/date-window-nav';
import { TrendingUp, TrendingDown, Minus, SlidersHorizontal } from 'lucide-react';
import { Switch } from '@/components/ui/switch';
import { getMonthRange } from '@/lib/utils/date-window';

interface HistoryPoint {
  date: string;
  cashOnHand: number;
  creditCardDebt: number;
  netPosition: number;
}

interface AccountInfo {
  id: string;
  name: string;
  balance: number;
}

interface ResponseData {
  current: {
    cashOnHand: number;
    creditCardDebt: number;
    netPosition: number;
    coverageRatio: number | null;
    infiniteCoverage?: boolean;
  };
  history: HistoryPoint[];
  accounts: {
    cash: AccountInfo[];
    credit: AccountInfo[];
  };
}

function formatRatio(ratio: number): string {
  if (!Number.isFinite(ratio)) return '∞';
  return formatMultiplier(ratio);
}

function StatBox({ label, value, change, changePercent, color, icon, className, reverseTrendColor }: {
  label: string;
  value: string;
  change: number | null;
  changePercent: number | null;
  color?: string;
  icon?: React.ReactNode;
  className?: string;
  reverseTrendColor?: boolean;
}) {
  const isPositive = change !== null && change > 0;
  const isNegative = change !== null && change < 0;
  const hasChange = change !== null;

  // When reverseTrendColor is true (liabilities): increase is destructive, decrease is positive
  const isGood = reverseTrendColor ? isNegative : isPositive;
  const isBad = reverseTrendColor ? isPositive : isNegative;
  const trendColorClass = isGood ? 'text-chart-1' : isBad ? 'text-destructive' : 'text-muted-foreground';

  return (
    <div className={`flex flex-col gap-0.5 min-w-0 ${className ?? ''}`}>
      <div className="flex items-center gap-1.5">
        {icon}
        <span className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider truncate">
          {label}
        </span>
      </div>
      <div className="text-xl sm:text-2xl font-bold tabular-nums truncate blur-number" style={color ? { color } : undefined}>
        {value}
      </div>
      {hasChange && (
        <div className="flex items-center gap-1 text-[11px]">
          {isPositive && <TrendingUp className={`w-3 h-3 ${trendColorClass}`} />}
          {isNegative && <TrendingDown className={`w-3 h-3 ${trendColorClass}`} />}
          {change === 0 && <Minus className="w-3 h-3 text-muted-foreground" />}
          <span className={trendColorClass}>
            {formatCurrency(change)} ({isPositive ? '+' : ''}{formatPlainPercent(changePercent, 1)})
          </span>
        </div>
      )}
    </div>
  );
}

export function CashVsCreditCard() {
  const {
    timeframe, setTimeframe,
    windowEnd, setWindowEnd,
    prevWindow, nextWindow, isNextDisabled,
    windowLabel,
    periodOptions,
    showWindowNav,
    dateRange,
  } = useDateWindow('finance:cash-vs-credit:timeframe', 'finance:cash-vs-credit:windowEnd', '1y');

  const [isMobile, setIsMobile] = useState(false);

  useEffect(() => {
    const handleResize = () => setIsMobile(window.innerWidth < 768);
    handleResize();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const [includeSavings, setIncludeSavings] = usePersistentState<boolean>(
    'finance:cash-vs-credit:include-savings',
    true
  );

  const [showNetPosition, setShowNetPosition] = usePersistentState<boolean>(
    'finance:cash-vs-credit:show-net-position',
    true
  );

  const queryParams = useMemo(() => {
    const base = timeframe === 'all' ? 'timeframe=all' : `startDate=${dateRange.start}&endDate=${dateRange.end}`;
    return `${base}&includeSavings=${includeSavings}`;
  }, [timeframe, dateRange.start, dateRange.end, includeSavings]);

  const { data: responseData = null, isLoading: loading, error: queryError } = useQuery<ResponseData>({
    queryKey: ['cash-vs-credit', queryParams],
    queryFn: async () => {
      const res = await fetch(`/api/cash-flow/cash-vs-credit?${queryParams}`, { credentials: 'include' });
      if (!res.ok) throw new Error('Failed to fetch cash vs credit data');
      return res.json();
    },
    staleTime: 5 * 60 * 1000,
  });
  const error = queryError ? (queryError instanceof Error ? queryError.message : 'Unknown error') : null;

  const chartData = useMemo(() => {
    if (!responseData?.history) return [];
    return responseData.history.map((d) => ({
      date: d.date,
      cashOnHand: d.cashOnHand,
      creditCardDebt: -d.creditCardDebt,
      creditDisplay: d.creditCardDebt,
      netPosition: d.netPosition,
    }));
  }, [responseData]);

  const current = responseData?.current;

  const prevValues = useMemo(() => {
    if (!responseData?.history || responseData.history.length < 2) return null;
    const first = responseData.history[0];
    return { cashOnHand: first.cashOnHand, creditCardDebt: first.creditCardDebt, netPosition: first.netPosition };
  }, [responseData]);

  const cashChange = useMemo(() => {
    if (!current || !prevValues) return null;
    return current.cashOnHand - prevValues.cashOnHand;
  }, [current, prevValues]);

  const cashChangePercent = useMemo(() => {
    if (cashChange === null || !prevValues || prevValues.cashOnHand === 0) return null;
    return (cashChange / Math.abs(prevValues.cashOnHand)) * 100;
  }, [cashChange, prevValues]);

  const creditChange = useMemo(() => {
    if (!current || !prevValues) return null;
    return current.creditCardDebt - prevValues.creditCardDebt;
  }, [current, prevValues]);

  const creditChangePercent = useMemo(() => {
    if (creditChange === null || !prevValues || prevValues.creditCardDebt === 0) return null;
    return (creditChange / Math.abs(prevValues.creditCardDebt)) * 100;
  }, [creditChange, prevValues]);

  const netChange = useMemo(() => {
    if (!current || !prevValues) return null;
    return current.netPosition - prevValues.netPosition;
  }, [current, prevValues]);

  const netChangePercent = useMemo(() => {
    if (netChange === null || !prevValues || prevValues.netPosition === 0) return null;
    return (netChange / Math.abs(prevValues.netPosition)) * 100;
  }, [netChange, prevValues]);

  const allValues = useMemo(() => {
    return chartData.flatMap((d) => {
      const vals = [d.cashOnHand, d.creditCardDebt];
      if (showNetPosition) vals.push(d.netPosition);
      return vals;
    });
  }, [chartData, showNetPosition]);
  const minVal = Math.min(...allValues, 0);
  const maxVal = Math.max(...allValues, 1);
  const yDomain: [number, number] = [minVal * 1.15, maxVal * 1.15];

  const formatTick = useCallback((v: number) => {
    return formatChartYAxisCurrency(v, yDomain[0], yDomain[1]);
  }, [yDomain]);

  const formatXTick = useCallback((d: string) => {
    return formatChartXAxisDate(d, timeframe, { isMonthly: timeframe !== '1m' });
  }, [timeframe]);

  const xTicks = useMemo(() => {
    return getChartXTicksUnified(chartData, timeframe, isMobile, 'date');
  }, [chartData, timeframe, isMobile]);

  const CustomTooltip = useCallback(({ active, payload, label }: any) => {
    if (!active || !payload || !payload.length) return null;
    const point = payload[0]?.payload;
    if (!point) return null;
    return (
      <ChartTooltip>
        <TooltipHeader>
          {formatSafeUTCDate(point.date, { month: 'short', day: 'numeric', year: 'numeric' })}
        </TooltipHeader>
        <TooltipRow label="Cash on Hand" value={formatCurrency(point.cashOnHand)} color="var(--color-chart-1)" />
        <TooltipRow label="Credit Card Debt" value={formatCurrency(point.creditDisplay)} color="var(--color-destructive)" />
        {showNetPosition && (
          <TooltipRow label="Net Position" value={formatCurrency(point.netPosition)} color="var(--color-primary)" />
        )}
      </ChartTooltip>
    );
  }, [showNetPosition]);

  if (loading) {
    return (
      <div className="bg-card border border-border rounded-xl shadow-sm">
        <LoadingSpinner category="chart" className="h-[320px] m-5" />
      </div>
    );
  }

  if (error) {
    return (
      <div className="bg-card border border-border rounded-xl shadow-sm">

          <div className="p-5">
            <ChartEmptyState variant="error" error={error} />
          </div>

      </div>
    );
  }

  const hasNoData = !responseData || (responseData.accounts.cash.length === 0 && responseData.accounts.credit.length === 0);

  if (hasNoData) {
    return (
      <div className="bg-card border border-border rounded-xl shadow-sm">

          <div className="p-5">
            <ChartEmptyState variant="nodata" description="Connect checking, savings, or credit card accounts to see your cash vs credit overview" />
          </div>

      </div>
    );
  }

  const hasNoHistory = !chartData || chartData.length === 0;

  return (
    <div className="bg-card border border-border rounded-xl shadow-sm overflow-hidden">

        <>
          <ChartTimeframeBar
            value={timeframe}
            onChange={setTimeframe}
            extraControls={
              <Popover>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 min-h-8 rounded-full text-xs font-semibold border border-border bg-background text-muted-foreground hover:text-foreground hover:bg-muted transition-colors cursor-pointer select-none whitespace-nowrap"
                  >
                    <SlidersHorizontal size={12} className="shrink-0" />
                    <span>Options</span>
                  </button>
                </PopoverTrigger>
                <PopoverContent align="end" className="w-56 p-3 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="include-savings" className="text-xs font-medium text-foreground cursor-pointer select-none">
                      Include Savings
                    </label>
                    <Switch
                      id="include-savings"
                      checked={includeSavings}
                      onCheckedChange={setIncludeSavings}
                    />
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="show-net-position" className="text-xs font-medium text-foreground cursor-pointer select-none">
                      Net Position
                    </label>
                    <Switch
                      id="show-net-position"
                      checked={showNetPosition}
                      onCheckedChange={setShowNetPosition}
                    />
                  </div>
                </PopoverContent>
              </Popover>
            }
            windowNav={
              showWindowNav ? (
                <DateWindowNav
                  prev={prevWindow}
                  next={nextWindow}
                  nextDisabled={isNextDisabled}
                  label={windowLabel}
                  options={periodOptions}
                  currentValue={windowEnd}
                  onSelect={setWindowEnd}
                  timeframe={timeframe}
                />
              ) : undefined
            }
          />

          <div className="px-5 pt-3 pb-4">
            <div className={`grid grid-cols-2 ${showNetPosition ? 'sm:grid-cols-4' : 'sm:grid-cols-3'} gap-0 mb-3 border-b border-border/40 pb-3`}>
              <StatBox
                label="Cash on Hand"
                icon={<span className="w-2 h-2 rounded-full bg-chart-1 shrink-0" aria-hidden="true" />}
                value={formatCurrency(current?.cashOnHand ?? 0)}
                change={cashChange}
                changePercent={cashChangePercent}
                className="pr-4 pb-3 border-r border-b border-border/40 sm:pr-6 sm:pb-0 sm:border-b-0"
              />
              <StatBox
                label="Credit Card Debt"
                icon={<span className="w-2 h-2 rounded-full bg-destructive shrink-0" aria-hidden="true" />}
                value={formatCurrency(current?.creditCardDebt ?? 0)}
                change={creditChange}
                changePercent={creditChangePercent}
                reverseTrendColor={true}
                className="pl-4 pb-3 border-b border-border/40 sm:px-6 sm:pb-0 sm:border-b-0 sm:border-r sm:border-border/40"
              />
              {showNetPosition && (
                <StatBox
                  label="Net Position"
                  icon={<span className="w-2 h-2 rounded-full bg-primary shrink-0" aria-hidden="true" />}
                  value={formatCurrency(current?.netPosition ?? 0)}
                  change={netChange}
                  changePercent={netChangePercent}
                  className="pr-4 pt-3 border-r border-border/40 sm:px-6 sm:pt-0 sm:border-r sm:border-border/40"
                />
              )}
              <div className={`${showNetPosition ? 'pl-4 pt-3 sm:pl-6 sm:pt-0' : 'col-span-2 pt-3 sm:col-span-1 sm:pl-6 sm:pt-0'} flex flex-col gap-0.5 min-w-0`}>
                <div className="flex items-center gap-1.5">
                  <span className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider truncate">
                    Coverage Ratio
                  </span>
                </div>
                <div className="text-xl sm:text-2xl font-bold tabular-nums blur-number text-primary">
                  {current && (current.infiniteCoverage || (current.coverageRatio != null && !Number.isFinite(current.coverageRatio)))
                    ? '∞'
                    : current && current.coverageRatio != null && current.coverageRatio > 0
                      ? formatRatio(current.coverageRatio)
                      : '0x'}
                </div>
                <div className="text-[11px] text-muted-foreground">
                  {current && current.creditCardDebt === 0
                    ? 'No credit card debt'
                    : 'Cash ÷ Credit'}
                </div>
              </div>
            </div>

            {hasNoHistory ? (
              <ChartEmptyState variant="nodata" description="Historical data will appear once account snapshots are available for the selected period" />
            ) : (
              <div className="h-[260px]">
                <div className="h-full w-full overflow-x-auto overflow-y-hidden">
                   <div className="min-w-max h-full px-2 pb-2 relative">
                    <ResponsiveContainer width="100%" height="100%" initialDimension={{ width: 100, height: 100 }}>
                      <ComposedChart data={chartData} margin={{ top: 15, right: 20, left: 10, bottom: 5 }}>
                        <defs>
                          <linearGradient id="cashGrad" x1="0" y1="0" x2="0" y2="1">
                            <stop offset="5%" stopColor="var(--color-chart-1)" stopOpacity={0.45} />
                            <stop offset="95%" stopColor="var(--color-chart-1)" stopOpacity={0.08} />
                          </linearGradient>
                          <linearGradient id="creditGrad" x1="0" y1="0" x2="0" y2="1">
                            <stop offset="5%" stopColor="var(--color-destructive)" stopOpacity={0.35} />
                            <stop offset="95%" stopColor="var(--color-destructive)" stopOpacity={0.05} />
                          </linearGradient>
                        </defs>
                        <CartesianGrid strokeDasharray="3 3" stroke="var(--color-border)" vertical={false} opacity={0.3} />
                        <XAxis
                          dataKey="date"
                          tickLine={false}
                          axisLine={{ stroke: 'var(--color-border)' }}
                          tick={{ fill: 'var(--color-muted-foreground)', fontSize: 11 }}
                          ticks={xTicks}
                          tickFormatter={formatXTick}
                          minTickGap={30}
                        />
                        <YAxis
                          tickLine={false}
                          axisLine={{ stroke: 'var(--color-border)' }}
                          tick={{ fill: 'var(--color-muted-foreground)', fontSize: 11 }}
                          domain={yDomain}
                          tickFormatter={formatTick}
                        />
                        <ReferenceLine y={0} stroke="var(--color-border)" strokeWidth={1} strokeDasharray="3 3" opacity={0.5} />
                        <RechartsTooltip
                          content={<CustomTooltip />}
                          cursor={{ stroke: 'var(--color-chart-1)', strokeWidth: 1, strokeDasharray: '2 2', opacity: 0.3 }}
                        />
                        <Area
                          type="monotone"
                          dataKey="cashOnHand"
                          name="Cash on Hand"
                          fill="url(#cashGrad)"
                          stroke="var(--color-chart-1)"
                          strokeWidth={2}
                          activeDot={{ r: 4 }}
                        />
                        <Area
                          type="monotone"
                          dataKey="creditCardDebt"
                          name="Credit Card Debt"
                          fill="url(#creditGrad)"
                          stroke="var(--color-destructive)"
                          strokeWidth={2}
                          activeDot={{ r: 4 }}
                        />
                        {showNetPosition && (
                          <Line
                            type="monotone"
                            dataKey="netPosition"
                            name="Net Position"
                            stroke="var(--color-primary)"
                            strokeWidth={2}
                            dot={false}
                            activeDot={{ r: 4 }}
                          />
                        )}
                      </ComposedChart>
                    </ResponsiveContainer>
                  </div>
                </div>
              </div>
            )}
          </div>
        </>

    </div>
  );
}
