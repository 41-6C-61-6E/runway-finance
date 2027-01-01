import { DEFAULT_2026_RULES } from '@/lib/constants/retirement-defaults';
import { getAccountCategory, EnginePlan, SimulationOutput } from './types';
import { resolveEventEscalation } from './helpers';
import { runRetirementSimulation } from './simulation-runner';

export type DiagnosticSeverity = 'critical' | 'warning' | 'opportunity' | 'info';
export type DiagnosticCategory =
  | 'data_integrity'
  | 'longevity'
  | 'early_penalties'
  | 'tax_optimization'
  | 'contributions'
  | 'healthcare';

export interface PlanDiagnosticAction {
  label: string;
  planUpdate: Record<string, any>;
}

export interface PlanDiagnostic {
  id: string;
  severity: DiagnosticSeverity;
  category: DiagnosticCategory;
  title: string;
  description: string;
  recommendation: string;
  dollarImpact?: number;
  action?: PlanDiagnosticAction;
}

export interface StrategyComparisonItem {
  id: 'textbook' | 'proportional' | 'tax_deferred_first' | 'tax_optimized' | 'roth_ladder';
  name: string;
  method: 'textbook' | 'proportional' | 'tax_deferred_first' | 'tax_optimized';
  enableRothConversions: boolean;
  endingNetWorthNominal: number;
  endingNetWorthReal: number;
  lifetimeTaxesNominal: number;
  lifetimeTaxesReal: number;
  totalEarlyPenaltiesNominal: number;
  totalEarlyPenaltiesReal: number;
  peakRmdNominal: number;
  peakRmdReal: number;
  totalIrmaaReal: number;
  effectiveTaxRate: number;
  depletionAge?: number;
  success: boolean;
  recommended: boolean;
}

export interface PlanAuditReport {
  score: number;
  grade: 'A+' | 'A' | 'A-' | 'B+' | 'B' | 'C' | 'D' | 'F';
  peakWithdrawalRate: number;
  statusLabel: string;
  statusDescription: string;
  diagnostics: PlanDiagnostic[];
  strategyComparison: StrategyComparisonItem[];
  activeStrategyId: StrategyComparisonItem['id'];
  recommendedStrategyId: StrategyComparisonItem['id'];
  bridgeSummary: {
    yearsBefore59_5: number;
    penaltyFreeAtRetirementReal: number;
    targetAnnualExpensesReal: number;
    yearsCovered: number;
  };
  contributionSummary: {
    annualEmployeeContrib: number;
    annualEmployerMatch: number;
    missedMatchAnnual: number;
    unusedTaxAdvantagedSpace: number;
  };
}

const SEVERITY_RANK: Record<DiagnosticSeverity, number> = {
  critical: 0,
  warning: 1,
  opportunity: 2,
  info: 3,
};

const STRATEGY_DEFS: Array<{
  id: StrategyComparisonItem['id'];
  name: string;
  method: StrategyComparisonItem['method'];
  enableRothConversions: boolean;
}> = [
  { id: 'textbook', name: 'Taxable First (Textbook)', method: 'textbook', enableRothConversions: false },
  { id: 'proportional', name: 'Proportional (Pro-Rata)', method: 'proportional', enableRothConversions: false },
  { id: 'tax_deferred_first', name: 'Tax-Deferred First (Waterfall)', method: 'tax_deferred_first', enableRothConversions: false },
  { id: 'tax_optimized', name: 'Tax Bracket Filling', method: 'tax_optimized', enableRothConversions: false },
  { id: 'roth_ladder', name: 'Roth Conversion Ladder', method: 'textbook', enableRothConversions: true },
];

export function compareWithdrawalStrategies(basePlan: EnginePlan): StrategyComparisonItem[] {
  const infRate = (Number(basePlan.settings?.fixedInflationRate ?? 3.0) || 0) / 100;

  const items: StrategyComparisonItem[] = STRATEGY_DEFS.map((def) => {
    const variantPlan: EnginePlan = {
      ...basePlan,
      withdrawalMethod: def.method,
      settings: {
        ...basePlan.settings,
        withdrawalMethod: def.method,
        enableRothConversions: def.enableRothConversions,
        rothConversionTargetCeiling: def.enableRothConversions
          ? (basePlan.settings?.rothConversionTargetCeiling || 'top_of_12')
          : basePlan.settings?.rothConversionTargetCeiling,
        avoidIrmaaCliffs: def.enableRothConversions ? true : basePlan.settings?.avoidIrmaaCliffs,
      },
    };

    const sim = runRetirementSimulation(variantPlan);
    const yrCount = sim.yearlyResults.length;
    const lastIdx = Math.max(0, yrCount - 1);
    const lastYr = sim.yearlyResults[lastIdx];
    const disc = (idx: number) => Math.pow(1 + infRate, idx);

    const endingNetWorthNominal = lastYr?.netWorth || 0;
    const endingNetWorthReal = endingNetWorthNominal / disc(lastIdx);

    let lifetimeTaxesNominal = 0;
    let lifetimeTaxesReal = 0;
    let totalEarlyPenaltiesNominal = 0;
    let totalEarlyPenaltiesReal = 0;
    let peakRmdNominal = 0;
    let peakRmdReal = 0;
    let totalIrmaaReal = 0;
    let totalRealizedIncome = 0;

    for (let i = 0; i < yrCount; i++) {
      const y = sim.yearlyResults[i];
      const df = disc(i);
      const t = y.taxesPaid || 0;
      const pen = y.earlyPenaltyTax || 0;
      const rmd = y.rmdMandatoryDrawdown || 0;
      const irmaa = y.irmaaSurchargeAnnual || 0;

      lifetimeTaxesNominal += t;
      lifetimeTaxesReal += t / df;
      totalEarlyPenaltiesNominal += pen;
      totalEarlyPenaltiesReal += pen / df;
      if (rmd > peakRmdNominal) peakRmdNominal = rmd;
      if (rmd / df > peakRmdReal) peakRmdReal = rmd / df;
      totalIrmaaReal += irmaa / df;

      const drawdowns =
        (y.drawdownsByType?.traditional || 0) +
        (y.drawdownsByType?.taxable || 0) +
        (y.drawdownsByType?.roth || 0) +
        (y.drawdownsByType?.cash || 0) +
        (y.drawdownsByType?.hsa || 0) +
        (y.taxDrawdownsByType?.traditional || 0) +
        (y.taxDrawdownsByType?.taxable || 0) +
        (y.taxDrawdownsByType?.roth || 0) +
        (y.taxDrawdownsByType?.cash || 0) +
        (y.taxDrawdownsByType?.hsa || 0);
      totalRealizedIncome += (y.grossIncome || 0) + drawdowns;
    }

    const effectiveTaxRate = totalRealizedIncome > 0 ? (lifetimeTaxesNominal / totalRealizedIncome) * 100 : 0;

    return {
      id: def.id,
      name: def.name,
      method: def.method,
      enableRothConversions: def.enableRothConversions,
      endingNetWorthNominal,
      endingNetWorthReal,
      lifetimeTaxesNominal,
      lifetimeTaxesReal,
      totalEarlyPenaltiesNominal,
      totalEarlyPenaltiesReal,
      peakRmdNominal,
      peakRmdReal,
      totalIrmaaReal,
      effectiveTaxRate,
      depletionAge: sim.depletionAge,
      success: sim.success && endingNetWorthNominal > 0,
      recommended: false,
    };
  });

  // Rank: surviving plans first -> lowest lifetime (taxes + early penalties) in real dollars -> highest real ending NW
  const ranked = [...items].sort((a, b) => {
    if (a.success !== b.success) return a.success ? -1 : 1;
    if (!a.success && !b.success) {
      return (b.depletionAge ?? 0) - (a.depletionAge ?? 0);
    }
    const aDrag = a.lifetimeTaxesReal + a.totalEarlyPenaltiesReal;
    const bDrag = b.lifetimeTaxesReal + b.totalEarlyPenaltiesReal;
    if (Math.abs(aDrag - bDrag) > 2500) {
      return aDrag - bDrag;
    }
    return b.endingNetWorthReal - a.endingNetWorthReal;
  });

  const bestId = ranked[0]?.id;
  for (const item of items) {
    item.recommended = item.id === bestId;
  }

  return items;
}

function getActiveStrategyId(plan: EnginePlan): StrategyComparisonItem['id'] {
  const rawMethod = plan.withdrawalMethod || plan.settings?.withdrawalMethod || 'textbook';
  if (rawMethod === 'textbook' && plan.settings?.enableRothConversions) {
    return 'roth_ladder';
  }
  if (rawMethod === 'proportional' || rawMethod === 'tax_deferred_first' || rawMethod === 'tax_optimized') {
    return rawMethod;
  }
  return 'textbook';
}

function getAccountSalaryBase(acc: EnginePlan['accounts'][number], plan: EnginePlan): number {
  const prim = plan.primarySalary || 0;
  const spouse = plan.spouseSalary || 0;
  const combined = prim + spouse;
  const source = acc.contributionSalarySource || (acc.owner === 'spouse' ? 'spouse' : acc.owner === 'joint' || acc.owner === 'combined' ? 'combined' : 'primary');
  if (source === 'spouse') return spouse > 0 ? spouse : prim;
  if (source === 'combined') return combined;
  return prim > 0 ? prim : combined;
}

export function runPlanDiagnostics(
  enginePlan: EnginePlan,
  simOutput: SimulationOutput,
  _rawPlan?: Record<string, any>
): PlanAuditReport {
  const diagnostics: PlanDiagnostic[] = [];
  const rules = enginePlan.rules || DEFAULT_2026_RULES;
  const infRate = (Number(enginePlan.settings?.fixedInflationRate ?? 3.0) || 0) / 100;
  const currentYear = new Date().getFullYear();
  const currentAge = currentYear - (enginePlan.primaryBirthYear || 1985);
  const isMfj = Boolean(enginePlan.hasSpouse) || enginePlan.filingStatus === 'married_joint';

  const disc = (idx: number) => Math.pow(1 + infRate, idx);

  // ── 1. Data Integrity Checks ──────────────────────────────────────────────
  const expenseEvents = enginePlan.events.filter((e) => e.category === 'expense');
  const totalAnnualExpensesReal = expenseEvents.reduce(
    (s, e) => s + e.amount * (e.frequency === 'monthly' ? 12 : 1),
    0
  );

  if (expenseEvents.length === 0 || totalAnnualExpensesReal <= 0) {
    diagnostics.push({
      id: 'missing-expenses',
      severity: 'critical',
      category: 'data_integrity',
      title: 'No Living Expenses Configured',
      description: 'This plan has $0 in modeled expense events, so retirement projections will show artificially high wealth with zero portfolio withdrawals.',
      recommendation: 'Add baseline living expenses and healthcare costs under Settings -> Details.',
    });
  }

  // Auto-resolve & inform on multiple inflation rules (adjustForInflation = true AND growthRate > 0)
  const doubleInflationEvents = enginePlan.events.filter(
    (e) => resolveEventEscalation(e, infRate * 100).hasMultipleInflation
  );
  if (doubleInflationEvents.length > 0) {
    const firstEv = doubleInflationEvents[0];
    const resolvedPreview = resolveEventEscalation(firstEv, infRate * 100);
    const names = doubleInflationEvents.map((e) => `"${e.name}"`).join(', ');
    diagnostics.push({
      id: `double-inflation-${firstEv.id}`,
      severity: 'info',
      category: 'data_integrity',
      title: `Multiple Inflation Auto-Resolved on ${doubleInflationEvents.length} Event${doubleInflationEvents.length > 1 ? 's' : ''}`,
      description: `${names} ${doubleInflationEvents.length > 1 ? 'have' : 'has'} both Plan CPI (${(infRate * 100).toFixed(1)}%) and a custom event growth rate configured. To prevent double-compounding, the engine automatically applies the conservative worst-case rate per event (e.g. ${resolvedPreview.effectiveRatePct.toFixed(1)}%/yr for "${firstEv.name}") without stacking both.`,
      recommendation: 'Simplify affected events to a single growth mode (either Plan CPI or Custom Annual Rate) to keep configuration clean.',
      action: {
        label:
          doubleInflationEvents.length === 1
            ? `Clean Up "${firstEv.name}"`
            : `Clean Up All ${doubleInflationEvents.length} Events`,
        planUpdate: {
          updateEvents: doubleInflationEvents.map((ev) => {
            const norm = resolveEventEscalation(ev, infRate * 100).normalized;
            return {
              id: ev.id,
              growthRate: norm.growthRate,
              adjustForInflation: norm.adjustForInflation,
            };
          }),
        },
      },
    });
  }

  // Weighted non-cash expected return check
  const nonCashAccs = enginePlan.accounts.filter((a) => getAccountCategory(a.type) !== 'cash');
  const totalNonCashBal = nonCashAccs.reduce((s, a) => s + a.balance, 0);
  if (totalNonCashBal > 0) {
    const weightedTotalReturn =
      nonCashAccs.reduce((s, a) => s + a.balance * (a.expectedGrowthRate + (a.dividendYield || 0)), 0) /
      totalNonCashBal;
    if (weightedTotalReturn > 10.5 || weightedTotalReturn < 2.0) {
      diagnostics.push({
        id: 'return-assumption-extreme',
        severity: 'warning',
        category: 'data_integrity',
        title: `Unusual Weighted Portfolio Return (${weightedTotalReturn.toFixed(1)}% Nominal)`,
        description: `Your invested accounts average ${weightedTotalReturn.toFixed(1)}% nominal total return (price growth + dividend yield), which is ${weightedTotalReturn > 10.5 ? 'aggressive above historical ~7–9% norms' : 'below historical bond/equity returns'}.`,
        recommendation: 'Verify per-account Expected Growth + Dividend Yield settings under Details, or test via Monte Carlo.',
      });
    }
  }

  if (isMfj && !enginePlan.spouseBirthYear) {
    diagnostics.push({
      id: 'missing-spouse-birth-year',
      severity: 'warning',
      category: 'data_integrity',
      title: 'Spouse Birth Year Missing',
      description: 'Joint/spouse planning is enabled without a spouse birth year, causing RMD and Social Security age timing to fall back to defaults.',
      recommendation: 'Enter your spouse birth year and target retirement age under Settings -> Profile.',
    });
  }

  // Roth basis check when retiring early
  const rothMissingBasis = enginePlan.accounts.filter(
    (a) => getAccountCategory(a.type) === 'taxFree' && a.balance > 1000 && (a.costBasis || 0) <= 0
  );
  if (enginePlan.retirementAge < 59.5 && rothMissingBasis.length > 0) {
    const rothBal = rothMissingBasis.reduce((s, a) => s + a.balance, 0);
    diagnostics.push({
      id: 'roth-basis-missing',
      severity: 'warning',
      category: 'data_integrity',
      title: 'Roth Cost Basis Set to $0 for Early Retiree',
      description: `You plan to retire at age ${enginePlan.retirementAge}, and ${rothMissingBasis.map((a) => a.name).join(', ')} (${Math.round(rothBal).toLocaleString()} balance) shows $0 contribution basis. The engine assumes 100% earnings and penalizes pre-59.5 draws.`,
      recommendation: 'Update your Roth IRA cost basis in Settings -> Details to reflect cumulative original contributions so principal can be drawn penalty-free.',
    });
  }

  // Taxable cost basis check
  const taxableMissingBasis = enginePlan.accounts.filter(
    (a) => getAccountCategory(a.type) === 'taxable' && a.balance > 10000 && (a.costBasis || 0) <= 0
  );
  if (taxableMissingBasis.length > 0) {
    diagnostics.push({
      id: 'taxable-basis-zero',
      severity: 'info',
      category: 'data_integrity',
      title: 'Taxable Account Cost Basis Is $0',
      description: `${taxableMissingBasis.map((a) => a.name).join(', ')} has $0 recorded cost basis, causing 100% of sales to be taxed as capital gains.`,
      recommendation: 'Enter approximate purchase cost basis on taxable brokerage accounts for more accurate capital gains tax modeling.',
    });
  }

  // Shadowed Social Security event notice when Profile PIA takes precedence
  const shadowedSsEvents = enginePlan.events.filter((e) => {
    if (e.category !== 'income' || e.type !== 'social_security') return false;
    return e.owner === 'spouse'
      ? (enginePlan.spouseSsMonthlyAmount || 0) > 0
      : (enginePlan.primarySsMonthlyAmount || 0) > 0;
  });
  if (shadowedSsEvents.length > 0) {
    diagnostics.push({
      id: 'shadowed-ss-event',
      severity: 'info',
      category: 'data_integrity',
      title: `${shadowedSsEvents.length} Manual Social Security Event${shadowedSsEvents.length > 1 ? 's' : ''} Suppressed`,
      description: `${shadowedSsEvents.map((e) => `"${e.name}"`).join(', ')} ${shadowedSsEvents.length > 1 ? 'are' : 'is'} ignored by the engine because your Profile Social Security PIA estimate takes precedence.`,
      recommendation: 'Remove duplicate manual Social Security events under Settings -> Details to keep your plan uncluttered.',
    });
  }

  // Missing Social Security benefit notice
  const hasSsEvent = enginePlan.events.some((e) => e.type === 'social_security');
  const hasWorkingIncome = (enginePlan.primarySalary || 0) > 0 || currentAge < 67;
  if (hasWorkingIncome && !enginePlan.primarySsMonthlyAmount && !hasSsEvent) {
    diagnostics.push({
      id: 'no-social-security',
      severity: 'info',
      category: 'data_integrity',
      title: 'No Social Security Benefit Modeled',
      description: 'Estimated Social Security is currently $0/month. If you qualify for SSA benefits, omitting them overstates required portfolio size.',
      recommendation: 'Add your estimated PIA at ssa.gov under Settings -> Profile -> Social Security.',
    });
  }

  // ── 2. Longevity & Shortfall Checks ─────────────────────────────────────────
  const retiredRates = simOutput.yearlyResults
    .filter((y) => y.primaryAge >= enginePlan.retirementAge)
    .map((y) => {
      const discDeficit = y.discretionaryDeficitWithdrawn ?? y.deficitWithdrawn ?? 0;
      const nw = y.netWorth || 0;
      if (discDeficit > 0 && nw + discDeficit > 0) {
        return Math.round(((discDeficit / (nw + discDeficit)) * 100) * 10) / 10;
      }
      return 0;
    });
  const peakWithdrawalRate = Math.max(0, ...retiredRates);

  const totalShortfallReal = simOutput.yearlyResults.reduce(
    (s, y, idx) => s + (y.shortfall || 0) / disc(idx),
    0
  );

  if (simOutput.depletionAge !== undefined || !simOutput.success) {
    diagnostics.push({
      id: 'portfolio-depletion',
      severity: 'critical',
      category: 'longevity',
      title: `Portfolio Depletes at Age ${simOutput.depletionAge ?? enginePlan.lifeExpectancyAge}`,
      description: `Under current assumptions, assets reach $0 at age ${simOutput.depletionAge ?? enginePlan.lifeExpectancyAge} with ${totalShortfallReal > 0 ? `$${Math.round(totalShortfallReal).toLocaleString()} in real unfunded shortfalls` : 'zero legacy'}.`,
      recommendation: 'Delay retirement age by 1–3 years, reduce discretionary retirement spending, or increase pre-retirement savings rate.',
    });
  } else {
    if (peakWithdrawalRate > 5.5) {
      diagnostics.push({
        id: 'elevated-withdrawal-rate',
        severity: 'warning',
        category: 'longevity',
        title: `Elevated Peak Withdrawal Rate (${peakWithdrawalRate.toFixed(1)}%)`,
        description: `Peak discretionary portfolio withdrawal rate reaches ${peakWithdrawalRate.toFixed(1)}%, exceeding the 5.5% threshold and increasing sequence-of-returns risk.`,
        recommendation: 'Delay retirement by 1–2 years, increase pre-retirement savings, or trim early-retirement spending to bring peak drawdown closer to 4%.',
      });
    } else if (peakWithdrawalRate > 3.8) {
      diagnostics.push({
        id: 'moderate-withdrawal-rate',
        severity: 'opportunity',
        category: 'longevity',
        title: `Peak Withdrawal Rate (${peakWithdrawalRate.toFixed(1)}%) Above 3.8% Buffer`,
        description: `Peak discretionary drawdown reaches ${peakWithdrawalRate.toFixed(1)}%. While generally sustainable near the 4% rule, reducing it below 3.8% adds extra sequence-of-returns cushion.`,
        recommendation: 'Consider modest savings increases or flexible spending guardrails during early retirement bridge years.',
      });
    }

    if (totalShortfallReal > 1000 && enginePlan.settings?.allowPenaltyWithdrawals === false) {
      diagnostics.push({
        id: 'unfunded-shortfall-blocked-penalty',
        severity: 'warning',
        category: 'longevity',
        title: 'Early-Retirement Cashflow Shortfall (Penalties Blocked)',
        description: `Strict penalty avoidance ("Block Penalized Early Withdrawals") leaves $${Math.round(totalShortfallReal).toLocaleString()} in real unfunded expenses before age 59.5.`,
        recommendation: 'Build a larger taxable/Roth-conversion bridge or enable Rule 72(t) SEPP / early drawdown flexibility.',
      });
    }
  }

  // ── 3. Strategy Comparison & Optimization ─────────────────────────────────
  const strategyComparison = compareWithdrawalStrategies(enginePlan);
  const activeStrategyId = getActiveStrategyId(enginePlan);
  const activeStrat = strategyComparison.find((s) => s.id === activeStrategyId) || strategyComparison[0];
  const recommendedStrat = strategyComparison.find((s) => s.recommended) || strategyComparison[0];

  // ── 4. Early Penalties & Pre-59.5 Bridge Check ────────────────────────────
  const firstPenaltyYear = simOutput.yearlyResults.find((y) => (y.earlyPenaltyTax || 0) > 0);
  const totalPenaltiesReal = simOutput.yearlyResults.reduce(
    (s, y, idx) => s + (y.earlyPenaltyTax || 0) / disc(idx),
    0
  );

  if (totalPenaltiesReal > 100 && firstPenaltyYear) {
    const betterPenaltyStrat = strategyComparison
      .filter((s) => s.success && s.totalEarlyPenaltiesReal < totalPenaltiesReal - 500)
      .sort((a, b) => a.totalEarlyPenaltiesReal - b.totalEarlyPenaltiesReal)[0];

    diagnostics.push({
      id: 'early-penalties-incurred',
      severity: totalPenaltiesReal >= 5000 ? 'critical' : 'warning',
      category: 'early_penalties',
      title: `Early Withdrawal Penalties Total $${Math.round(totalPenaltiesReal).toLocaleString()} (Real)`,
      description: `Penalties start at age ${firstPenaltyYear.primaryAge} because penalty-free cash, taxable brokerage, Roth principal, and qualified HSA balances run out before age 59.5.`,
      recommendation: betterPenaltyStrat
        ? `Switch to ${betterPenaltyStrat.name} or build a 5-year Roth Conversion Ladder / SEPP 72(t) plan before retiring at ${enginePlan.retirementAge}.`
        : 'Build a larger taxable or Roth-principal bridge, work to age 55 (Rule of 55 for employer 401k), or plan a 5-year Roth Conversion Ladder.',
      dollarImpact: Math.round(totalPenaltiesReal),
      action: betterPenaltyStrat
        ? {
            label: `Switch to ${betterPenaltyStrat.name}`,
            planUpdate: {
              withdrawalMethod: betterPenaltyStrat.method,
              settings: {
                withdrawalMethod: betterPenaltyStrat.method,
                enableRothConversions: betterPenaltyStrat.enableRothConversions,
                ...(betterPenaltyStrat.enableRothConversions
                  ? { rothConversionTargetCeiling: 'top_of_12', avoidIrmaaCliffs: true }
                  : {}),
              },
            },
          }
        : undefined,
    });
  }

  // Bridge adequacy metrics for early retirees (< 59.5) — count only penalty-free Roth basis, not earnings
  const yearsBefore59_5 = Math.max(0, 59.5 - enginePlan.retirementAge);
  const targetIdxAtRetire = Math.max(
    0,
    simOutput.yearlyResults.findIndex((y) => y.primaryAge >= enginePlan.retirementAge)
  );
  const bridgeIdx = targetIdxAtRetire > 0 ? targetIdxAtRetire - 1 : 0;
  const bridgeYr = simOutput.yearlyResults[bridgeIdx];
  const bridgeDf = disc(bridgeIdx);
  const penaltyFreeAtRetirementNominal = bridgeYr
    ? (bridgeYr.accountBalances || []).reduce((sum, acc) => {
        const cat = acc.category || getAccountCategory(acc.type);
        if (cat === 'cash' || cat === 'taxable') return sum + Math.max(0, acc.balance);
        if (cat === 'taxFree') return sum + Math.min(Math.max(0, acc.balance), Math.max(0, acc.costBasis || 0));
        return sum;
      }, 0)
    : 0;
  const penaltyFreeAtRetirementReal = penaltyFreeAtRetirementNominal / bridgeDf;
  const yearsCovered =
    totalAnnualExpensesReal > 0 ? penaltyFreeAtRetirementReal / totalAnnualExpensesReal : yearsBefore59_5;
  const requiredBridgeYears = Math.min(5, Math.ceil(yearsBefore59_5));

  if (enginePlan.retirementAge < 59.5 && totalAnnualExpensesReal > 0 && yearsCovered < requiredBridgeYears) {
    diagnostics.push({
      id: 'early-bridge-shortfall',
      severity: 'warning',
      category: 'early_penalties',
      title: `Pre-59.5 Bridge Covers ${yearsCovered.toFixed(1)} of ${requiredBridgeYears} Needed Years`,
      description: `Retiring at age ${enginePlan.retirementAge} leaves ${yearsBefore59_5.toFixed(1)} years before 59.5. A 5-year Roth Conversion Ladder requires at least ${requiredBridgeYears} years of penalty-free cash, taxable brokerage, or Roth basis.`,
      recommendation: 'Direct surplus savings to a Taxable Brokerage or Roth IRA, or prepare a Rule 72(t) SEPP distribution schedule.',
    });
  }

  // Former-employer 401(k) rollover opportunity when retiring under Rule of 55 (ages 55–59.4)
  if (enginePlan.retirementAge >= 55 && enginePlan.retirementAge < 59.5) {
    const employerPlans = enginePlan.accounts.filter((a) => {
      const t = (a.type || '').toLowerCase();
      return (t.includes('401k') || t.includes('403b')) && a.balance > 0;
    });
    const hasActivePlan = employerPlans.some(
      (a) =>
        a.ruleOf55Eligible === true ||
        (a.ruleOf55Eligible !== false &&
          Boolean(a.contributionMode && a.contributionMode !== 'none') &&
          (a.contributionMode === 'maximize' || Number(a.contributionValue || 0) > 0))
    );
    const frozenPriorPlans = employerPlans.filter((a) => {
      if (a.ruleOf55Eligible === true) return false;
      if (a.ruleOf55Eligible === false) return true;
      return !(
        Boolean(a.contributionMode && a.contributionMode !== 'none') &&
        (a.contributionMode === 'maximize' || Number(a.contributionValue || 0) > 0)
      );
    });
    const frozenBal = frozenPriorPlans.reduce((s, a) => s + a.balance, 0);
    if (hasActivePlan && frozenPriorPlans.length > 0 && frozenBal > 10000) {
      diagnostics.push({
        id: 'rule-of-55-rollover-opportunity',
        severity: 'opportunity',
        category: 'early_penalties',
        title: `Roll Over $${Math.round(frozenBal).toLocaleString()} in Former 401(k)s for Rule of 55`,
        description: `Frozen prior-employer plans (${frozenPriorPlans.map((a) => a.name).join(', ')}) do not qualify for Rule of 55 penalty-free withdrawals under IRC § 72(t).`,
        recommendation: 'If your active employer 401(k) accepts incoming rollovers, consolidating prior 401(k) balances before separating at age 55+ unlocks penalty-free access.',
      });
    }
  }

  // Optimal withdrawal strategy recommendation
  if (recommendedStrat.id !== activeStrat.id && recommendedStrat.id !== 'roth_ladder') {
    const taxAndPenSaved =
      activeStrat.lifetimeTaxesReal +
      activeStrat.totalEarlyPenaltiesReal -
      (recommendedStrat.lifetimeTaxesReal + recommendedStrat.totalEarlyPenaltiesReal);
    const nwGain = recommendedStrat.endingNetWorthReal - activeStrat.endingNetWorthReal;
    if ((!activeStrat.success && recommendedStrat.success) || taxAndPenSaved >= 5000 || nwGain >= 15000) {
      diagnostics.push({
        id: 'suboptimal-withdrawal-strategy',
        severity: 'opportunity',
        category: 'tax_optimization',
        title: `${recommendedStrat.name} Saves $${Math.round(Math.max(taxAndPenSaved, nwGain)).toLocaleString()} (Real)`,
        description: `Compared to "${activeStrat.name}", ${recommendedStrat.name} ${!activeStrat.success && recommendedStrat.success ? 'prevents portfolio depletion and ' : ''}reduces lifetime taxes + penalties by $${Math.round(Math.max(0, taxAndPenSaved)).toLocaleString()} (ending net worth delta: ${nwGain >= 0 ? '+' : ''}$${Math.round(nwGain).toLocaleString()}).`,
        recommendation: `Apply ${recommendedStrat.name} as your primary drawdown strategy.`,
        dollarImpact: Math.round(Math.max(taxAndPenSaved, nwGain)),
        action: {
          label: `Use ${recommendedStrat.name}`,
          planUpdate: {
            withdrawalMethod: recommendedStrat.method,
            settings: {
              withdrawalMethod: recommendedStrat.method,
              enableRothConversions: false,
            },
          },
        },
      });
    }
  }

  // Roth Conversion Ladder opportunity
  const rothLadderStrat = strategyComparison.find((s) => s.id === 'roth_ladder');
  if (!enginePlan.settings?.enableRothConversions && rothLadderStrat && rothLadderStrat.success) {
    const taxSaved = activeStrat.lifetimeTaxesReal - rothLadderStrat.lifetimeTaxesReal;
    const rmdDropPct =
      activeStrat.peakRmdReal > 0
        ? ((activeStrat.peakRmdReal - rothLadderStrat.peakRmdReal) / activeStrat.peakRmdReal) * 100
        : 0;
    if (taxSaved >= 10000 || (rmdDropPct >= 25 && activeStrat.peakRmdReal >= 20000)) {
      const impact = Math.max(0, taxSaved);
      diagnostics.push({
        id: 'roth-conversion-opportunity',
        severity: 'opportunity',
        category: 'tax_optimization',
        title: `Roth Conversion Ladder Could Cut Peak RMD by ${Math.round(rmdDropPct)}%`,
        description: `Converting pre-tax balances up to the 12% bracket before RMD age ${taxSaved >= 0 ? `saves ~$${Math.round(taxSaved).toLocaleString()} in real lifetime taxes and ` : ''}reduces peak annual RMD from $${Math.round(activeStrat.peakRmdReal).toLocaleString()} to $${Math.round(rothLadderStrat.peakRmdReal).toLocaleString()}.`,
        recommendation: 'Enable the Roth Conversion Ladder up to the 12% tax bracket with IRMAA cliff protection.',
        dollarImpact: Math.round(impact || rothLadderStrat.endingNetWorthReal - activeStrat.endingNetWorthReal),
        action: {
          label: 'Enable Roth Conversion Ladder (12%)',
          planUpdate: {
            withdrawalMethod: 'textbook',
            settings: {
              withdrawalMethod: 'textbook',
              enableRothConversions: true,
              rothConversionTargetCeiling: 'top_of_12',
              avoidIrmaaCliffs: true,
            },
          },
        },
      });
    }
  }

  // Roth conversion liquidity warning (converting without liquid cash/taxable to pay taxes before 59.5)
  if (enginePlan.settings?.enableRothConversions) {
    const convUnder59NoLiquid = simOutput.yearlyResults.find(
      (y) =>
        (y.rothConversionAmount || 0) > 0 &&
        y.primaryAge < 59.5 &&
        (y.portfolioBreakdown.cash || 0) + (y.portfolioBreakdown.taxable || 0) <= 0
    );
    if (convUnder59NoLiquid) {
      diagnostics.push({
        id: 'roth-conversion-tax-funding',
        severity: 'warning',
        category: 'tax_optimization',
        title: `Roth Conversions Lack Liquid Cash for Tax Bill at Age ${convUnder59NoLiquid.primaryAge}`,
        description: 'Doing Roth conversions while holding $0 in Cash or Taxable Brokerage forces tax payments to be pulled from retirement accounts.',
        recommendation: 'Maintain enough Cash or Taxable Brokerage to pay Roth conversion taxes out-of-pocket.',
      });
    }
  }

  // IRMAA cliff check
  const totalIrmaaReal = simOutput.yearlyResults.reduce(
    (s, y, idx) => s + (y.irmaaSurchargeAnnual || 0) / disc(idx),
    0
  );
  if (totalIrmaaReal >= 1500) {
    const firstIrmaa = simOutput.yearlyResults.find(
      (y) =>
        y.irmaaNotice &&
        y.irmaaNotice.tier > 0 &&
        (y.primaryAge >= 63 || (y.spouseAge !== undefined && y.spouseAge >= 63))
    );
    const guardOff = !enginePlan.settings?.avoidIrmaaCliffs;
    diagnostics.push({
      id: 'irmaa-cliff-breach',
      severity: guardOff ? 'warning' : 'opportunity',
      category: 'tax_optimization',
      title: `Projected Medicare IRMAA Surcharges Total $${Math.round(totalIrmaaReal).toLocaleString()} (Real)`,
      description: `Projected MAGI crosses IRMAA Tier ${firstIrmaa?.irmaaNotice?.tier ?? 1} (${firstIrmaa ? `first at lookback age ${firstIrmaa.primaryAge}` : 'during Medicare years'}), triggering higher Part B & Part D premiums.`,
      recommendation: guardOff
        ? 'Turn on "Avoid IRMAA Cliffs" to cap Roth conversions $1,000 below the next Medicare cliff at age 63+.'
        : 'Consider shifting pre-RMD withdrawals or accelerated Roth conversions before age 63 to shrink future RMD spikes.',
      dollarImpact: Math.round(totalIrmaaReal),
      action: guardOff
        ? {
            label: 'Enable IRMAA Cliff Guardrail',
            planUpdate: {
              settings: {
                avoidIrmaaCliffs: true,
              },
            },
          }
        : undefined,
    });
  }

  // ── 5. Contribution & Debt Optimization Checks ────────────────────────────
  let annualEmployeeContrib = 0;
  let annualEmployerMatch = 0;
  let missedMatchAnnual = 0;
  let taxableContribAnnual = 0;

  const isWorkingNow = currentAge < enginePlan.retirementAge;
  const k401BaseCap = rules.contributionLimits?.k401 ?? DEFAULT_2026_RULES.contributionLimits.k401;
  const iraBaseCap = rules.contributionLimits?.ira ?? DEFAULT_2026_RULES.contributionLimits.ira;
  const hsaBaseCap = isMfj
    ? (rules.contributionLimits?.hsaFamily ?? DEFAULT_2026_RULES.contributionLimits.hsaFamily)
    : (rules.contributionLimits?.hsaSingle ?? DEFAULT_2026_RULES.contributionLimits.hsaSingle);

  let used401k = 0;
  let usedIra = 0;
  let usedHsa = 0;
  let has401k = false;
  let hasIra = false;
  let hasHsa = false;

  if (isWorkingNow) {
    for (const acc of enginePlan.accounts) {
      const salaryBase = getAccountSalaryBase(acc, enginePlan);
      const t = (acc.type || '').toLowerCase();
      const ownerAge = acc.owner === 'spouse' && enginePlan.spouseBirthYear ? currentYear - enginePlan.spouseBirthYear : currentAge;

      let cap = Infinity;
      if (t.includes('401k') || t.includes('403b')) {
        has401k = true;
        const catchup =
          ownerAge >= 60 && ownerAge <= 63 && rules.contributionLimits?.k401SpecialCatchUp
            ? rules.contributionLimits.k401SpecialCatchUp
            : ownerAge >= 50
              ? (rules.contributionLimits?.k401CatchUp ?? DEFAULT_2026_RULES.contributionLimits.k401CatchUp)
              : 0;
        cap = k401BaseCap + catchup;
      } else if (t === 'hsa') {
        hasHsa = true;
        cap = hsaBaseCap + (ownerAge >= 55 ? (rules.contributionLimits?.hsaCatchUp ?? DEFAULT_2026_RULES.contributionLimits.hsaCatchUp) : 0);
      } else if (t.includes('ira')) {
        hasIra = true;
        cap = iraBaseCap + (ownerAge >= 50 ? (rules.contributionLimits?.iraCatchUp ?? DEFAULT_2026_RULES.contributionLimits.iraCatchUp) : 0);
      }

      const mode = acc.contributionMode || 'none';
      const val = Number(acc.contributionValue || 0);
      let contrib = 0;
      if (mode === 'percentage' && val > 0) {
        const pct = val <= 1 ? val * 100 : val;
        contrib = Math.min(cap, salaryBase * (pct / 100));
      } else if (mode === 'fixed_amount' && val > 0) {
        contrib = Math.min(cap, val);
      } else if (mode === 'maximize' && Number.isFinite(cap)) {
        contrib = cap;
      }

      annualEmployeeContrib += contrib;
      if (t.includes('401k') || t.includes('403b')) used401k += contrib;
      else if (t === 'hsa') usedHsa += contrib;
      else if (t.includes('ira')) usedIra += contrib;
      else if (getAccountCategory(acc.type) === 'taxable') taxableContribAnnual += contrib;

      if (acc.companyMatchRate && acc.companyMatchLimit && salaryBase > 0) {
        const matchLimPct = acc.companyMatchLimit <= 1 ? acc.companyMatchLimit * 100 : acc.companyMatchLimit;
        const thresholdDollars = salaryBase * (matchLimPct / 100);
        const earnedMatch = Math.min(contrib, thresholdDollars) * acc.companyMatchRate;
        const maxPossibleMatch = thresholdDollars * acc.companyMatchRate;
        annualEmployerMatch += earnedMatch;
        if (maxPossibleMatch - earnedMatch > 100) {
          missedMatchAnnual += maxPossibleMatch - earnedMatch;
        }
      }
    }
  }

  if (missedMatchAnnual > 100) {
    diagnostics.push({
      id: 'missed-employer-match',
      severity: 'critical',
      category: 'contributions',
      title: `Leaving $${Math.round(missedMatchAnnual).toLocaleString()}/yr in Employer 401(k) Match on the Table`,
      description: 'Your current 401(k)/403(b) contribution rate is below the employer match limit.',
      recommendation: 'Raise your workplace plan deferral at least up to the full employer match threshold immediately (guaranteed 100% risk-free return).',
      dollarImpact: Math.round(missedMatchAnnual),
    });
  }

  const unusedTaxAdvantagedSpace =
    (has401k ? Math.max(0, k401BaseCap - used401k) : 0) +
    (hasIra ? Math.max(0, iraBaseCap - usedIra) : 0) +
    (hasHsa ? Math.max(0, hsaBaseCap - usedHsa) : 0);

  if (isWorkingNow && unusedTaxAdvantagedSpace > 1500 && (taxableContribAnnual > 1000 || (enginePlan.primarySalary || 0) > totalAnnualExpensesReal + annualEmployeeContrib + 25000)) {
    diagnostics.push({
      id: 'unused-tax-advantaged-space',
      severity: 'opportunity',
      category: 'contributions',
      title: `$${Math.round(unusedTaxAdvantagedSpace).toLocaleString()}/yr Unused Tax-Advantaged Limit Space`,
      description: `You have unused IRS contribution headroom across existing ${[hasHsa && usedHsa < hsaBaseCap ? 'HSA' : '', has401k && used401k < k401BaseCap ? '401(k)' : '', hasIra && usedIra < iraBaseCap ? 'IRA' : ''].filter(Boolean).join(', ')} accounts while funding taxable accounts or holding unallocated surplus.`,
      recommendation: 'Prioritize HSA (triple tax-free) and 401(k)/IRA limits before directing long-term retirement savings into taxable brokerage.',
      dollarImpact: Math.round(unusedTaxAdvantagedSpace * 0.22),
    });
  }

  // Unallocated working-year cash flow notice
  const yr0Unallocated = simOutput.yearlyResults[0]?.unallocatedCashFlow ?? 0;
  if (isWorkingNow && !enginePlan.settings?.sweepAccumulationSurplus && yr0Unallocated > 10000) {
    diagnostics.push({
      id: 'unallocated-working-surplus',
      severity: 'info',
      category: 'contributions',
      title: `$${Math.round(yr0Unallocated).toLocaleString()}/yr Unallocated Working-Year Cash Flow`,
      description: 'Accumulation years only invest explicitly configured per-account contributions; leftover free cash flow is not swept into investments.',
      recommendation: 'Add or increase account contributions under Settings -> Details, or enable "Sweep Unallocated Working-Year Cash Surplus" under Settings -> Rates.',
    });
  }

  // High-interest debt check
  const highAprDebts = enginePlan.liabilities.filter((l) => l.balance > 0 && l.interestRate >= 7.5);
  if (highAprDebts.length > 0) {
    const totalDebtBal = highAprDebts.reduce((s, d) => s + d.balance, 0);
    const maxApr = Math.max(...highAprDebts.map((d) => d.interestRate));
    diagnostics.push({
      id: 'high-interest-debt',
      severity: 'warning',
      category: 'contributions',
      title: `High-Interest Debt (${maxApr.toFixed(1)}% APR, $${Math.round(totalDebtBal).toLocaleString()} Balance)`,
      description: `${highAprDebts.map((d) => `${d.name} (${d.interestRate.toFixed(1)}%)`).join(', ')} exceeds typical after-tax market returns.`,
      recommendation: 'Prioritize paying down debt above 7–8% APR right after capturing any employer 401(k) match.',
      dollarImpact: Math.round(totalDebtBal * (maxApr / 100)),
    });
  }

  // ── 6. Pre-Medicare Healthcare Check ──────────────────────────────────────
  if (enginePlan.retirementAge < 65) {
    const hasHealthcarePre65 = enginePlan.events.some(
      (e) => e.category === 'expense' && e.type === 'healthcare' && e.amount > 0
    );
    if (!hasHealthcarePre65) {
      diagnostics.push({
        id: 'pre-medicare-healthcare-gap',
        severity: 'warning',
        category: 'healthcare',
        title: `No Pre-Medicare Healthcare Budget (Retiring at Age ${enginePlan.retirementAge})`,
        description: `Medicare does not begin until age 65. Retiring at ${enginePlan.retirementAge} requires ${65 - enginePlan.retirementAge} years of ACA marketplace, COBRA, or private health coverage.`,
        recommendation: 'Add a "Healthcare / Medical" expense event starting at retirement until age 65 (typically $6,000–$18,000/yr unsubsidized depending on household size).',
      });
    }
  }

  // Sort diagnostics by severity then descending dollar impact
  diagnostics.sort((a, b) => {
    const sevDiff = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sevDiff !== 0) return sevDiff;
    return (b.dollarImpact || 0) - (a.dollarImpact || 0);
  });

  // Compute plan readiness score & grade
  let score = 100;
  for (const d of diagnostics) {
    if (d.severity === 'critical') score -= 22;
    else if (d.severity === 'warning') score -= 9;
    else if (d.severity === 'opportunity') score -= 3;
  }
  score = Math.max(0, Math.min(100, Math.round(score)));

  let grade: PlanAuditReport['grade'] = 'A+';
  if (!simOutput.success || simOutput.depletionAge !== undefined) grade = score < 55 ? 'F' : 'D';
  else if (score >= 95) grade = 'A+';
  else if (score >= 88) grade = 'A';
  else if (score >= 82) grade = 'A-';
  else if (score >= 74) grade = 'B+';
  else if (score >= 66) grade = 'B';
  else if (score >= 55) grade = 'C';
  else grade = 'D';

  let statusLabel: string;
  let statusDescription: string;
  if (!simOutput.success || simOutput.depletionAge !== undefined) {
    statusLabel = 'High Risk / Depletes';
    statusDescription = `Portfolio depletes at age ${simOutput.depletionAge ?? enginePlan.retirementAge} (${score}/100)`;
  } else if (grade === 'A+' || grade === 'A') {
    statusLabel = 'Optimal Health';
    statusDescription = `${score}/100 readiness • Peak drawdown ${peakWithdrawalRate.toFixed(1)}% with strong legacy buffer`;
  } else if (grade === 'A-' || grade === 'B+' || grade === 'B') {
    statusLabel = 'Sustainable Plan';
    statusDescription = `${score}/100 readiness • Peak drawdown ${peakWithdrawalRate.toFixed(1)}% • ${diagnostics.length} audit ${diagnostics.length === 1 ? 'note' : 'notes'}`;
  } else if (grade === 'C') {
    statusLabel = 'Elevated Risk';
    statusDescription = `${score}/100 readiness • Peak drawdown ${peakWithdrawalRate.toFixed(1)}% with audit warnings`;
  } else {
    statusLabel = 'Needs Attention';
    statusDescription = `${score}/100 readiness • Resolve critical audit items to strengthen plan`;
  }

  return {
    score,
    grade,
    peakWithdrawalRate,
    statusLabel,
    statusDescription,
    diagnostics,
    strategyComparison,
    activeStrategyId,
    recommendedStrategyId: recommendedStrat.id,
    bridgeSummary: {
      yearsBefore59_5,
      penaltyFreeAtRetirementReal,
      targetAnnualExpensesReal: totalAnnualExpensesReal,
      yearsCovered,
    },
    contributionSummary: {
      annualEmployeeContrib,
      annualEmployerMatch,
      missedMatchAnnual,
      unusedTaxAdvantagedSpace,
    },
  };
}
