import { describe, it, expect } from 'vitest';
import { runRetirementSimulation, EnginePlan } from '@/lib/services/retirement-engine';
import { buildEnginePlan } from '@/lib/utils/build-engine-plan';
import { DEFAULT_2026_RULES } from '@/lib/constants/retirement-defaults';

describe('FIRE Sanity Audit — Engine & Builder Correctness', () => {
  const baseSettings: NonNullable<EnginePlan['settings']> = {
    fixedInflationRate: 0,
    withholdingDeferred: 0,
    withholdingTaxable: 0,
    incomeTaxModifier: 0,
    capGainsTaxModifier: 0,
    heirFlatIncomeTaxRate: 25,
    stepUpBasis: true,
    realEstateLiquidationRate: 6,
    administrativeCostRate: 1,
    charitableGiving: 0,
    withdrawalMethod: 'textbook',
    enableRothConversions: false,
    avoidIrmaaCliffs: false,
    allowPenaltyWithdrawals: true,
  };

  it('tracks Roth conversion costBasis and enforces 5-year seasoning rule before age 59.5', () => {
    const currentYear = new Date().getFullYear();

    // Year 0: Retired at age 50 with Trad IRA, converts up to 12% bracket -> Roth IRA gains conversion basis & vintage.
    const buildLadderPlan = (withdrawAge: number): EnginePlan => ({
      id: `test-roth-vintage-${withdrawAge}`,
      name: 'Roth Seasoning Test',
      hasSpouse: false,
      primaryBirthYear: currentYear - 50,
      primaryBirthMonth: 1,
      filingStatus: 'single',
      retirementAge: 50,
      lifeExpectancyAge: withdrawAge + 1,
      withdrawalMethod: 'textbook',
      accounts: [
        {
          id: 'acc_trad',
          name: 'Traditional IRA',
          type: 'traditional_ira',
          owner: 'primary',
          balance: 100000,
          costBasis: 100000,
          expectedGrowthRate: 0,
          dividendYield: 0,
          reinvestDividends: true,
        },
        {
          id: 'acc_roth',
          name: 'Roth IRA',
          type: 'roth_ira',
          owner: 'primary',
          balance: 0,
          costBasis: 0,
          expectedGrowthRate: 0,
          dividendYield: 0,
          reinvestDividends: true,
        },
      ],
      liabilities: [],
      events: [
        // Only withdraw $20k starting at withdrawAge (using startTriggerType: 'age')
        {
          id: 'ev_exp',
          name: 'Delayed Draw',
          category: 'expense',
          type: 'living_expense',
          owner: 'primary',
          amount: 20000,
          frequency: 'yearly',
          growthRate: 0,
          adjustForInflation: false,
          startTriggerType: 'age',
          startTriggerValue: String(withdrawAge),
          endTriggerType: 'end_of_plan',
        },
      ],
      flows: [],
      settings: {
        ...baseSettings,
        withdrawalMethod: 'textbook',
        enableRothConversions: true,
        rothConversionTargetCeiling: 'top_of_12',
        allowPenaltyWithdrawals: true,
      },
      rules: DEFAULT_2026_RULES,
    });

    // Draw at age 52 (only 2 years after year-0 conversion -> UNSEASONED -> 10% penalty on converted basis drawn)
    const unseasonedSim = runRetirementSimulation(buildLadderPlan(52));
    const drawYearUnseasoned = unseasonedSim.yearlyResults.find((y) => y.primaryAge === 52)!;
    expect(drawYearUnseasoned.drawdownsByType.roth).toBeGreaterThan(0);
    expect(drawYearUnseasoned.earlyPenaltyTax).toBeGreaterThan(0);

    // Draw at age 56 (6 years after year-0 conversion -> SEASONED -> 0% early penalty on converted basis drawn)
    const seasonedPlan = buildLadderPlan(56);
    // Disable new conversions after age 51 so only aged year-0 vintage is drawn at 56?
    // Since total Trad is $100k, all or most converts in years 0-1 (ages 50-51), both >= 5 yrs seasoned by age 56!
    const seasonedSim = runRetirementSimulation(seasonedPlan);
    const drawYearSeasoned = seasonedSim.yearlyResults.find((y) => y.primaryAge === 56)!;
    expect(drawYearSeasoned.drawdownsByType.roth).toBeCloseTo(20000, 0);
    expect(drawYearSeasoned.earlyPenaltyTax).toBe(0);
  });

  it('allows tax_optimized withdrawal strategy to fall back to taxDeferred when non-deferred accounts are depleted', () => {
    const currentYear = new Date().getFullYear();
    const plan: EnginePlan = {
      id: 'test-tax-opt-fallback',
      name: 'Tax Optimized Fallback',
      hasSpouse: false,
      primaryBirthYear: currentYear - 62, // Age >= 59.5 (no early penalty)
      primaryBirthMonth: 1,
      filingStatus: 'single',
      retirementAge: 60,
      lifeExpectancyAge: 64,
      withdrawalMethod: 'tax_optimized',
      accounts: [
        {
          id: 'acc_trad',
          name: 'Traditional 401k',
          type: 'traditional_401k',
          owner: 'primary',
          balance: 500000,
          costBasis: 500000,
          expectedGrowthRate: 0,
          dividendYield: 0,
          reinvestDividends: true,
        },
        {
          id: 'acc_taxable',
          name: 'Brokerage',
          type: 'taxable',
          owner: 'primary',
          balance: 10000,
          costBasis: 10000,
          expectedGrowthRate: 0,
          dividendYield: 0,
          reinvestDividends: true,
        },
      ],
      liabilities: [],
      events: [
        {
          id: 'ev_exp',
          name: 'High Expense',
          category: 'expense',
          type: 'living_expense',
          owner: 'primary',
          amount: 120000, // Exceeds 12% bracket + $10k taxable -> must fall back to Trad 401k
          frequency: 'yearly',
          growthRate: 0,
          adjustForInflation: false,
          startTriggerType: 'now',
          endTriggerType: 'end_of_plan',
        },
      ],
      flows: [],
      settings: {
        ...baseSettings,
        withdrawalMethod: 'tax_optimized',
      },
      rules: DEFAULT_2026_RULES,
    };

    const sim = runRetirementSimulation(plan);
    expect(sim.yearlyResults[0].shortfall).toBeUndefined();
    expect(sim.yearlyResults[0].drawdownsByType.traditional).toBeGreaterThanOrEqual(110000);
  });

  it('indexes IRMAA MAGI thresholds and surcharges with inflation over long horizons', () => {
    const currentYear = new Date().getFullYear();
    // Single filer Tier 1 starts at $103k in 2026. If inflation = 3% for 25 years, threshold ~ $215k.
    // A constant $150k nominal income in year 20+ (when real income < $103k) should NOT breach inflated Tier 1!
    const plan: EnginePlan = {
      id: 'test-irmaa-inflation',
      name: 'IRMAA Inflation Test',
      hasSpouse: false,
      primaryBirthYear: currentYear - 45,
      primaryBirthMonth: 1,
      filingStatus: 'single',
      retirementAge: 60,
      lifeExpectancyAge: 72,
      accounts: [
        {
          id: 'acc_roth',
          name: 'Roth IRA',
          type: 'roth_ira',
          owner: 'primary',
          balance: 500000,
          costBasis: 500000,
          expectedGrowthRate: 0,
          dividendYield: 0,
          reinvestDividends: true,
        },
      ],
      liabilities: [],
      events: [
        {
          id: 'ev_pension',
          name: 'Fixed Nominal Pension',
          category: 'income',
          type: 'pension',
          owner: 'primary',
          amount: 150000,
          frequency: 'yearly',
          growthRate: 0,
          adjustForInflation: false,
          startTriggerType: 'now',
          endTriggerType: 'end_of_plan',
        },
      ],
      flows: [],
      settings: {
        ...baseSettings,
        fixedInflationRate: 3.0,
      },
      rules: DEFAULT_2026_RULES,
    };

    const sim = runRetirementSimulation(plan);
    const age66 = sim.yearlyResults.find((y) => y.primaryAge === 66)!;
    // After 21 years at 3% inflation, Tier 1 threshold is $103,000 * 1.03^21 ≈ $191,610 > $150,000 MAGI
    expect(age66.irmaaNotice).toBeUndefined();
    expect(age66.irmaaSurchargeAnnual).toBe(0);
  });

  it('deducts incremental taxes from retirement accounts when liquid accounts have zero balance', () => {
    const currentYear = new Date().getFullYear();
    // Age 60 retiree with ONLY a Traditional IRA doing Roth conversions (no cash, no brokerage, no RMD sweep).
    // Conversion tax (taxDelta > $1,000) has zero liquid accounts to draw from and must fall back to retirement accounts.
    const plan: EnginePlan = {
      id: 'test-tax-fallback',
      name: 'Tax Deduction Fallback',
      hasSpouse: false,
      primaryBirthYear: currentYear - 60,
      primaryBirthMonth: 1,
      filingStatus: 'single',
      retirementAge: 60,
      lifeExpectancyAge: 61,
      accounts: [
        {
          id: 'acc_trad',
          name: 'Traditional IRA',
          type: 'traditional_ira',
          owner: 'primary',
          balance: 500000,
          costBasis: 0,
          expectedGrowthRate: 0,
          dividendYield: 0,
          reinvestDividends: true,
        },
        {
          id: 'acc_roth',
          name: 'Roth IRA',
          type: 'roth_ira',
          owner: 'primary',
          balance: 0,
          costBasis: 0,
          expectedGrowthRate: 0,
          dividendYield: 0,
          reinvestDividends: true,
        },
      ],
      liabilities: [],
      events: [],
      flows: [],
      settings: {
        ...baseSettings,
        enableRothConversions: true,
        rothConversionTargetCeiling: 'top_of_12',
        withholdingDeferred: 0,
      },
      rules: DEFAULT_2026_RULES,
    };

    const sim = runRetirementSimulation(plan);
    const yr0 = sim.yearlyResults[0];
    expect(yr0.rothConversionAmount).toBeGreaterThan(20000);
    expect(yr0.taxesPaid).toBeGreaterThan(1000);
    expect(yr0.netWorth).toBeCloseTo(500000 - yr0.taxesPaid, 0);
  });

  it('persists unreinvested taxable dividends into cash balance across simulation years', () => {
    const currentYear = new Date().getFullYear();
    const plan: EnginePlan = {
      id: 'test-unreinvested-div',
      name: 'Unreinvested Dividends Cash',
      hasSpouse: false,
      primaryBirthYear: currentYear - 60,
      primaryBirthMonth: 1,
      filingStatus: 'single',
      retirementAge: 60,
      lifeExpectancyAge: 62,
      accounts: [
        {
          id: 'acc_brok',
          name: 'Brokerage',
          type: 'taxable',
          owner: 'primary',
          balance: 100000,
          costBasis: 100000,
          expectedGrowthRate: 0,
          dividendYield: 5.0,
          reinvestDividends: false,
          qualifiedDividendRatio: 1.0,
        },
        {
          id: 'acc_cash',
          name: 'Cash',
          type: 'cash',
          owner: 'primary',
          balance: 10000,
          costBasis: 10000,
          expectedGrowthRate: 0,
          dividendYield: 0,
          reinvestDividends: true,
        },
      ],
      liabilities: [],
      events: [],
      flows: [],
      settings: baseSettings,
      rules: DEFAULT_2026_RULES,
    };

    const sim = runRetirementSimulation(plan);
    // Year 0: Brokerage produces $5,000 dividend (0% LTCG bracket for single < $50.6k -> $5,000 net), added to Cash = $15,000.
    // Year 1: Brokerage still $100,000 produces another $5,000 dividend -> Cash should reach $20,000 (cumulative, not reset)!
    expect(sim.yearlyResults[0].portfolioBreakdown.cash).toBeCloseTo(15000, 0);
    expect(sim.yearlyResults[1].portfolioBreakdown.cash).toBeCloseTo(20000, 0);
  });

  it('buildEnginePlan preserves cash growth rate and subtracts dividendYield on slider return override', () => {
    const dbPlan = {
      id: 'plan_builder',
      name: 'Builder Test',
      primaryBirthYear: 1990,
      retirementAge: 60,
      lifeExpectancyAge: 95,
      accounts: [
        {
          id: 'a1',
          name: 'Savings',
          type: 'cash',
          balance: '20000',
          expectedGrowthRate: '2.0',
          dividendYield: '0.0',
          isIncluded: true,
        },
        {
          id: 'a2',
          name: 'Brokerage',
          type: 'taxable',
          balance: '100000',
          expectedGrowthRate: '5.5',
          dividendYield: '1.5',
          isIncluded: true,
        },
      ],
    };

    const overridden = buildEnginePlan(dbPlan, { expectedGrowthRate: 8.0 });
    const cashAcc = overridden.accounts.find((a) => a.id === 'a1')!;
    const brokAcc = overridden.accounts.find((a) => a.id === 'a2')!;

    expect(cashAcc.expectedGrowthRate).toBe(2.0);
    expect(brokAcc.expectedGrowthRate).toBeCloseTo(6.5, 5); // 8.0 total - 1.5 dividend
    expect(brokAcc.dividendYield).toBe(1.5);
  });
});
