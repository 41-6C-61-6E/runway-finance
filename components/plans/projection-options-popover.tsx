'use client';

import { useState } from 'react';
import { SlidersHorizontal, X, RefreshCw } from 'lucide-react';
import { Popover, PopoverTrigger, PopoverContent } from '@/components/ui/popover';
import { Slider } from '@/components/ui/slider';
import type { MonteCarloOptions } from '@/lib/services/monte-carlo';

interface ProjectionOptionsPopoverProps {
  dollarMode: 'real' | 'nominal';
  onToggleDollarMode: (mode: 'real' | 'nominal') => void;
  viewMode: 'deterministic' | 'monte_carlo';
  onToggleViewMode: (mode: 'deterministic' | 'monte_carlo') => void;
  mcModel?: MonteCarloOptions['model'];
  onChangeMcModel?: (model: MonteCarloOptions['model']) => void;
  mcEquityAllocation?: number;
  onChangeMcEquityAllocation?: (pct: number) => void;
  mcTrials?: number;
  onChangeMcTrials?: (n: number) => void;
  onReseedMc?: () => void;
}

export function ProjectionOptionsPopover({
  dollarMode,
  onToggleDollarMode,
  viewMode,
  onToggleViewMode,
  mcModel = 'historical_bootstrap',
  onChangeMcModel,
  mcEquityAllocation = 80,
  onChangeMcEquityAllocation,
  mcTrials = 500,
  onChangeMcTrials,
  onReseedMc,
}: ProjectionOptionsPopoverProps) {
  const [open, setOpen] = useState(false);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="Projection Options"
          className={`p-1.5 rounded-lg border transition-all cursor-pointer ${
            open
              ? 'bg-primary text-primary-foreground border-primary shadow-xs'
              : 'bg-card text-muted-foreground hover:text-foreground border-border hover:bg-muted/80'
          }`}
        >
          <SlidersHorizontal className="w-3.5 h-3.5" />
        </button>
      </PopoverTrigger>

      <PopoverContent align="end" className="w-72 p-4 space-y-4 rounded-2xl shadow-xl border-border bg-card">
        <div className="flex items-center justify-between border-b border-border pb-2.5">
          <div className="flex items-center gap-2 font-bold text-xs text-foreground">
            <SlidersHorizontal className="w-3.5 h-3.5 text-primary" />
            <span>Projection Options</span>
          </div>
          <button
            type="button"
            onClick={() => setOpen(false)}
            className="text-muted-foreground hover:text-foreground p-1 rounded-lg hover:bg-muted transition-colors cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* 1. Valuation Currency */}
        <div className="space-y-1.5">
          <label className="text-[11px] font-bold text-muted-foreground uppercase tracking-wider block">
            Valuation Currency
          </label>
          <div className="grid grid-cols-2 gap-1.5 bg-muted/50 p-1 rounded-xl border border-border">
            <button
              type="button"
              onClick={() => onToggleDollarMode('real')}
              className={`py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer text-center ${
                dollarMode === 'real'
                  ? 'bg-primary text-primary-foreground shadow-2xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              Real (Today's $)
            </button>
            <button
              type="button"
              onClick={() => onToggleDollarMode('nominal')}
              className={`py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer text-center ${
                dollarMode === 'nominal'
                  ? 'bg-primary text-primary-foreground shadow-2xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              Nominal ($)
            </button>
          </div>
          <p className="text-[10px] text-muted-foreground px-0.5">
            {dollarMode === 'real'
              ? "Today's Dollars (Real): Adjusts future balances for inflation to show purchasing power."
              : 'Future Dollars (Nominal): Shows raw estimated dollar amounts in future years.'}
          </p>
        </div>

        {/* 2. Simulation Model */}
        <div className="space-y-1.5">
          <label className="text-[11px] font-bold text-muted-foreground uppercase tracking-wider block">
            Simulation Model
          </label>
          <div className="grid grid-cols-2 gap-1.5 bg-muted/50 p-1 rounded-xl border border-border">
            <button
              type="button"
              onClick={() => onToggleViewMode('deterministic')}
              className={`py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer text-center ${
                viewMode === 'deterministic'
                  ? 'bg-card text-foreground border border-border shadow-2xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              Deterministic
            </button>
            <button
              type="button"
              onClick={() => onToggleViewMode('monte_carlo')}
              className={`py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer text-center ${
                viewMode === 'monte_carlo'
                  ? 'bg-amber-500 text-white shadow-2xs'
                  : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              Monte Carlo
            </button>
          </div>
          <p className="text-[10px] text-muted-foreground px-0.5">
            {viewMode === 'deterministic'
              ? 'Deterministic: Projects net worth using constant expected annual return rates.'
              : `Monte Carlo: Runs ${mcTrials} market trials to model sequence-of-returns risk.`}
          </p>
        </div>

        {/* 3. Monte Carlo Settings (visible when Monte Carlo mode active and callbacks provided) */}
        {viewMode === 'monte_carlo' && onChangeMcModel && (
          <div className="space-y-3 pt-2 border-t border-border">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <label className="text-[11px] font-bold text-muted-foreground uppercase tracking-wider">
                  Market Sampling
                </label>
                {onReseedMc && (
                  <button
                    type="button"
                    onClick={onReseedMc}
                    className="flex items-center gap-1 text-[10px] font-semibold text-primary hover:underline cursor-pointer"
                  >
                    <RefreshCw className="w-3 h-3" />
                    Re-sample
                  </button>
                )}
              </div>
              <div className="grid grid-cols-3 gap-1 bg-muted/50 p-1 rounded-xl border border-border">
                {[
                  { id: 'historical_bootstrap' as const, label: 'Bootstrap' },
                  { id: 'historical_sequence' as const, label: 'Sequence' },
                  { id: 'normal_distribution' as const, label: 'Normal' },
                ].map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => onChangeMcModel(opt.id)}
                    className={`py-1 rounded-lg text-[11px] font-bold transition-all cursor-pointer text-center ${
                      mcModel === opt.id
                        ? 'bg-primary text-primary-foreground shadow-2xs'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {onChangeMcTrials && (
              <div className="space-y-1.5">
                <label className="text-[11px] font-bold text-muted-foreground uppercase tracking-wider block">
                  Simulation Trials
                </label>
                <div className="grid grid-cols-3 gap-1 bg-muted/50 p-1 rounded-xl border border-border">
                  {[250, 500, 1000].map((n) => (
                    <button
                      key={n}
                      type="button"
                      onClick={() => onChangeMcTrials(n)}
                      className={`py-1 rounded-lg text-[11px] font-bold font-mono transition-all cursor-pointer text-center ${
                        mcTrials === n
                          ? 'bg-primary text-primary-foreground shadow-2xs'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      {n}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {onChangeMcEquityAllocation && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="font-bold text-muted-foreground uppercase tracking-wider">Stocks / Bonds</span>
                  <span className="font-mono font-bold text-foreground">
                    {mcEquityAllocation}% / {100 - mcEquityAllocation}%
                  </span>
                </div>
                <Slider
                  value={mcEquityAllocation}
                  min={0}
                  max={100}
                  step={5}
                  onChange={(val) => onChangeMcEquityAllocation(val)}
                  ariaLabel="Stocks to Bonds Allocation"
                />
              </div>
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
