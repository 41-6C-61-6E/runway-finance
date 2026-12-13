'use client';

import { useState, useEffect, useMemo } from 'react';
import { runRetirementSimulation, EnginePlan } from '@/lib/services/retirement-engine';
import { DEFAULT_2026_RULES } from '@/lib/constants/retirement-defaults';
import { buildEnginePlan } from '@/lib/utils/build-engine-plan';
import { getSsClaimingMultiplier, calculateSpousalSsMultiplier } from '@/lib/utils/social-security';
import { formatCurrency } from '@/lib/utils/format';
import { formatCompactCurrency } from '@/lib/utils/format';
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip as RechartsTooltip,
  ResponsiveContainer,
  CartesianGrid,
  Legend,
  ReferenceLine,
} from 'recharts';
import {
  HeartHandshake,
  CheckCircle2,
  Calendar,
  DollarSign,
  TrendingUp,
  Sparkles,
  ShieldCheck,
  Zap,
  Info,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { CollapsibleCardHeader } from '@/components/ui/collapsible-card-header';
import { Slider } from '@/components/ui/slider';
import { useCardCollapsed } from '@/lib/hooks/use-card-collapsed';
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip';

import { ProjectionOptionsPopover } from './projection-options-popover';

interface SocialSecurityTabProps {
  plan: any;
  onUpdatePlan?: (updates: any) => void;
  dollarMode?: 'real' | 'nominal';
  onToggleDollarMode?: (mode: 'real' | 'nominal') => void;
  viewMode?: 'deterministic' | 'monte_carlo';
  onToggleViewMode?: (mode: 'deterministic' | 'monte_carlo') => void;
}

export function SocialSecurityTab({
  plan,
  onUpdatePlan,
  dollarMode = 'real',
  onToggleDollarMode = () => {},
  viewMode = 'deterministic',
  onToggleViewMode = () => {},
}: SocialSecurityTabProps) {
  const [primaryAge, setPrimaryAge] = useState<number>(Number(plan?.primarySsStartAge) || 67);
  const [spouseAge, setSpouseAge] = useState<number>(Number(plan?.spouseSsStartAge) || 67);
  const [enableSpousal, setEnableSpousal] = useState<boolean>(plan?.enableSpousalSsBenefit !== false);

  // Editable Base Monthly Benefit (PIA at FRA) State
  const [primaryMonthlyPIAInput, setPrimaryMonthlyPIAInput] = useState<string>(
    plan?.primarySsMonthlyAmount !== undefined && plan?.primarySsMonthlyAmount !== null ? String(plan.primarySsMonthlyAmount) : '2500'
  );
  const [spouseMonthlyPIAInput, setSpouseMonthlyPIAInput] = useState<string>(
    plan?.spouseSsMonthlyAmount !== undefined && plan?.spouseSsMonthlyAmount !== null ? String(plan.spouseSsMonthlyAmount) : '2000'
  );

  useEffect(() => {
    if (plan) {
      setPrimaryAge(Number(plan.primarySsStartAge) || 67);
      setSpouseAge(Number(plan.spouseSsStartAge) || 67);
      setEnableSpousal(plan.enableSpousalSsBenefit !== false);
      setPrimaryMonthlyPIAInput(
        plan.primarySsMonthlyAmount !== undefined && plan.primarySsMonthlyAmount !== null ? String(plan.primarySsMonthlyAmount) : '2500'
      );
      setSpouseMonthlyPIAInput(
        plan.spouseSsMonthlyAmount !== undefined && plan.spouseSsMonthlyAmount !== null ? String(plan.spouseSsMonthlyAmount) : '2000'
      );
    }
  }, [plan]);

  const [isOverviewCollapsed, setIsOverviewCollapsed] = useCardCollapsed('ss_overview');
  const [isTrajectoryCollapsed, setIsTrajectoryCollapsed] = useCardCollapsed('ss_trajectory');
  const [isTaxabilityCollapsed, setIsTaxabilityCollapsed] = useCardCollapsed('ss_taxability');

  const primaryMonthlyPIA = parseFloat(primaryMonthlyPIAInput) || 0;
  const spouseMonthlyPIA = parseFloat(spouseMonthlyPIAInput) || 0;
  const isMfj = plan?.filingStatus === 'married_joint' || Boolean(plan?.hasSpouse);

  // Helper to convert DB plan to EnginePlan object
  const buildEnginePlanHelper = (customPrimaryAge: number, customSpouseAge: number) => {
    return buildEnginePlan(plan, {
      primarySsStartAge: customPrimaryAge,
      spouseSsStartAge: customSpouseAge,
      primarySsMonthlyAmount: primaryMonthlyPIA,
      spouseSsMonthlyAmount: spouseMonthlyPIA,
      enableSpousalSsBenefit: enableSpousal,
    });
  };

  const primaryMonthlyAmount = primaryMonthlyPIA * getSsClaimingMultiplier(primaryAge);
  const spouseOwnMonthly = spouseMonthlyPIA * getSsClaimingMultiplier(spouseAge);
  const spouseSpousalMonthly =
    enableSpousal && isMfj && primaryMonthlyPIA > 0
      ? primaryMonthlyPIA * 0.5 * calculateSpousalSsMultiplier(spouseAge)
      : 0;
  const spouseUsesSpousal = spouseSpousalMonthly > spouseOwnMonthly;
  const spouseDisplayMult = spouseUsesSpousal
    ? calculateSpousalSsMultiplier(spouseAge)
    : getSsClaimingMultiplier(spouseAge);
  const spouseMonthlyAmount = Math.max(spouseOwnMonthly, spouseSpousalMonthly);
  const totalAnnualHouseholdSS = (primaryMonthlyAmount + (isMfj ? spouseMonthlyAmount : 0)) * 12;

  // Run simulations for trajectories
  const simSelected = useMemo(() => runRetirementSimulation(buildEnginePlanHelper(primaryAge, spouseAge)), [primaryAge, spouseAge, enableSpousal, primaryMonthlyPIA, spouseMonthlyPIA, plan]);
  const sim62 = useMemo(() => runRetirementSimulation(buildEnginePlanHelper(62, 62)), [primaryMonthlyPIA, spouseMonthlyPIA, enableSpousal, plan]);
  const sim67 = useMemo(() => runRetirementSimulation(buildEnginePlanHelper(67, 67)), [primaryMonthlyPIA, spouseMonthlyPIA, enableSpousal, plan]);
  const sim70 = useMemo(() => runRetirementSimulation(buildEnginePlanHelper(70, 70)), [primaryMonthlyPIA, spouseMonthlyPIA, enableSpousal, plan]);

  const chartData = useMemo(() => {
    const inflationRate = (plan?.settings?.fixedInflationRate ?? 3.0) / 100;
    const years62 = sim62.yearlyResults;
    const years67 = sim67.yearlyResults;
    const years70 = sim70.yearlyResults;
    const yearsSelected = simSelected.yearlyResults;

    let cum62 = 0;
    let cum67 = 0;
    let cum70 = 0;
    let cumSel = 0;

    return yearsSelected.map((y, idx) => {
      const discountFactor = dollarMode === 'real' ? Math.pow(1 + inflationRate, idx) : 1;
      cum62 += (years62[idx]?.ssIncome || 0) / discountFactor;
      cum67 += (years67[idx]?.ssIncome || 0) / discountFactor;
      cum70 += (years70[idx]?.ssIncome || 0) / discountFactor;
      cumSel += (y.ssIncome || 0) / discountFactor;

      return {
        age: y.primaryAge,
        claim62: Math.round(cum62),
        claim67: Math.round(cum67),
        claim70: Math.round(cum70),
        selected: Math.round(cumSel),
      };
    });
  }, [sim62, sim67, sim70, simSelected, dollarMode, plan]);

  const updatePlanParameters = (overrides?: Partial<{
    primarySsMonthlyAmount: string;
    spouseSsMonthlyAmount: string;
    primarySsStartAge: number;
    spouseSsStartAge: number;
    enableSpousalSsBenefit: boolean;
  }>) => {
    if (!onUpdatePlan) return;
    onUpdatePlan({
      primarySsMonthlyAmount: overrides?.primarySsMonthlyAmount ?? primaryMonthlyPIAInput,
      spouseSsMonthlyAmount: overrides?.spouseSsMonthlyAmount ?? spouseMonthlyPIAInput,
      primarySsStartAge: overrides?.primarySsStartAge ?? primaryAge,
      spouseSsStartAge: overrides?.spouseSsStartAge ?? spouseAge,
      enableSpousalSsBenefit: overrides?.enableSpousalSsBenefit ?? enableSpousal,
    });
  };

  return (
    <div className="space-y-6">
      {/* Header KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-card border border-border p-4 rounded-2xl shadow-sm space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-muted-foreground">Primary Claiming</span>
            <Calendar className="w-4 h-4 text-primary" />
          </div>
          <div className="text-xl font-bold font-mono text-foreground flex items-baseline gap-2">
            Age {primaryAge}
          </div>
          <span className="text-[10px] text-muted-foreground block font-medium">
            {(getSsClaimingMultiplier(primaryAge) * 100).toFixed(0)}% of Full PIA
          </span>
        </div>

        <div className="bg-card border border-border p-4 rounded-2xl shadow-sm space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-muted-foreground">Primary Payout</span>
            <DollarSign className="w-4 h-4 text-emerald-500" />
          </div>
          <div className="text-xl font-bold font-mono text-emerald-500">
            {formatCurrency(primaryMonthlyAmount)}<span className="text-xs font-normal text-muted-foreground">/mo</span>
          </div>
          <span className="text-[10px] text-muted-foreground block font-mono">
            PIA: {formatCurrency(primaryMonthlyPIA)}/mo
          </span>
        </div>

        {isMfj && (
          <div className="bg-card border border-border p-4 rounded-2xl shadow-sm space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold text-muted-foreground">Spouse Payout</span>
              <HeartHandshake className="w-4 h-4 text-purple-500" />
            </div>
            <div className="text-xl font-bold font-mono text-purple-500">
              {formatCurrency(spouseMonthlyAmount)}<span className="text-xs font-normal text-muted-foreground">/mo</span>
            </div>
            <span className="text-[10px] text-muted-foreground block font-medium">
              Age {spouseAge} ({(spouseDisplayMult * 100).toFixed(0)}% {spouseUsesSpousal ? 'Spousal' : 'PIA'})
            </span>
          </div>
        )}

        <div className="bg-card border border-border p-4 rounded-2xl shadow-sm space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-muted-foreground">Household Total</span>
            <TrendingUp className="w-4 h-4 text-indigo-500" />
          </div>
          <div className="text-xl font-bold font-mono text-foreground">
            {formatCurrency(totalAnnualHouseholdSS)}<span className="text-xs font-normal text-muted-foreground">/yr</span>
          </div>
          <span className="text-[10px] text-muted-foreground block">
            Annual COLA-adjusted
          </span>
        </div>
      </div>

      {/* SECTION 1: INTERACTIVE CLAIMING AGE & BASE BENEFIT CONTROLS */}
      <div className="bg-card border border-border rounded-2xl shadow-sm overflow-hidden">
        <CollapsibleCardHeader
          title="Social Security Claiming Strategy"
          description="Configure base PIA benefits at Full Retirement Age (67) and optimize claiming ages (62 to 70)"
          icon={HeartHandshake}
          isCollapsed={isOverviewCollapsed}
          onToggle={() => setIsOverviewCollapsed(!isOverviewCollapsed)}
        />

        {!isOverviewCollapsed && (
          <div className="p-5 space-y-5">
            {/* Base PIA Inputs */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 bg-muted/20 border border-border p-4 rounded-xl">
              <div className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                    Primary Benefit at FRA (Age 67)
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <Info className="w-3.5 h-3.5 text-muted-foreground hover:text-foreground cursor-pointer" />
                      </TooltipTrigger>
                      <TooltipContent>
                        Your estimated Primary Insurance Amount (PIA) at Full Retirement Age (67) from ssa.gov.
                      </TooltipContent>
                    </Tooltip>
                  </label>
                </div>
                <div className="relative">
                  <span className="absolute left-3 top-2 text-xs text-muted-foreground">$</span>
                  <input
                    type="number"
                    value={primaryMonthlyPIAInput}
                    onChange={(e) => {
                      setPrimaryMonthlyPIAInput(e.target.value);
                      updatePlanParameters({ primarySsMonthlyAmount: e.target.value });
                    }}
                    className="w-full bg-background border border-border rounded-lg pl-7 pr-3 py-1.5 text-xs font-mono font-bold text-foreground focus:ring-1 focus:ring-primary"
                    placeholder="2500"
                  />
                </div>
              </div>

              {isMfj ? (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                      Spouse Benefit at FRA (Age 67)
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <Info className="w-3.5 h-3.5 text-muted-foreground hover:text-foreground cursor-pointer" />
                        </TooltipTrigger>
                        <TooltipContent>
                          Spouse's earned PIA from ssa.gov. If spousal benefit is enabled, spouse receives at least 50% of primary PIA.
                        </TooltipContent>
                      </Tooltip>
                    </label>
                  </div>
                  <div className="relative">
                    <span className="absolute left-3 top-2 text-xs text-muted-foreground">$</span>
                    <input
                      type="number"
                      value={spouseMonthlyPIAInput}
                      onChange={(e) => {
                        setSpouseMonthlyPIAInput(e.target.value);
                        updatePlanParameters({ spouseSsMonthlyAmount: e.target.value });
                      }}
                      className="w-full bg-background border border-border rounded-lg pl-7 pr-3 py-1.5 text-xs font-mono font-bold text-foreground focus:ring-1 focus:ring-purple-500"
                      placeholder="2000"
                    />
                  </div>
                </div>
              ) : (
                <div className="flex items-center p-3 bg-card border border-border rounded-lg text-xs text-muted-foreground">
                  Filing status is Single. Enable spouse under Profile to configure spouse benefits.
                </div>
              )}
            </div>

            {/* Claiming Age Sliders */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6 bg-card p-4 rounded-xl border border-border">
              {/* Primary Claiming Age Slider */}
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-foreground">
                    Primary Claiming Age: <span className="font-mono text-primary text-sm">{primaryAge}</span>
                  </span>
                  <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded bg-primary/10 text-primary">
                    {formatCurrency(primaryMonthlyAmount)}/mo ({(getSsClaimingMultiplier(primaryAge) * 100).toFixed(0)}%)
                  </span>
                </div>
                <Slider
                  min={62}
                  max={70}
                  step={1}
                  value={primaryAge}
                  ticks={[
                    { value: 62, label: '62 (70%)' },
                    { value: 67, label: '67 (FRA)' },
                    { value: 70, label: '70 (124%)' },
                  ]}
                  onChange={(val) => {
                    const newAge = Math.round(val);
                    setPrimaryAge(newAge);
                    updatePlanParameters({ primarySsStartAge: newAge });
                  }}
                  ariaLabel="Primary Claiming Age"
                />
              </div>

              {/* Spouse Claiming Age Slider (if MFJ) */}
              {isMfj ? (
                <div className="space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-foreground">
                      Spouse Claiming Age: <span className="font-mono text-purple-500 text-sm">{spouseAge}</span>
                    </span>
                    <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded bg-purple-500/10 text-purple-500">
                      {formatCurrency(spouseMonthlyAmount)}/mo ({(spouseDisplayMult * 100).toFixed(0)}%)
                    </span>
                  </div>
                  <Slider
                    min={62}
                    max={70}
                    step={1}
                    value={spouseAge}
                    ticks={[
                      { value: 62, label: '62 (70%)' },
                      { value: 67, label: '67 (FRA)' },
                      { value: 70, label: '70 (124%)' },
                    ]}
                    onChange={(val) => {
                      const newAge = Math.round(val);
                      setSpouseAge(newAge);
                      updatePlanParameters({ spouseSsStartAge: newAge });
                    }}
                    accentClass="accent-purple-500"
                    ariaLabel="Spouse Claiming Age"
                  />
                </div>
              ) : null}
            </div>

            {/* Spousal Top-Up Checkbox (if MFJ) */}
            {isMfj && (
              <div className="flex items-center justify-between px-3 py-2 bg-muted/20 border border-border rounded-lg text-xs">
                <label className="flex items-center gap-2 font-medium text-muted-foreground cursor-pointer">
                  <input
                    type="checkbox"
                    checked={enableSpousal}
                    onChange={(e) => {
                      const val = e.target.checked;
                      setEnableSpousal(val);
                      updatePlanParameters({ enableSpousalSsBenefit: val });
                    }}
                    className="w-4 h-4 accent-primary rounded cursor-pointer"
                  />
                  <span>Enable 50% Spousal Benefit Top-Up Rule</span>
                </label>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Info className="w-3.5 h-3.5 text-muted-foreground hover:text-foreground cursor-pointer" />
                  </TooltipTrigger>
                  <TooltipContent>
                    Automatically tops up spouse benefit to 50% of the primary earner's PIA if higher than their own benefit.
                  </TooltipContent>
                </Tooltip>
              </div>
            )}
          </div>
        )}
      </div>

      {/* SECTION 2: CUMULATIVE LIFETIME PAYOUT TRAJECTORY CHART */}
      <div className="bg-card border border-border rounded-2xl shadow-sm">
        <CollapsibleCardHeader
          title="Lifetime Payout & Break-Even Trajectory"
          description="Compare cumulative lifetime cash flows between claiming early at 62, at FRA 67, or delayed at 70"
          icon={TrendingUp}
          isCollapsed={isTrajectoryCollapsed}
          onToggle={() => setIsTrajectoryCollapsed(!isTrajectoryCollapsed)}
          actions={
            <ProjectionOptionsPopover
              dollarMode={dollarMode}
              onToggleDollarMode={onToggleDollarMode}
              viewMode={viewMode}
              onToggleViewMode={onToggleViewMode}
            />
          }
        />

        {!isTrajectoryCollapsed && (
          <div className="p-5 space-y-5">
            <div className="h-72 w-full pt-2">
              <ResponsiveContainer width="100%" height="100%" minWidth={0} minHeight={0} initialDimension={{ width: 100, height: 100 }}>
                <LineChart data={chartData}>
                  <CartesianGrid strokeDasharray="3 3" opacity={0.15} />
                  <XAxis dataKey="age" stroke="#888888" fontSize={11} tickLine={false} />
                  <YAxis
                    stroke="#888888"
                    fontSize={10}
                    tickFormatter={(v) => formatCompactCurrency(v)}
                    tickLine={false}
                  />
                  <RechartsTooltip content={<SocialSecurityTooltip />} wrapperStyle={{ zIndex: 100, opacity: 1 }} />
                  <Legend wrapperStyle={{ fontSize: '11px', paddingTop: '8px' }} />
                  <ReferenceLine
                    x={78}
                    stroke="#3b82f6"
                    strokeDasharray="3 3"
                    label={{
                      value: '62 vs 67 (78.6)',
                      position: 'insideTopLeft',
                      fontSize: 10,
                      fill: '#3b82f6',
                    }}
                  />
                  <ReferenceLine
                    x={80}
                    stroke="#10b981"
                    strokeDasharray="3 3"
                    label={{
                      value: '67 vs 70 (80.4)',
                      position: 'insideTopRight',
                      fontSize: 10,
                      fill: '#10b981',
                    }}
                  />
                  <Line type="monotone" dataKey="claim62" name="Claim at Age 62" stroke="#f59e0b" strokeWidth={1.5} dot={false} />
                  <Line type="monotone" dataKey="claim67" name="Claim at Age 67 (FRA)" stroke="#3b82f6" strokeWidth={1.5} dot={false} />
                  <Line type="monotone" dataKey="claim70" name="Claim at Age 70 (Delayed)" stroke="#10b981" strokeWidth={1.5} dot={false} />
                  <Line type="monotone" dataKey="selected" name={`Selected (Age ${primaryAge})`} stroke="#ec4899" strokeWidth={3} dot={false} />
                </LineChart>
              </ResponsiveContainer>
            </div>

            {/* Break-Even Key Stats in Compact Strip */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
              <div className="bg-muted/20 p-3 rounded-xl border border-border flex items-center justify-between">
                <div>
                  <span className="text-[10px] text-muted-foreground block">62 vs 67 Break-Even</span>
                  <span className="font-bold text-foreground font-mono">Age 78.6</span>
                </div>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Info className="w-3.5 h-3.5 text-muted-foreground hover:text-foreground cursor-pointer" />
                  </TooltipTrigger>
                  <TooltipContent>
                    Delaying to 67 yields higher total cumulative cash if you live beyond age 78.6.
                  </TooltipContent>
                </Tooltip>
              </div>

              <div className="bg-muted/20 p-3 rounded-xl border border-border flex items-center justify-between">
                <div>
                  <span className="text-[10px] text-muted-foreground block">67 vs 70 Break-Even</span>
                  <span className="font-bold text-foreground font-mono">Age 80.4</span>
                </div>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Info className="w-3.5 h-3.5 text-muted-foreground hover:text-foreground cursor-pointer" />
                  </TooltipTrigger>
                  <TooltipContent>
                    Delaying from 67 to 70 breaks even at age 80.4. Past 80.4, the 24% delayed credits deliver higher lifetime payout.
                  </TooltipContent>
                </Tooltip>
              </div>

              <div className="bg-muted/20 p-3 rounded-xl border border-border flex items-center justify-between">
                <div>
                  <span className="text-[10px] text-muted-foreground block">Longevity Hedge</span>
                  <span className="font-bold text-emerald-500 font-mono">+24% Base Credit</span>
                </div>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Info className="w-3.5 h-3.5 text-muted-foreground hover:text-foreground cursor-pointer" />
                  </TooltipTrigger>
                  <TooltipContent>
                    Delaying Social Security provides guaranteed inflation-adjusted income, reducing portfolio drawdown risk later in life.
                  </TooltipContent>
                </Tooltip>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* SECTION 3: IRS SOCIAL SECURITY TAXABILITY & PROVISIONAL INCOME */}
      <div className="bg-card border border-border rounded-2xl shadow-sm overflow-hidden">
        <CollapsibleCardHeader
          title="Social Security Taxability & Provisional Income Tiers"
          description="IRS Publication 915 rules on how provisional income subjects Social Security to federal taxation"
          icon={ShieldCheck}
          isCollapsed={isTaxabilityCollapsed}
          onToggle={() => setIsTaxabilityCollapsed(!isTaxabilityCollapsed)}
        />

        {!isTaxabilityCollapsed && (
          <div className="p-5 space-y-4 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="bg-card p-3.5 rounded-xl border border-border space-y-1">
                <div className="font-bold text-emerald-500 flex items-center justify-between">
                  <span>0% Taxable</span>
                  <span className="text-[10px] font-mono text-muted-foreground">Tier 1</span>
                </div>
                <div className="text-[11px] text-muted-foreground font-mono">
                  &lt; {isMfj ? '$32,000 MFJ' : '$25,000 Single'}
                </div>
              </div>

              <div className="bg-card p-3.5 rounded-xl border border-border space-y-1">
                <div className="font-bold text-amber-500 flex items-center justify-between">
                  <span>Up to 50% Taxable</span>
                  <span className="text-[10px] font-mono text-muted-foreground">Tier 2</span>
                </div>
                <div className="text-[11px] text-muted-foreground font-mono">
                  {isMfj ? '$32k – $44k MFJ' : '$25k – $34k Single'}
                </div>
              </div>

              <div className="bg-card p-3.5 rounded-xl border border-border space-y-1">
                <div className="font-bold text-rose-500 flex items-center justify-between">
                  <span>Up to 85% Taxable</span>
                  <span className="text-[10px] font-mono text-muted-foreground">Tier 3</span>
                </div>
                <div className="text-[11px] text-muted-foreground font-mono">
                  &gt; {isMfj ? '$44,000 MFJ' : '$34,000 Single'}
                </div>
              </div>
            </div>

            <div className="flex items-center gap-2 text-muted-foreground text-[11px] bg-muted/20 p-2.5 rounded-lg">
              <Info className="w-4 h-4 text-primary shrink-0" />
              <span>
                <strong>Provisional Income Formula:</strong> AGI (excluding SS) + Tax-Exempt Interest + 50% of Social Security Benefits.
              </span>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function SocialSecurityTooltip({ active, payload }: any) {
  if (!active || !payload || !payload.length) return null;
  const data = payload[0].payload;
  const age = data.age;

  return (
    <div className="bg-background/95 backdrop-blur-md border border-border rounded-xl p-3.5 shadow-xl text-xs space-y-2.5 min-w-[260px] max-w-[320px] z-50">
      <div className="flex items-center justify-between border-b border-border pb-1.5 font-bold">
        <span className="text-foreground font-mono">Age {age}</span>
        <span className="text-[10px] font-bold px-2 py-0.5 rounded-full border border-cyan-500/20 bg-cyan-500/10 text-cyan-500 font-sans">
          Social Security
        </span>
      </div>

      <div className="space-y-1.5 font-mono">
        <div className="text-[10px] font-bold text-muted-foreground uppercase tracking-wider font-sans pb-0.5 border-b border-border/50">
          Cumulative Payout
        </div>
        <div className="space-y-1 text-[11px] font-sans">
          {payload.map((entry: any) => {
            const isSelected = entry.dataKey === 'selected';
            return (
              <div
                key={entry.dataKey}
                className={`flex justify-between items-center py-0.5 rounded px-1 -mx-1 ${
                  isSelected ? 'bg-pink-500/10 font-medium' : ''
                }`}
              >
                <span className="flex items-center gap-1.5 truncate max-w-[170px]" style={{ color: entry.color }}>
                  <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ backgroundColor: entry.color }} />
                  <span className="truncate">{entry.name}</span>
                </span>
                <span className="font-bold text-foreground font-mono shrink-0">
                  {formatCurrency(Number(entry.value))}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
