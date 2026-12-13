import { describe, it, expect } from 'vitest';
import { runRetirementSimulation } from '@/lib/services/retirement-engine';
import { buildEnginePlan } from '@/lib/utils/build-engine-plan';
import { createEnginePlan } from '../support/factories';

describe('FIRE projection gross income growth', () => {
  it('grows grossIncome and salaryIncome year-over-year when primarySalaryRaisePct > 0', () => {
    const currentYear = new Date().getFullYear();
    const plan = createEnginePlan({
      primaryBirthYear: currentYear - 35,
      retirementAge: 60,
      primarySalary: 100000,
      primarySalaryYear: currentYear,
      primarySalaryRaisePct: 4.0,
      settings: {
        fixedInflationRate: 2.5,
      },
    });

    const sim = runRetirementSimulation(plan);
    const yr0 = sim.yearlyResults[0];
    const yr5 = sim.yearlyResults[5];
    const yr10 = sim.yearlyResults[10];

    expect(yr0.salaryIncome).toBeCloseTo(100000, 0);
    expect(yr5.salaryIncome).toBeCloseTo(100000 * Math.pow(1.04, 5), 0);
    expect(yr10.salaryIncome).toBeCloseTo(100000 * Math.pow(1.04, 10), 0);
    expect(yr10.grossIncome).toBeGreaterThan(yr0.grossIncome);

    // Even when discounted into real (today's) dollars at 2.5% inflation, a 4% raise grows in real terms
    const realYr0 = yr0.grossIncome;
    const realYr10 = yr10.grossIncome / Math.pow(1.025, 10);
    expect(realYr10).toBeGreaterThan(realYr0);
  });

  it('preserves salary raise percentages and fixedInflationRate in buildEnginePlan', () => {
    const enginePlan = buildEnginePlan({
      id: 'plan-1',
      name: 'Growth Plan',
      primarySalary: '150000',
      primarySalaryRaisePct: '4.5',
      spouseSalary: '90000',
      spouseSalaryRaisePct: '3.5',
      settings: {
        fixedInflationRate: '2.75',
      },
      accounts: [],
      events: [],
      flows: [],
      liabilities: [],
    });

    expect(enginePlan.primarySalary).toBe(150000);
    expect(enginePlan.primarySalaryRaisePct).toBe(4.5);
    expect(enginePlan.spouseSalary).toBe(90000);
    expect(enginePlan.spouseSalaryRaisePct).toBe(3.5);
    expect(enginePlan.settings?.fixedInflationRate).toBe(2.75);
  });
});
