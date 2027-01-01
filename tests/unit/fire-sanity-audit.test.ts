import { describe, it, expect } from 'vitest';
import { runRetirementSimulation, runPlanDiagnostics, EnginePlan } from '@/lib/services/retirement-engine';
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

describe('Fiduciary Pre-59.5 Penalty Minimization & Plan Diagnostics', () => {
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

  it('draws Roth contribution basis first with $0 penalty across textbook, tax_optimized, tax_deferred_first & proportional pre-59.5', () => {
    const currentYear = new Date().getFullYear();
    for (const method of ['textbook', 'tax_optimized', 'tax_deferred_first', 'proportional'] as const) {
      const plan: EnginePlan = {
        id: `pre59-roth-basis-${method}`,
        name: 'Early Retiree Roth Basis Shield',
        hasSpouse: false,
        primaryBirthYear: currentYear - 50,
        primaryBirthMonth: 1,
        filingStatus: 'single',
        retirementAge: 50,
        lifeExpectancyAge: 51,
        withdrawalMethod: method,
        accounts: [
          {
            id: 'acc_trad',
            name: 'Traditional IRA',
            type: 'traditional_ira',
            owner: 'primary',
            balance: 200000,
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
            balance: 100000,
            costBasis: 80000,
            expectedGrowthRate: 0,
            dividendYield: 0,
            reinvestDividends: true,
          },
        ],
        liabilities: [],
        events: [
          {
            id: 'ev_exp',
            name: 'Living Expenses',
            category: 'expense',
            type: 'living_expense',
            owner: 'primary',
            amount: 50000,
            frequency: 'yearly',
            growthRate: 0,
            adjustForInflation: false,
            startTriggerType: 'now',
            endTriggerType: 'end_of_plan',
          },
        ],
        flows: [],
        settings: { ...baseSettings, withdrawalMethod: method },
        rules: DEFAULT_2026_RULES,
      };

      const sim = runRetirementSimulation(plan);
      expect(sim.yearlyResults[0].drawdownsByType.roth).toBe(50000);
      expect(sim.yearlyResults[0].drawdownsByType.traditional).toBe(0);
      expect(sim.yearlyResults[0].earlyPenaltyTax).toBe(0);
    }
  });

  it('prefers taxable brokerage before penalized Roth earnings (0 basis) before age 59.5', () => {
    const currentYear = new Date().getFullYear();
    const plan: EnginePlan = {
      id: 'pre59-taxable-vs-roth-earnings',
      name: 'Taxable vs Zero-Basis Roth',
      hasSpouse: false,
      primaryBirthYear: currentYear - 50,
      primaryBirthMonth: 1,
      filingStatus: 'single',
      retirementAge: 50,
      lifeExpectancyAge: 51,
      withdrawalMethod: 'tax_optimized',
      accounts: [
        {
          id: 'acc_roth',
          name: 'Roth Earnings Only',
          type: 'roth_ira',
          owner: 'primary',
          balance: 100000,
          costBasis: 0,
          expectedGrowthRate: 0,
          dividendYield: 0,
          reinvestDividends: true,
        },
        {
          id: 'acc_taxable',
          name: 'Brokerage',
          type: 'taxable',
          owner: 'primary',
          balance: 100000,
          costBasis: 80000,
          expectedGrowthRate: 0,
          dividendYield: 0,
          reinvestDividends: true,
        },
      ],
      liabilities: [],
      events: [
        {
          id: 'ev_exp',
          name: 'Expenses',
          category: 'expense',
          type: 'living_expense',
          owner: 'primary',
          amount: 40000,
          frequency: 'yearly',
          growthRate: 0,
          adjustForInflation: false,
          startTriggerType: 'now',
          endTriggerType: 'end_of_plan',
        },
      ],
      flows: [],
      settings: { ...baseSettings, withdrawalMethod: 'tax_optimized' },
      rules: DEFAULT_2026_RULES,
    };

    const sim = runRetirementSimulation(plan);
    expect(sim.yearlyResults[0].drawdownsByType.taxable).toBeCloseTo(40000, 0);
    expect(sim.yearlyResults[0].drawdownsByType.roth).toBe(0);
    expect(sim.yearlyResults[0].earlyPenaltyTax).toBe(0);
  });

  it('draws qualified HSA medical first and puts non-qualified 20%-penalized HSA last behind Traditional pre-59.5', () => {
    const currentYear = new Date().getFullYear();
    const plan: EnginePlan = {
      id: 'pre59-hsa-ordering',
      name: 'HSA Penalty Ordering',
      hasSpouse: false,
      primaryBirthYear: currentYear - 50,
      primaryBirthMonth: 1,
      filingStatus: 'single',
      retirementAge: 50,
      lifeExpectancyAge: 51,
      withdrawalMethod: 'textbook',
      accounts: [
        {
          id: 'acc_hsa',
          name: 'HSA',
          type: 'hsa',
          owner: 'primary',
          balance: 50000,
          costBasis: 50000,
          expectedGrowthRate: 0,
          dividendYield: 0,
          reinvestDividends: true,
        },
        {
          id: 'acc_trad',
          name: 'Traditional IRA',
          type: 'traditional_ira',
          owner: 'primary',
          balance: 100000,
          costBasis: 0,
          expectedGrowthRate: 0,
          dividendYield: 0,
          reinvestDividends: true,
        },
      ],
      liabilities: [],
      events: [
        {
          id: 'ev_med',
          name: 'Healthcare',
          category: 'expense',
          type: 'healthcare',
          owner: 'primary',
          amount: 10000,
          frequency: 'yearly',
          growthRate: 0,
          adjustForInflation: false,
          startTriggerType: 'now',
          endTriggerType: 'end_of_plan',
        },
        {
          id: 'ev_living',
          name: 'Living',
          category: 'expense',
          type: 'living_expense',
          owner: 'primary',
          amount: 30000,
          frequency: 'yearly',
          growthRate: 0,
          adjustForInflation: false,
          startTriggerType: 'now',
          endTriggerType: 'end_of_plan',
        },
      ],
      flows: [],
      settings: baseSettings,
      rules: DEFAULT_2026_RULES,
    };

    const sim = runRetirementSimulation(plan);
    const yr0 = sim.yearlyResults[0];
    // $10k qualified HSA drawn with 0% penalty; remaining $30k comes from 10%-penalized Traditional, NOT 20%-penalized HSA!
    expect(yr0.drawdownsByType.hsa).toBe(10000);
    expect(yr0.drawdownsByType.traditional).toBe(30000);
    expect(yr0.earlyPenaltyTax).toBeCloseTo(3000, 0);
  });

  it('carries unused Roth conversion headroom to the spouse holding Traditional assets in MFJ', () => {
    const currentYear = new Date().getFullYear();
    const plan: EnginePlan = {
      id: 'mfj-roth-rollover',
      name: 'MFJ Asymmetric Roth Conversion',
      hasSpouse: true,
      primaryBirthYear: currentYear - 60,
      spouseBirthYear: currentYear - 60,
      primaryBirthMonth: 1,
      filingStatus: 'married_joint',
      retirementAge: 60,
      spouseRetirementAge: 60,
      lifeExpectancyAge: 61,
      accounts: [
        {
          id: 'acc_prim_trad',
          name: 'Primary 401k',
          type: 'traditional_401k',
          owner: 'primary',
          balance: 200000,
          costBasis: 0,
          expectedGrowthRate: 0,
          dividendYield: 0,
          reinvestDividends: true,
        },
        {
          id: 'acc_spouse_roth',
          name: 'Spouse Roth',
          type: 'roth_ira',
          owner: 'spouse',
          balance: 50000,
          costBasis: 50000,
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
      },
      rules: DEFAULT_2026_RULES,
    };

    const sim = runRetirementSimulation(plan);
    // Single primary holds all Traditional; full MFJ std deduction + 12% bracket headroom (~$130k+) should be used instead of truncating at 50%!
    expect(sim.yearlyResults[0].rothConversionAmount).toBeGreaterThan(100000);
  });

  it('runPlanDiagnostics flags double inflation, missed match, high APR debt, pre-Medicare gap & optimal strategy', () => {
    const currentYear = new Date().getFullYear();
    const flawedPlan: EnginePlan = {
      id: 'diag-flawed-plan',
      name: 'Flawed Plan',
      hasSpouse: false,
      primaryBirthYear: currentYear - 40,
      primaryBirthMonth: 1,
      filingStatus: 'single',
      retirementAge: 50,
      lifeExpectancyAge: 85,
      primarySalary: 150000,
      withdrawalMethod: 'textbook',
      accounts: [
        {
          id: 'acc_401k',
          name: '401(k)',
          type: 'traditional_401k',
          owner: 'primary',
          balance: 300000,
          costBasis: 0,
          expectedGrowthRate: 5.5,
          dividendYield: 1.5,
          reinvestDividends: true,
          contributionMode: 'percentage',
          contributionValue: 2, // Below 5% match limit!
          companyMatchRate: 1.0,
          companyMatchLimit: 5.0,
        },
      ],
      liabilities: [
        {
          id: 'debt_cc',
          name: 'High APR Card',
          owner: 'primary',
          balance: 15000,
          interestRate: 19.9,
          monthlyPayment: 500,
          yearsRemaining: 4,
        },
      ],
      events: [
        {
          id: 'ev_living',
          name: 'Living Expenses',
          category: 'expense',
          type: 'living_expense',
          owner: 'primary',
          amount: 55000,
          frequency: 'yearly',
          growthRate: 3.0, // Double-inflated with adjustForInflation: true!
          adjustForInflation: true,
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

    const sim = runRetirementSimulation(flawedPlan);
    const report = runPlanDiagnostics(flawedPlan, sim);

    const ids = report.diagnostics.map((d) => d.id);
    expect(ids).toContain('double-inflation-ev_living');
    expect(ids).toContain('missed-employer-match');
    expect(ids).toContain('high-interest-debt');
    expect(ids).toContain('pre-medicare-healthcare-gap');
    expect(report.contributionSummary.missedMatchAnnual).toBeCloseTo(4500, 0); // (5% - 2%) * 150k
    expect(report.strategyComparison.length).toBe(5);
    expect(report.score).toBeLessThan(85);
  });

  it('runPlanDiagnostics unifies peakWithdrawalRate thresholds and status labels with depletion', () => {
    const currentYear = new Date().getFullYear();
    const makePlan = (balance: number, annualExpense: number): EnginePlan => ({
      id: `wr-test-${balance}-${annualExpense}`,
      name: 'WR Test Plan',
      hasSpouse: false,
      primaryBirthYear: currentYear - 60,
      primaryBirthMonth: 1,
      filingStatus: 'single',
      retirementAge: 60,
      lifeExpectancyAge: 90,
      primarySalary: 0,
      withdrawalMethod: 'textbook',
      accounts: [
        {
          id: 'acc_roth',
          name: 'Roth IRA',
          type: 'roth_ira',
          owner: 'primary',
          balance,
          costBasis: balance,
          expectedGrowthRate: 7.0,
          dividendYield: 0,
          reinvestDividends: true,
        },
      ],
      liabilities: [],
      events: [
        {
          id: 'ev_exp',
          name: 'Living',
          category: 'expense',
          type: 'living_expense',
          owner: 'primary',
          amount: annualExpense,
          frequency: 'yearly',
          growthRate: 0,
          adjustForInflation: true,
          startTriggerType: 'now',
          endTriggerType: 'end_of_plan',
        },
        {
          id: 'ev_hc',
          name: 'Healthcare',
          category: 'expense',
          type: 'healthcare',
          owner: 'primary',
          amount: 10000,
          frequency: 'yearly',
          growthRate: 0,
          adjustForInflation: true,
          startTriggerType: 'now',
          endTriggerType: 'end_of_plan',
        },
      ],
      flows: [],
      settings: {
        ...baseSettings,
        fixedInflationRate: 3.0,
        enableRothConversions: false,
      },
      rules: DEFAULT_2026_RULES,
    });

    // Low WR (<= 3.8%): $2M balance, $50k total expenses (~2.5% WR)
    const lowPlan = makePlan(2_000_000, 40_000);
    const lowReport = runPlanDiagnostics(lowPlan, runRetirementSimulation(lowPlan));
    expect(lowReport.peakWithdrawalRate).toBeLessThanOrEqual(3.8);
    expect(lowReport.diagnostics.map((d) => d.id)).not.toContain('moderate-withdrawal-rate');
    expect(lowReport.diagnostics.map((d) => d.id)).not.toContain('elevated-withdrawal-rate');
    expect(lowReport.statusLabel).toBe('Optimal Health');
    expect(lowReport.statusDescription).toContain(`${lowReport.score}/100`);

    // Moderate WR (3.8% < WR <= 5.5%): $1.5M balance, $65k total expenses (~4.3% start) with modest SS at 65 so peak stays <= 5.5%
    const modPlan = makePlan(1_500_000, 55_000);
    modPlan.primarySsMonthlyAmount = 1500;
    modPlan.primarySsStartAge = 65;
    const modReport = runPlanDiagnostics(modPlan, runRetirementSimulation(modPlan));
    expect(modReport.peakWithdrawalRate).toBeGreaterThan(3.8);
    expect(modReport.peakWithdrawalRate).toBeLessThanOrEqual(5.5);
    expect(modReport.diagnostics.map((d) => d.id)).toContain('moderate-withdrawal-rate');
    expect(modReport.diagnostics.map((d) => d.id)).not.toContain('elevated-withdrawal-rate');

    // Elevated WR (> 5.5%, non-depleting): $1.5M balance, $90k total expenses (~6% start, survives @ 7% real-ish or high SS)
    const elevPlan = makePlan(1_800_000, 100_000);
    elevPlan.primarySsMonthlyAmount = 4000;
    elevPlan.primarySsStartAge = 65;
    const elevSim = runRetirementSimulation(elevPlan);
    const elevReport = runPlanDiagnostics(elevPlan, elevSim);
    expect(elevSim.success).toBe(true);
    expect(elevReport.peakWithdrawalRate).toBeGreaterThan(5.5);
    expect(elevReport.diagnostics.map((d) => d.id)).toContain('elevated-withdrawal-rate');
    expect(elevReport.diagnostics.map((d) => d.id)).not.toContain('moderate-withdrawal-rate');

    // Depleting plan: no withdrawal-rate warning/opportunity emitted, grade is D or F
    const deplPlan = makePlan(300_000, 80_000);
    const deplSim = runRetirementSimulation(deplPlan);
    const deplReport = runPlanDiagnostics(deplPlan, deplSim);
    expect(deplSim.success).toBe(false);
    expect(deplReport.diagnostics.map((d) => d.id)).not.toContain('elevated-withdrawal-rate');
    expect(deplReport.diagnostics.map((d) => d.id)).not.toContain('moderate-withdrawal-rate');
    expect(['D', 'F']).toContain(deplReport.grade);
    expect(deplReport.statusLabel).toBe('High Risk / Depletes');
  });

  it('Item #1: scopes Rule of 55 to active/eligible 401(k) and flags frozen former 401(k) rollover opportunity', () => {
    const currentYear = new Date().getFullYear();
    const plan: EnginePlan = {
      id: 'rule55-scoped',
      name: 'Scoped Rule of 55',
      hasSpouse: false,
      primaryBirthYear: currentYear - 55,
      primaryBirthMonth: 1,
      filingStatus: 'single',
      retirementAge: 55,
      lifeExpectancyAge: 62,
      primarySalary: 0,
      withdrawalMethod: 'textbook',
      accounts: [
        {
          id: 'former_401k',
          name: 'Former Employer 401k',
          type: 'traditional_401k',
          owner: 'primary',
          balance: 100000,
          costBasis: 100000,
          expectedGrowthRate: 0,
          dividendYield: 0,
          reinvestDividends: true,
          contributionMode: 'none',
          ruleOf55Eligible: false,
        },
        {
          id: 'active_401k',
          name: 'Active Employer 401k',
          type: 'traditional_401k',
          owner: 'primary',
          balance: 100000,
          costBasis: 100000,
          expectedGrowthRate: 0,
          dividendYield: 0,
          reinvestDividends: true,
          contributionMode: 'percentage',
          contributionValue: 5,
          ruleOf55Eligible: true,
        },
      ],
      liabilities: [],
      events: [
        {
          id: 'ev_exp',
          name: 'Living',
          category: 'expense',
          type: 'living_expense',
          owner: 'primary',
          amount: 120000,
          frequency: 'yearly',
          growthRate: 0,
          adjustForInflation: false,
          startTriggerType: 'now',
          endTriggerType: 'end_of_plan',
        },
      ],
      flows: [],
      settings: { ...baseSettings, allowPenaltyWithdrawals: true },
      rules: DEFAULT_2026_RULES,
    };

    const sim = runRetirementSimulation(plan);
    const yr0 = sim.yearlyResults[0];
    // Pass 1 draws $100k penalty-free from active_401k; Pass 2 pulls $20k from former_401k with 10% penalty ($2k)
    expect(yr0.earlyPenaltyTax).toBeCloseTo(2000, 0);
    const diag = runPlanDiagnostics(plan, sim);
    expect(diag.diagnostics.map((d) => d.id)).toContain('rule-of-55-rollover-opportunity');
  });

  it('Item #2: tracks unallocatedCashFlow and respects sweepAccumulationSurplus toggle', () => {
    const currentYear = new Date().getFullYear();
    const baseWorkingPlan = (sweep: boolean): EnginePlan => ({
      id: `surplus-test-${sweep}`,
      name: 'Surplus Test',
      hasSpouse: false,
      primaryBirthYear: currentYear - 40,
      primaryBirthMonth: 1,
      filingStatus: 'single',
      retirementAge: 60,
      lifeExpectancyAge: 80,
      primarySalary: 200000,
      primarySalaryYear: currentYear,
      primarySalaryRaisePct: 0,
      withdrawalMethod: 'textbook',
      accounts: [
        {
          id: 'taxable',
          name: 'Brokerage',
          type: 'taxable',
          owner: 'primary',
          balance: 50000,
          costBasis: 50000,
          expectedGrowthRate: 0,
          dividendYield: 0,
          reinvestDividends: true,
          contributionMode: 'fixed_amount',
          contributionValue: 10000,
          isSurplusDestination: true,
        },
      ],
      liabilities: [],
      events: [
        {
          id: 'ev_exp',
          name: 'Living',
          category: 'expense',
          type: 'living_expense',
          owner: 'primary',
          amount: 80000,
          frequency: 'yearly',
          growthRate: 0,
          adjustForInflation: false,
          startTriggerType: 'now',
          endTriggerType: 'end_of_plan',
        },
      ],
      flows: [],
      settings: { ...baseSettings, sweepAccumulationSurplus: sweep },
      rules: DEFAULT_2026_RULES,
    });

    const noSweepPlan = baseWorkingPlan(false);
    const noSweepSim = runRetirementSimulation(noSweepPlan);
    expect(noSweepSim.yearlyResults[0].unallocatedCashFlow).toBeGreaterThan(40000);
    expect(noSweepSim.yearlyResults[0].netWorth).toBeCloseTo(60000, 0);
    const noSweepDiag = runPlanDiagnostics(noSweepPlan, noSweepSim);
    expect(noSweepDiag.diagnostics.map((d) => d.id)).toContain('unallocated-working-surplus');

    const sweepPlan = baseWorkingPlan(true);
    const sweepSim = runRetirementSimulation(sweepPlan);
    expect(sweepSim.yearlyResults[0].unallocatedCashFlow).toBe(0);
    expect(sweepSim.yearlyResults[0].netWorth).toBeCloseTo(60000 + (noSweepSim.yearlyResults[0].unallocatedCashFlow ?? 0), 0);
  });

  it('Item #3: counts only Roth cost basis (not earnings) in pre-59.5 bridgeSummary', () => {
    const currentYear = new Date().getFullYear();
    const plan: EnginePlan = {
      id: 'bridge-basis-only',
      name: 'Bridge Basis Test',
      hasSpouse: false,
      primaryBirthYear: currentYear - 50,
      primaryBirthMonth: 1,
      filingStatus: 'single',
      retirementAge: 50,
      lifeExpectancyAge: 75,
      primarySalary: 0,
      withdrawalMethod: 'textbook',
      accounts: [
        {
          id: 'roth_big',
          name: 'Roth IRA',
          type: 'roth_ira',
          owner: 'primary',
          balance: 400000,
          costBasis: 100000,
          expectedGrowthRate: 0,
          dividendYield: 0,
          reinvestDividends: true,
        },
      ],
      liabilities: [],
      events: [
        {
          id: 'ev_exp',
          name: 'Living',
          category: 'expense',
          type: 'living_expense',
          owner: 'primary',
          amount: 40000,
          frequency: 'yearly',
          growthRate: 0,
          adjustForInflation: false,
          startTriggerType: 'now',
          endTriggerType: 'end_of_plan',
        },
      ],
      flows: [],
      settings: { ...baseSettings, fixedInflationRate: 0 },
      rules: DEFAULT_2026_RULES,
    };

    const sim = runRetirementSimulation(plan);
    const report = runPlanDiagnostics(plan, sim);
    // After $40k year-1 withdrawal from $100k basis, remaining basis is $60k (well below $400k balance)
    expect(report.bridgeSummary.penaltyFreeAtRetirementReal).toBeLessThanOrEqual(100000);
    expect(report.bridgeSummary.penaltyFreeAtRetirementReal).toBeCloseTo(60000, 0);
  });

  it('Item #4: enforces ACA 400% FPL cliff by default and allows opt-out override', () => {
    const currentYear = new Date().getFullYear();
    const makeAcaCliffPlan = (tradWithdraw: number, enforceAcaCliff: boolean): EnginePlan => ({
      id: `aca-cliff-${tradWithdraw}-${enforceAcaCliff}`,
      name: 'ACA Cliff Test',
      hasSpouse: false,
      primaryBirthYear: currentYear - 58,
      primaryBirthMonth: 1,
      filingStatus: 'single',
      retirementAge: 58,
      lifeExpectancyAge: 66,
      primarySalary: 0,
      withdrawalMethod: 'textbook',
      accounts: [
        {
          id: 'trad',
          name: 'Trad IRA',
          type: 'traditional_ira',
          owner: 'primary',
          balance: 1000000,
          costBasis: 0,
          expectedGrowthRate: 0,
          dividendYield: 0,
          reinvestDividends: true,
        },
      ],
      liabilities: [],
      events: [
        {
          id: 'ev_exp',
          name: 'Living',
          category: 'expense',
          type: 'living_expense',
          owner: 'primary',
          amount: tradWithdraw,
          frequency: 'yearly',
          growthRate: 0,
          adjustForInflation: false,
          startTriggerType: 'now',
          endTriggerType: 'end_of_plan',
        },
      ],
      flows: [],
      settings: { ...baseSettings, fixedInflationRate: 0, enforceAcaCliff },
      rules: DEFAULT_2026_RULES,
    });

    // Single FPL = $15,960 -> 400% FPL = $63,840; $50k draw (~$54k MAGI) is < 400% -> subsidy > 0
    const underSim = runRetirementSimulation(makeAcaCliffPlan(50000, true));
    expect(underSim.yearlyResults[0].acaSubsidy).toBeGreaterThan(0);

    // $75k draw (~$82k MAGI) is > 400% FPL -> $0 under default cliff, > 0 when cliff disabled
    const overCliffOn = runRetirementSimulation(makeAcaCliffPlan(75000, true));
    expect(overCliffOn.yearlyResults[0].acaSubsidy).toBe(0);

    const overCliffOff = runRetirementSimulation(makeAcaCliffPlan(75000, false));
    expect(overCliffOff.yearlyResults[0].acaSubsidy).toBeGreaterThan(0);
  });

  it('Item #8: records tax gross-up in taxDrawdownsByType and reconciles with MAGI and balance delta', () => {
    const currentYear = new Date().getFullYear();
    const plan: EnginePlan = {
      id: 'tax-grossup-telemetry',
      name: 'Tax Gross-Up Test',
      hasSpouse: false,
      primaryBirthYear: currentYear - 62,
      primaryBirthMonth: 1,
      filingStatus: 'single',
      retirementAge: 62,
      lifeExpectancyAge: 65,
      primarySalary: 0,
      withdrawalMethod: 'textbook',
      accounts: [
        {
          id: 'trad',
          name: 'Trad IRA',
          type: 'traditional_ira',
          owner: 'primary',
          balance: 1000000,
          costBasis: 0,
          expectedGrowthRate: 0,
          dividendYield: 0,
          reinvestDividends: true,
        },
      ],
      liabilities: [],
      events: [
        {
          id: 'ev_exp',
          name: 'Living',
          category: 'expense',
          type: 'living_expense',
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
      settings: { ...baseSettings, fixedInflationRate: 0 },
      rules: DEFAULT_2026_RULES,
    };

    const sim = runRetirementSimulation(plan);
    const yr0 = sim.yearlyResults[0];
    const grossTradDraw = yr0.drawdownsByType.traditional + (yr0.taxDrawdownsByType?.traditional ?? 0);
    expect(yr0.taxDrawdownsByType?.traditional).toBeGreaterThan(0);
    expect(grossTradDraw).toBeCloseTo(yr0.magi, 0);
    expect(1000000 - grossTradDraw).toBeCloseTo(yr0.portfolioBreakdown.taxDeferred, 0);
  });

  it('Item #9: suppresses IRMAA tier/notice/milestone before Medicare lookback age 63', () => {
    const currentYear = new Date().getFullYear();
    const plan: EnginePlan = {
      id: 'irmaa-age-guard',
      name: 'IRMAA Age Guard Test',
      hasSpouse: false,
      primaryBirthYear: currentYear - 39,
      primaryBirthMonth: 1,
      filingStatus: 'single',
      retirementAge: 65,
      lifeExpectancyAge: 70,
      primarySalary: 400000,
      primarySalaryYear: currentYear,
      primarySalaryRaisePct: 0,
      withdrawalMethod: 'textbook',
      accounts: [
        {
          id: 'trad',
          name: 'Trad 401k',
          type: 'traditional_401k',
          owner: 'primary',
          balance: 500000,
          costBasis: 500000,
          expectedGrowthRate: 5,
          dividendYield: 0,
          reinvestDividends: true,
        },
      ],
      liabilities: [],
      events: [
        {
          id: 'ev_exp',
          name: 'Living',
          category: 'expense',
          type: 'living_expense',
          owner: 'primary',
          amount: 100000,
          frequency: 'yearly',
          growthRate: 0,
          adjustForInflation: false,
          startTriggerType: 'now',
          endTriggerType: 'end_of_plan',
        },
      ],
      flows: [],
      settings: { ...baseSettings, fixedInflationRate: 0 },
      rules: DEFAULT_2026_RULES,
    };

    const sim = runRetirementSimulation(plan);
    const age39 = sim.yearlyResults.find((y) => y.primaryAge === 39)!;
    const age63 = sim.yearlyResults.find((y) => y.primaryAge === 63)!;
    expect(age39.irmaaTier).toBe(0);
    expect(age39.irmaaNotice).toBeUndefined();
    expect(age39.milestonesReached.some((m) => m.includes('IRMAA'))).toBe(false);
    expect(age63.irmaaTier).toBeGreaterThan(0);
    expect(age63.irmaaNotice).toBeDefined();

    const diag = runPlanDiagnostics(plan, sim);
    const irmaaDiag = diag.diagnostics.find((d) => d.id === 'irmaa-cliff-breach');
    if (irmaaDiag) {
      expect(irmaaDiag.description).toContain('lookback age 63');
    }
  });
});
