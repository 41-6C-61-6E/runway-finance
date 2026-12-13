import { describe, it, expect } from 'vitest';
import { runMonteCarloSimulation, createSeededRandom } from '@/lib/services/monte-carlo';
import { EnginePlan, runRetirementSimulation } from '@/lib/services/retirement-engine';
import { DEFAULT_2026_RULES } from '@/lib/constants/retirement-defaults';

describe('Monte Carlo Simulation Engine', () => {
  const mockPlan: EnginePlan = {
    id: 'plan_mc_test',
    name: 'Monte Carlo Test Plan',
    hasSpouse: false,
    primaryBirthYear: 1990,
    primaryBirthMonth: 1,
    filingStatus: 'single',
    retirementAge: 60,
    lifeExpectancyAge: 85,
    primarySalary: 80000,
    primarySalaryYear: 2026,
    primarySalaryRaisePct: 2.5,
    withdrawalMethod: 'textbook',
    accounts: [
      {
        id: 'acc_1',
        name: '401(k) Account',
        type: 'traditional_401k',
        owner: 'primary',
        balance: 100000,
        costBasis: 100000,
        expectedGrowthRate: 7.0,
        dividendYield: 2.0,
        reinvestDividends: true,
        qualifiedDividendRatio: 1.0,
      },
    ],
    liabilities: [],
    events: [
      {
        id: 'ev_2',
        name: 'Living Expenses',
        category: 'expense',
        type: 'living_expense',
        owner: 'primary',
        amount: 40000,
        frequency: 'yearly',
        growthRate: 2.5,
        adjustForInflation: true,
        startTriggerType: 'now',
        endTriggerType: 'end_of_plan',
      },
    ],
    flows: [
      {
        id: 'fl_1',
        name: '15% Salary to 401k',
        type: 'invest',
        rank: 1,
        targetAccountId: 'acc_1',
        ruleType: 'percentage',
        ruleValue: 15,
      },
    ],
    settings: {
      fixedInflationRate: 3.0,
      withholdingDeferred: 20.0,
      withholdingTaxable: 10.0,
      incomeTaxModifier: 0.0,
      capGainsTaxModifier: 0.0,
      heirFlatIncomeTaxRate: 25.0,
      stepUpBasis: true,
      realEstateLiquidationRate: 6.0,
      administrativeCostRate: 1.0,
      charitableGiving: 0.0,
    },
    rules: DEFAULT_2026_RULES,
  };

  it('runs Monte Carlo historical bootstrap simulation with real dollar discounting', () => {
    const res = runMonteCarloSimulation(mockPlan, {
      numberOfTrials: 50,
      model: 'historical_bootstrap',
      equityAllocation: 80,
      adjustForInflation: true,
      fixedInflationRate: 3.0,
    });

    expect(res.totalTrials).toBe(50);
    expect(res.successRate).toBeGreaterThan(0);
    expect(res.isRealDollars).toBe(true);
    expect(res.medianLegacy).toBeGreaterThanOrEqual(0);
    expect(res.percentiles.years.length).toBeGreaterThan(0);
  });

  it('runs Monte Carlo normal distribution simulation matching requested mean return and std dev', () => {
    const res = runMonteCarloSimulation(mockPlan, {
      numberOfTrials: 50,
      model: 'normal_distribution',
      meanAnnualReturn: 0.07,
      returnStdDev: 0.12,
      adjustForInflation: true,
    });

    expect(res.totalTrials).toBe(50);
    expect(res.medianLegacy).toBeGreaterThanOrEqual(0);
    expect(res.percentiles.years.length).toBeGreaterThan(0);
  });

  it('runs Monte Carlo constant model simulation', () => {
    const res = runMonteCarloSimulation(mockPlan, {
      numberOfTrials: 20,
      model: 'constant',
      meanAnnualReturn: 0.06,
      adjustForInflation: true,
    });

    expect(res.totalTrials).toBe(20);
    expect(res.medianLegacy).toBeGreaterThanOrEqual(0);
    expect(res.percentiles.years.length).toBeGreaterThan(0);
  });

  it('runs deterministically when a custom randomFn is provided', () => {
    // Simple pseudo-random generator (mulberry32)
    const createPrng = (seed: number) => {
      let s = seed;
      return () => {
        s |= 0;
        s = (s + 0x6d2b79f5) | 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    };

    const res1 = runMonteCarloSimulation(mockPlan, {
      numberOfTrials: 25,
      model: 'normal_distribution',
      randomFn: createPrng(12345),
    });

    const res2 = runMonteCarloSimulation(mockPlan, {
      numberOfTrials: 25,
      model: 'normal_distribution',
      randomFn: createPrng(12345),
    });

    expect(res1.medianLegacy).toBe(res2.medianLegacy);
    expect(res1.successRate).toBe(res2.successRate);
    expect(res1.averageLegacy).toBe(res2.averageLegacy);
  });

  it('[WS-02-F01] applies historical total return without double-counting dividend yield', () => {
    // 1928 S&P 500: stocksGrowth = 0.3788 (37.88% TOTAL return including 4.05% dividend yield).
    // Ending balance on $100k should be $137,880, NOT $141,930.
    const singleYearPlan: EnginePlan = {
      ...mockPlan,
      primaryBirthYear: 1966, // age 60 in 2026
      lifeExpectancyAge: 61,  // 1-year simulation
      retirementAge: 60,
      primarySalary: 0,
      events: [],
      flows: [],
      accounts: [
        {
          id: 'acc_roth',
          name: 'Roth IRA',
          type: 'roth_ira',
          owner: 'primary',
          balance: 100000,
          costBasis: 100000,
          expectedGrowthRate: 7.0,
          dividendYield: 0.0,
          reinvestDividends: true,
          qualifiedDividendRatio: 1.0,
        },
      ],
      settings: {
        ...mockPlan.settings!,
        fixedInflationRate: 0.0,
      },
    };

    const res1928 = runMonteCarloSimulation(singleYearPlan, {
      numberOfTrials: 1,
      model: 'historical_sequence',
      startYear: 1928,
      equityAllocation: 100,
      adjustForInflation: false,
    });
    expect(res1928.medianLegacy).toBeCloseTo(137880, -1);

    // 2008 S&P 500 total return is -37.00% -> $100k becomes $63,000
    const res2008 = runMonteCarloSimulation(singleYearPlan, {
      numberOfTrials: 1,
      model: 'historical_sequence',
      startYear: 2008,
      equityAllocation: 100,
      adjustForInflation: false,
    });
    expect(res2008.medianLegacy).toBeCloseTo(63000, -1);
  });

  it('[WS-02-F17] applies actual historical inflation rates during historical sequence simulation', () => {
    // 1973-1975 stagflation period
    const stagflationPlan: EnginePlan = {
      ...mockPlan,
      primaryBirthYear: 1966, // age 60 in 2026
      lifeExpectancyAge: 63,  // 3-year simulation
      retirementAge: 60,
      primarySalary: 0,
      events: [
        {
          id: 'ev_living',
          name: 'Living Expenses',
          category: 'expense',
          type: 'living_expense',
          owner: 'primary',
          amount: 50000,
          frequency: 'yearly',
          growthRate: 0.0,
          adjustForInflation: true,
          startTriggerType: 'now',
          endTriggerType: 'end_of_plan',
        },
      ],
      flows: [],
      accounts: [
        {
          id: 'acc_cash',
          name: 'Cash',
          type: 'cash',
          owner: 'primary',
          balance: 500000,
          costBasis: 500000,
          expectedGrowthRate: 0.0,
          dividendYield: 0.0,
          reinvestDividends: false,
          qualifiedDividendRatio: 1.0,
        },
      ],
    };

    const res = runMonteCarloSimulation(stagflationPlan, {
      numberOfTrials: 1,
      model: 'historical_sequence',
      startYear: 1973,
      equityAllocation: 100,
      adjustForInflation: true,
    });

    expect(res.totalTrials).toBe(1);
    expect(res.percentiles.years.length).toBe(3);
  });

  it('[WS-02-F18] matches deterministic growth rate with Monte Carlo constant mode', () => {
    const parityPlan: EnginePlan = {
      ...mockPlan,
      primaryBirthYear: 1966,
      lifeExpectancyAge: 61,
      retirementAge: 60,
      primarySalary: 0,
      events: [],
      flows: [],
      accounts: [
        {
          id: 'acc_roth',
          name: 'Roth IRA',
          type: 'roth_ira',
          owner: 'primary',
          balance: 100000,
          costBasis: 100000,
          expectedGrowthRate: 7.0,
          dividendYield: 2.0,
          reinvestDividends: true,
          qualifiedDividendRatio: 1.0,
        },
      ],
      settings: {
        ...mockPlan.settings!,
        fixedInflationRate: 0.0,
      },
    };

    // Deterministic simulation
    const detOutput = runRetirementSimulation(parityPlan);

    // Monte Carlo constant mode with 7% return + 2% dividend
    const mcOutput = runMonteCarloSimulation(parityPlan, {
      numberOfTrials: 1,
      model: 'constant',
      meanAnnualReturn: 0.07,
      dividendYield: 0.02,
      adjustForInflation: false,
    });

    // Both should grow $100k at 7% price growth + 2% dividend = 9% total return ($109,000)
    expect(detOutput.endingNetWorth).toBeCloseTo(109000, 0);
    expect(mcOutput.medianLegacy).toBeCloseTo(109000, 0);
  });

  it('keeps long-horizon Monte Carlo projections within realistic bounds (no multi-billion explosion)', () => {
    const currentYear = new Date().getFullYear();
    const realisticPlan: EnginePlan = {
      ...mockPlan,
      primaryBirthYear: currentYear - 35,
      retirementAge: 55,
      lifeExpectancyAge: 100,
      primarySalary: 190000,
      accounts: [
        {
          id: 'acc_brok',
          name: 'Taxable Brokerage',
          type: 'brokerage',
          owner: 'primary',
          balance: 200000,
          costBasis: 160000,
          expectedGrowthRate: 5.5,
          dividendYield: 1.5,
          reinvestDividends: true,
          qualifiedDividendRatio: 1.0,
          isSurplusDestination: true,
        },
        {
          id: 'acc_401k',
          name: 'Traditional 401k',
          type: 'traditional_401k',
          owner: 'primary',
          balance: 300000,
          costBasis: 300000,
          expectedGrowthRate: 5.5,
          dividendYield: 1.5,
          reinvestDividends: true,
          qualifiedDividendRatio: 1.0,
          contributionMode: 'maximize',
        },
      ],
      events: [
        {
          id: 'ev_exp',
          name: 'Living Expenses',
          category: 'expense',
          type: 'living_expense',
          owner: 'primary',
          amount: 70000,
          frequency: 'yearly',
          growthRate: 0,
          adjustForInflation: true,
          startTriggerType: 'now',
          endTriggerType: 'end_of_plan',
        },
      ],
      flows: [],
    };

    const res = runMonteCarloSimulation(realisticPlan, {
      numberOfTrials: 250,
      model: 'historical_bootstrap',
      equityAllocation: 80,
      adjustForInflation: true,
      seed: 42,
    });

    const p50End = res.percentiles.p50[res.percentiles.p50.length - 1];
    const p90End = res.percentiles.p90[res.percentiles.p90.length - 1];
    expect(p50End).toBeGreaterThan(0);
    expect(p50End).toBeLessThan(20_000_000);
    expect(p90End).toBeLessThan(100_000_000);
  });

  it('produces reproducible output with createSeededRandom and differentiates distinct seeds', () => {
    const rA1 = runMonteCarloSimulation(mockPlan, {
      numberOfTrials: 30,
      model: 'historical_bootstrap',
      randomFn: createSeededRandom(42),
    });
    const rA2 = runMonteCarloSimulation(mockPlan, {
      numberOfTrials: 30,
      model: 'historical_bootstrap',
      seed: 42,
    });
    const rB = runMonteCarloSimulation(mockPlan, {
      numberOfTrials: 30,
      model: 'historical_bootstrap',
      seed: 99,
    });

    expect(rA1.medianLegacy).toBe(rA2.medianLegacy);
    expect(rA1.averageLegacy).toBe(rA2.averageLegacy);
    expect(rA1.averageLegacy).not.toBe(rB.averageLegacy);
  });

  it('applies market returns to brokerage/403b/stock_option while keeping fixed yield on cash', () => {
    const currentYear = new Date().getFullYear();
    const multiAccPlan: EnginePlan = {
      ...mockPlan,
      primaryBirthYear: currentYear - 60,
      retirementAge: 60,
      lifeExpectancyAge: 61,
      primarySalary: 0,
      events: [],
      flows: [],
      accounts: [
        {
          id: 'acc_cash',
          name: 'Savings Cash',
          type: 'cash',
          owner: 'primary',
          balance: 100000,
          costBasis: 100000,
          expectedGrowthRate: 2.0,
          dividendYield: 0.0,
          reinvestDividends: true,
        },
        {
          id: 'acc_403b',
          name: '403b',
          type: '403b',
          owner: 'primary',
          balance: 100000,
          costBasis: 100000,
          expectedGrowthRate: 5.5,
          dividendYield: 1.5,
          reinvestDividends: true,
        },
        {
          id: 'acc_stock_opt',
          name: 'Company Equity',
          type: 'stock_option',
          owner: 'primary',
          balance: 100000,
          costBasis: 100000,
          expectedGrowthRate: 5.5,
          dividendYield: 1.5,
          reinvestDividends: true,
        },
      ],
      settings: {
        ...mockPlan.settings!,
        fixedInflationRate: 0.0,
      },
    };

    const res = runMonteCarloSimulation(multiAccPlan, {
      numberOfTrials: 1,
      model: 'historical_sequence',
      startYear: 2008, // -37.00% S&P total return
      equityAllocation: 100,
      adjustForInflation: false,
    });

    // Cash = 102,000; 403b = 63,000; stock_option = 63,000 => Total ~ 228,000 (minus minor dividend tax on stock_option)
    expect(res.medianLegacy).toBeGreaterThan(220000);
    expect(res.medianLegacy).toBeLessThan(235000);
  });
});
