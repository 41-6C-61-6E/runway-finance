import { describe, it, expect } from 'vitest';
import { runRetirementSimulation, EnginePlan } from '@/lib/services/retirement-engine';
import { DEFAULT_2026_RULES } from '@/lib/constants/retirement-defaults';
import { buildEnginePlan } from '@/lib/utils/build-engine-plan';

describe('Retirement Engine IRMAA & Statutory Threshold Tests', () => {
  it('correctly uses surcharge tiers with standard rate at $0 surcharge', () => {
    const thresholds = DEFAULT_2026_RULES.irmaaThresholds;
    expect(thresholds).toHaveLength(6); // Tier 0 (base) + 5 surcharge tiers
    expect(thresholds[0].partBMonthly).toBe(0);
    expect(thresholds[0].partDMonthly).toBe(0);
    expect(thresholds[1].magiSingle).toBe(109000);
    expect(thresholds[1].magiJoint).toBe(218000);
    expect(thresholds[1].partBMonthly).toBe(81.20);
    expect(thresholds[4].magiSingle).toBe(205000);
    expect(thresholds[4].magiJoint).toBe(410000);
    expect(thresholds[5].magiSingle).toBe(500000);
    expect(thresholds[5].magiJoint).toBe(750000);
    expect(thresholds[5].partBMonthly).toBe(487.00);
  });

  it('queues IRMAA surcharges with 2-year lookback and does not overcharge base Medicare premiums', () => {
    const currentYear = new Date().getFullYear();
    const plan: EnginePlan = {
      id: 'irmaa_test',
      name: 'IRMAA Test Plan',
      hasSpouse: false,
      primaryBirthYear: currentYear - 63, // Age 63 in year 0
      filingStatus: 'single',
      retirementAge: 65,
      lifeExpectancyAge: 70,
      primarySalary: 150000,
      accounts: [
        {
          id: 'acc1',
          name: 'Taxable Account',
          type: 'taxable',
          owner: 'primary',
          balance: 1000000,
          expectedGrowthRate: 5.0,
          dividendYield: 0,
          reinvestDividends: true,
        },
      ],
      liabilities: [],
      events: [],
      flows: [],
      settings: {
        fixedInflationRate: 0,
        withholdingDeferred: 20,
        withholdingTaxable: 10,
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
      },
      rules: DEFAULT_2026_RULES,
    };

    const res = runRetirementSimulation(plan);
    // At age 63 (year 0), primary salary was 150k (which breached Tier 2: $137k-$171k limit).
    // Age 65 (year 2) should have Tier 2 surcharge queued: (202.90 + 37.50) * 12 = $2,884.80.
    const year65 = res.yearlyResults.find((y) => y.primaryAge === 65);
    expect(year65).toBeDefined();
    if (year65) {
      expect(year65.irmaaSurchargeAnnual).toBeCloseTo((202.90 + 37.50) * 12, 0);
    }
  });

  it('preserves user-set 0.0% growth rate and does not reset to 6.0%', () => {
    const dbPlan = {
      id: 'p1',
      name: 'Cash Plan',
      primaryBirthYear: 1980,
      retirementAge: 65,
      accounts: [
        {
          id: 'cash_1',
          name: 'Cash Account',
          type: 'cash',
          balance: 50000,
          expectedGrowthRate: '0.0',
          dividendYield: '0.0',
          isIncluded: true,
        },
      ],
    };

    const enginePlan = buildEnginePlan(dbPlan);
    expect(enginePlan.accounts[0].expectedGrowthRate).toBe(0);
    expect(enginePlan.accounts[0].dividendYield).toBe(0);
  });

  it('evaluates IRMAA across multiple thresholds for both single and married filing statuses with inflation', () => {
    const currentYear = new Date().getFullYear();
    for (const filingStatus of ['single', 'married'] as const) {
      for (const salary of [95000, 103000, 103001, 150000, 206000, 500000]) {
        const plan: EnginePlan = {
          id: `irmaa_bound_${filingStatus}_${salary}`,
          name: 'IRMAA Boundary Plan',
          hasSpouse: filingStatus === 'married',
          primaryBirthYear: currentYear - 63,
          filingStatus,
          retirementAge: 65,
          lifeExpectancyAge: 70,
          primarySalary: salary,
          accounts: [
            {
              id: 'acc1',
              name: 'Taxable Account',
              type: 'taxable',
              owner: 'primary',
              balance: 500000,
              expectedGrowthRate: 5.0,
              dividendYield: 1.0,
              reinvestDividends: true,
            },
          ],
          liabilities: [],
          events: [],
          flows: [],
          settings: {
            fixedInflationRate: 2.5,
            withholdingDeferred: 20,
            withholdingTaxable: 10,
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
          },
          rules: DEFAULT_2026_RULES,
        };

        const res = runRetirementSimulation(plan);
        expect(res.yearlyResults.length).toBeGreaterThan(0);
        for (const y of res.yearlyResults) {
          expect(Number.isFinite(y.irmaaSurchargeAnnual)).toBe(true);
          expect(y.irmaaSurchargeAnnual).toBeGreaterThanOrEqual(0);
        }
      }
    }
  });
});
