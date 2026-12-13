import { DEFAULT_2026_RULES } from '@/lib/constants/retirement-defaults';

/**
 * Official Social Security Administration (SSA) Benefit Estimation Utility
 * Uses AIME (Average Indexed Monthly Earnings) bend points and claiming multipliers from database tax rules.
 */

export interface SocialSecurityRuleOptions {
  ssWageBaseCap?: number;
  bendPoint1?: number;
  bendPoint2?: number;
  claimingMultipliers?: Record<number, number>;
  /** Number of covered earning years (0-35). Fewer than 35 years reduces AIME proportionally. */
  workingYears?: number;
}

/**
 * Calculates Primary Insurance Amount (PIA) at Full Retirement Age (FRA, Age 67)
 * based on SSA bend point rules.
 */
export function calculateSocialSecurityPIA(grossAnnualSalary: number, options?: SocialSecurityRuleOptions): number {
  if (!grossAnnualSalary || grossAnnualSalary <= 0) return 0;

  const wageCap = options?.ssWageBaseCap ?? DEFAULT_2026_RULES.ficaRules.ssWageBaseCap;
  const bp1 = options?.bendPoint1 ?? DEFAULT_2026_RULES.socialSecurityRules.bendPoint1;
  const bp2 = options?.bendPoint2 ?? DEFAULT_2026_RULES.socialSecurityRules.bendPoint2;
  const coveredRatio =
    options?.workingYears !== undefined
      ? Math.min(35, Math.max(0, options.workingYears)) / 35
      : 1;

  // AIME = Average Indexed Monthly Earnings over top 35 years (capped at wage base limit)
  const monthlyEarnings = (Math.min(grossAnnualSalary, wageCap) * coveredRatio) / 12;

  let pia = 0;
  if (monthlyEarnings <= bp1) {
    pia = 0.90 * monthlyEarnings;
  } else if (monthlyEarnings <= bp2) {
    pia = 0.90 * bp1 + 0.32 * (monthlyEarnings - bp1);
  } else {
    pia =
      0.90 * bp1 +
      0.32 * (bp2 - bp1) +
      0.15 * (monthlyEarnings - bp2);
  }

  return Math.round(pia);
}

/**
 * SSA Official Claiming Age Adjustment Multiplier relative to FRA (Age 67 = 100%)
 */
export function getSsClaimingMultiplier(age: number, options?: SocialSecurityRuleOptions): number {
  const claimAge = Math.min(70, Math.max(62, Math.round(Number(age) || 67)));
  const customTable = options?.claimingMultipliers ?? DEFAULT_2026_RULES.socialSecurityRules.claimingMultipliers;

  if (customTable && customTable[claimAge] !== undefined) {
    return customTable[claimAge];
  }

  if (claimAge <= 62) return 0.70;
  if (claimAge === 63) return 0.75;
  if (claimAge === 64) return 0.80;
  if (claimAge === 65) return 0.8667;
  if (claimAge === 66) return 0.9333;
  if (claimAge === 67) return 1.00;
  if (claimAge === 68) return 1.08;
  if (claimAge === 69) return 1.16;
  return 1.24;
}

/**
 * SSA Official Spousal Benefit Reduction Multiplier (no Delayed Retirement Credits):
 * - At FRA (67): 1.00 (of 50% of primary PIA)
 * - First 36 months early: 25/36% per month (= 25% at 36 months early -> 0.75)
 * - Beyond 36 months early (up to 60 months at age 62): additional 5/12% per month (= 0.65 at age 62)
 */
export function calculateSpousalSsMultiplier(claimAge: number, fra: number = 67): number {
  const clampedAge = Math.max(62, Math.min(70, Number(claimAge) || fra));
  if (clampedAge >= fra) return 1.0;
  const monthsEarly = Math.round((fra - clampedAge) * 12);
  const first36 = Math.min(36, monthsEarly);
  const beyond36 = Math.max(0, monthsEarly - 36);
  const reduction = first36 * (25 / 3600) + beyond36 * (5 / 1200);
  return Math.max(0.5, Math.round((1 - reduction) * 10000) / 10000);
}

/**
 * Calculates estimated monthly benefit adjusted for claiming age.
 */
export function calculateAdjustedSsBenefit(pia: number, claimAge: number, options?: SocialSecurityRuleOptions): number {
  const mult = getSsClaimingMultiplier(claimAge, options);
  return Math.round((pia || 0) * mult);
}

/**
 * Estimates monthly Social Security benefit directly from gross annual salary and target claiming age.
 */
export function estimateSsBenefitFromSalary(salary: number, claimAge: number = 67, options?: SocialSecurityRuleOptions): number {
  const pia = calculateSocialSecurityPIA(salary, options);
  return calculateAdjustedSsBenefit(pia, claimAge, options);
}
