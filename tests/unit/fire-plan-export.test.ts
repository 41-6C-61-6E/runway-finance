import { describe, it, expect } from 'vitest';
import { buildEnginePlan } from '@/lib/utils/build-engine-plan';
import { runRetirementSimulation, runPlanDiagnostics } from '@/lib/services/retirement-engine';
import { runMonteCarloSimulation } from '@/lib/services/monte-carlo';
import { buildFirePlanAuditMarkdown, buildFirePlanExportPayload } from '@/lib/utils/fire-plan-export';

describe('FIRE Plan Export and Simulation', () => {
  const samplePlan = {
    id: 'plan_test_export',
    name: 'Early FI Scenario 2035',
    primaryBirthYear: 1990,
    retirementAge: 45,
    lifeExpectancyAge: 95,
    annualRetirementExpenses: 75000,
    safeWithdrawalRate: 3.5,
    expectedGrowthRate: 7.0,
    fixedInflationRate: 2.5,
    withdrawalMethod: 'textbook',
    enableRothConversions: true,
    rothConversionTargetCeiling: '12% bracket',
    accounts: [
      {
        id: 'acc_1',
        name: 'Vanguard Brokerage',
        type: 'investment',
        taxCategory: 'taxable',
        balance: 350000,
        annualContribution: 30000,
        expectedGrowthRate: 7.0,
      },
      {
        id: 'acc_2',
        name: 'Fidelity 401(k)',
        type: 'traditional_401k',
        taxCategory: 'taxDeferred',
        balance: 250000,
        annualContribution: 23000,
        expectedGrowthRate: 7.0,
      },
      {
        id: 'acc_3',
        name: 'Roth IRA',
        type: 'roth_ira',
        taxCategory: 'taxFree',
        balance: 100000,
        annualContribution: 7000,
        expectedGrowthRate: 7.0,
      },
    ],
  };

  it('builds a valid EnginePlan from sample plan configuration', () => {
    const enginePlan = buildEnginePlan(samplePlan);
    expect(enginePlan.name).toBe('Early FI Scenario 2035');
    expect(enginePlan.primaryBirthYear).toBe(1990);
    expect(enginePlan.retirementAge).toBe(45);
    expect(enginePlan.accounts.length).toBe(3);
  });

  it('runs deterministic simulation successfully producing yearly results and metrics', () => {
    const enginePlan = buildEnginePlan(samplePlan);
    const results = runRetirementSimulation(enginePlan);

    expect(results.yearlyResults.length).toBeGreaterThan(0);
    expect(results.endingNetWorth).toBeDefined();

    const startYear = results.yearlyResults[0];
    expect(startYear.netWorth).toBeGreaterThanOrEqual(700000);

    const retirementYear = results.yearlyResults.find((y) => y.primaryAge === 45);
    expect(retirementYear).toBeDefined();
    expect(retirementYear!.netWorth).toBeGreaterThan(startYear.netWorth);
  });

  it('runs Monte Carlo simulation and outputs valid statistical percentiles', () => {
    const enginePlan = buildEnginePlan(samplePlan);
    const mcResults = runMonteCarloSimulation(enginePlan, { numberOfTrials: 50 });

    expect(mcResults.successRate).toBeGreaterThanOrEqual(0);
    expect(mcResults.successRate).toBeLessThanOrEqual(100);
    expect(mcResults.percentiles.years.length).toBeGreaterThan(0);
    expect(mcResults.percentiles.p50.length).toBe(mcResults.percentiles.years.length);
  });

  it('produces complete institutional AI export Markdown and JSON without missing fields', () => {
    const richPlan = {
      ...samplePlan,
      primarySalary: 140000,
      primarySalaryRaisePct: 3.0,
      primarySsStartAge: 67,
      primarySsMonthlyAmount: 2600,
      fiTargetMultiplier: 25,
      events: [
        {
          id: 'ev_1',
          name: 'Base Expenses',
          category: 'expense',
          type: 'living_expense',
          owner: 'primary',
          amount: 5000,
          frequency: 'monthly',
          growthRate: 0,
          adjustForInflation: true,
          startTriggerType: 'now',
          endTriggerType: 'end_of_plan',
        },
      ],
      settings: {
        fixedInflationRate: 2.5,
        withdrawalMethod: 'textbook',
        enableRothConversions: false,
        stateCode: 'CA',
        incomeTaxModifier: 5.0,
      },
    };

    const enginePlan = buildEnginePlan(richPlan);
    const simResults = runRetirementSimulation(enginePlan);
    const mcResults = runMonteCarloSimulation(enginePlan, { numberOfTrials: 30, seed: 42 });
    const auditReport = runPlanDiagnostics(enginePlan, simResults, richPlan);

    const md = buildFirePlanAuditMarkdown({
      plan: richPlan,
      enginePlan,
      simResults,
      mcResults,
      auditReport,
      includeFullYearlyTable: true,
    });

    expect(md).toContain('## 1. Household Profile, Timeline & Tax Jurisdiction');
    expect(md).toContain('## 3. Complete Account Inventory & Tax Bucket Breakdown');
    expect(md).toContain('## 6. Automated Fiduciary Plan Audit & Diagnostics');
    expect(md).toContain('## 7. Withdrawal Strategy Comparison Matrix');
    expect(md).toContain('## 8. Monte Carlo Probabilistic Stress Test');
    expect(md).toContain('Deterministic Simulation Ledger (All');
    expect(md).toContain('Vanguard Brokerage');
    expect(md).toContain('Fidelity 401(k)');
    expect(md).toContain('$60,000/yr'); // $5,000/mo annualized cleanly
    expect(md).not.toContain('undefined');

    const payload = buildFirePlanExportPayload({
      plan: richPlan,
      enginePlan,
      simResults,
      mcResults,
      auditReport,
    });
    expect(payload.strategyComparison.length).toBe(5);
    expect(payload.auditReport.grade).toBeDefined();
    expect(payload.simulation.yearlyResults.length).toBe(enginePlan.lifeExpectancyAge - (new Date().getFullYear() - 1990));
  });
});
