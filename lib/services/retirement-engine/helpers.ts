import type { EngineEvent } from './types';

export type EventEscalationMode = 'cpi' | 'fixed' | 'custom' | 'worst_case_resolved';

export interface EventEscalationResolution {
  mode: EventEscalationMode;
  hasMultipleInflation: boolean;
  /** Effective annual compound percentage rate for display & fixed comparison. */
  effectiveRatePct: number;
  label: string;
  conflictNote?: string;
  normalized: {
    adjustForInflation: boolean;
    growthRate: number;
  };
}

/**
 * Resolves an income or expense event's growth/inflation setting cleanly.
 *
 * When both CPI tracking (`adjustForInflation`) and a positive growth rate
 * (`growthRate > 0`) are present on the same event, the engine does NOT compound
 * them together — it resolves to the conservative worst case:
 * - Expenses: higher of plan inflation vs event growth rate
 * - Income: lower of plan inflation vs event growth rate
 */
export function resolveEventEscalation(
  ev: { category?: string | null; growthRate?: number | string | null; adjustForInflation?: boolean | null },
  planInflationPct: number = 3.0
): EventEscalationResolution {
  const rawGrowthNum = typeof ev.growthRate === 'number' ? ev.growthRate : parseFloat(String(ev.growthRate ?? '0'));
  const rawGrowth = Number.isFinite(rawGrowthNum) ? rawGrowthNum : 0;
  const cpi = Number.isFinite(planInflationPct) ? planInflationPct : 3.0;
  const adjustForInf = ev.adjustForInflation !== false;

  if (adjustForInf && rawGrowth > 0) {
    const isIncome = ev.category === 'income';
    const pickCpi = isIncome ? cpi <= rawGrowth : cpi >= rawGrowth;
    const chosenRate = pickCpi ? cpi : rawGrowth;
    const normalized = pickCpi
      ? { adjustForInflation: true, growthRate: 0 }
      : { adjustForInflation: false, growthRate: rawGrowth };
    const direction = isIncome ? 'lower (more conservative)' : 'higher (worst-case)';
    return {
      mode: 'worst_case_resolved',
      hasMultipleInflation: true,
      effectiveRatePct: chosenRate,
      label: `${chosenRate.toFixed(1)}%/yr (worst-case)`,
      conflictNote: `Both Plan CPI (${cpi.toFixed(1)}%/yr) and an event rate (${rawGrowth.toFixed(1)}%/yr) were configured. Using the ${direction} rate of ${chosenRate.toFixed(1)}%/yr without double-compounding.`,
      normalized,
    };
  }

  if (!adjustForInf && rawGrowth === 0) {
    return {
      mode: 'fixed',
      hasMultipleInflation: false,
      effectiveRatePct: 0,
      label: 'Fixed amount (0%/yr)',
      normalized: { adjustForInflation: false, growthRate: 0 },
    };
  }

  if (adjustForInf && rawGrowth === 0) {
    return {
      mode: 'cpi',
      hasMultipleInflation: false,
      effectiveRatePct: cpi,
      label: `Tracks Plan Inflation (${cpi.toFixed(1)}%/yr)`,
      normalized: { adjustForInflation: true, growthRate: 0 },
    };
  }

  // Either !adjustForInf with non-zero custom rate, or explicit negative real adjustment (rawGrowth < 0 with CPI)
  const effectiveRatePct = adjustForInf
    ? ((1 + cpi / 100) * (1 + rawGrowth / 100) - 1) * 100
    : rawGrowth;

  return {
    mode: 'custom',
    hasMultipleInflation: false,
    effectiveRatePct,
    label: adjustForInf
      ? `${effectiveRatePct.toFixed(1)}%/yr (CPI ${rawGrowth >= 0 ? '+' : ''}${rawGrowth.toFixed(1)}%)`
      : `${rawGrowth.toFixed(1)}%/yr custom rate`,
    normalized: { adjustForInflation: adjustForInf, growthRate: rawGrowth },
  };
}

/**
 * Computes the cumulative compounding multiplier for an income/expense event
 * at `yearOffset`, preventing double-inflation stacking when both flags exist.
 */
export function computeEventMultiplier(
  ev: { category?: string | null; growthRate?: number | string | null; adjustForInflation?: boolean | null },
  yearOffset: number,
  compoundInflation: number,
  inflationRate: number,
  yearlyInflationRates?: number[]
): number {
  if (yearOffset <= 0) return 1;
  const rawGrowthNum = typeof ev.growthRate === 'number' ? ev.growthRate : parseFloat(String(ev.growthRate ?? '0'));
  const rawGrowth = Number.isFinite(rawGrowthNum) ? rawGrowthNum : 0;
  const adjustForInf = ev.adjustForInflation !== false;

  if (adjustForInf && rawGrowth > 0) {
    const isIncome = ev.category === 'income';
    const evRateDecimal = rawGrowth / 100;
    if (yearlyInflationRates && yearlyInflationRates.length > 0) {
      let factor = 1.0;
      for (let y = 0; y < yearOffset; y++) {
        const yrInf = yearlyInflationRates[y] ?? inflationRate;
        const worstYrRate = isIncome ? Math.min(yrInf, evRateDecimal) : Math.max(yrInf, evRateDecimal);
        factor *= 1 + worstYrRate;
      }
      return factor;
    }
    const worstRate = isIncome
      ? Math.min(inflationRate, evRateDecimal)
      : Math.max(inflationRate, evRateDecimal);
    return Math.pow(1 + worstRate, yearOffset);
  }

  const growthMult = Math.pow(1 + rawGrowth / 100, yearOffset);
  const inflMult = adjustForInf ? compoundInflation : 1;
  return growthMult * inflMult;
}

export function getYearSalary(
  baseSalary: number,
  baseYear: number,
  raisePct: number,
  overrides: Record<number, number> | undefined,
  targetYear: number
): number {
  if (baseSalary <= 0) return 0;

  let effectiveBase = baseSalary;
  let effectiveBaseYear = baseYear;

  if (overrides) {
    const overrideYears = Object.keys(overrides)
      .map(Number)
      .filter((y) => y <= targetYear)
      .sort((a, b) => b - a);
    if (overrideYears.length > 0) {
      const latestOverrideYear = overrideYears[0];
      effectiveBase = overrides[latestOverrideYear];
      effectiveBaseYear = latestOverrideYear;
    }
  }

  const yearDiff = targetYear - effectiveBaseYear;
  if (yearDiff <= 0) return effectiveBase;
  return effectiveBase * Math.pow(1 + raisePct / 100, yearDiff);
}

export function isEventActive(
  ev: EngineEvent,
  simYear: number,
  primaryAge: number,
  primaryRetirementAge: number,
  spouseAge?: number,
  spouseRetirementAge?: number,
  yearOffset: number = 0
): boolean {
  const isSpouseEvent = ev.owner === 'spouse';
  const evalAge = isSpouseEvent && spouseAge !== undefined ? spouseAge : primaryAge;
  const evalRetirementAge = isSpouseEvent && spouseRetirementAge !== undefined ? spouseRetirementAge : primaryRetirementAge;

  if (ev.startTriggerType === 'age' && ev.startTriggerValue) {
    if (evalAge < parseInt(ev.startTriggerValue, 10)) return false;
  } else if (ev.startTriggerType === 'year' && ev.startTriggerValue) {
    if (simYear < parseInt(ev.startTriggerValue, 10)) return false;
  } else if (ev.startTriggerType === 'retirement') {
    if (evalAge < evalRetirementAge) return false;
  }

  if (ev.endTriggerType === 'age' && ev.endTriggerValue) {
    if (evalAge > parseInt(ev.endTriggerValue, 10)) return false;
  } else if (ev.endTriggerType === 'year' && ev.endTriggerValue) {
    if (simYear > parseInt(ev.endTriggerValue, 10)) return false;
  } else if (ev.endTriggerType === 'retirement') {
    if (evalAge >= evalRetirementAge) return false;
  } else if ((ev.endTriggerType === 'after_n_years' || ev.endTriggerType === 'duration') && ev.endTriggerValue) {
    const duration = parseInt(ev.endTriggerValue, 10);
    if (!isNaN(duration) && duration > 0) {
      if (ev.startTriggerType === 'retirement') {
        if (evalAge >= evalRetirementAge + duration) return false;
      } else if (ev.startTriggerType === 'age' && ev.startTriggerValue) {
        const startAge = parseInt(ev.startTriggerValue, 10);
        if (evalAge >= startAge + duration) return false;
      } else if (ev.startTriggerType === 'year' && ev.startTriggerValue) {
        const startYear = parseInt(ev.startTriggerValue, 10);
        if (simYear >= startYear + duration) return false;
      } else {
        if (yearOffset >= duration) return false;
      }
    }
  }

  return true;
}

export function getSsClaimingMultiplier(age: number, rules?: any): number {
  const customTable = rules?.socialSecurityRules?.claimingMultipliers;
  if (customTable && customTable[age] !== undefined) {
    return customTable[age];
  }
  if (age <= 62) return 0.70;
  if (age === 63) return 0.75;
  if (age === 64) return 0.80;
  if (age === 65) return 0.8667;
  if (age === 66) return 0.9333;
  if (age === 67) return 1.00;
  if (age === 68) return 1.08;
  if (age === 69) return 1.16;
  return 1.24;
}

