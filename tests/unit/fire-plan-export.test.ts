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
    expect(payload.auditReport.peakWithdrawalRate).toBeTypeOf('number');
    expect(payload.auditReport.statusLabel).toBeTruthy();
    expect(payload.auditReport.statusDescription).toContain(`${payload.auditReport.score}/100`);
    expect(md).toContain(`**${auditReport.score}/100 (Grade ${auditReport.grade})**`);
    expect(payload.simulation.yearlyResults.length).toBe(enginePlan.lifeExpectancyAge - (new Date().getFullYear() - 1990));
  });

  it('keeps grade and score identical across diagnostics, markdown, and payload under what-if overrides', () => {
    const baseWithEvents = {
      ...samplePlan,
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
          adjustForInflation: true,
          startTriggerType: 'now',
          endTriggerType: 'end_of_plan',
        },
      ],
    };

    const overrideEngine = buildEnginePlan(baseWithEvents, { expectedGrowthRate: 4.5 });
    const overrideSim = runRetirementSimulation(overrideEngine);
    const overrideAudit = runPlanDiagnostics(overrideEngine, overrideSim, baseWithEvents);
    const overrideMd = buildFirePlanAuditMarkdown({
      plan: baseWithEvents,
      enginePlan: overrideEngine,
      simResults: overrideSim,
      mcResults: null,
      auditReport: overrideAudit,
    });
    const overridePayload = buildFirePlanExportPayload({
      plan: baseWithEvents,
      enginePlan: overrideEngine,
      simResults: overrideSim,
      mcResults: null,
      auditReport: overrideAudit,
    });

    expect(overridePayload.auditReport.grade).toBe(overrideAudit.grade);
    expect(overridePayload.auditReport.score).toBe(overrideAudit.score);
    expect(overrideMd).toContain(`**${overrideAudit.score}/100 (Grade ${overrideAudit.grade})**`);
  });

  it('fixes export SOY balance, mixed Roth split, tax gross-up drawdowns, MC metadata, and hygiene', () => {
    const richExportPlan = {
      id: 'plan_export_audit',
      name: 'Audit Export Plan',
      hasSpouse: false,
      primaryBirthYear: new Date().getFullYear() - 62,
      retirementAge: 62,
      lifeExpectancyAge: 70,
      fiTargetMultiplier: 25,
      primarySsMonthlyAmount: 3000,
      primarySsStartAge: 67,
      accounts: [
        {
          id: 'mixed_401k',
          name: 'Mixed 401k',
          type: 'traditional_401k',
          owner: 'primary',
          balance: 1000000,
          costBasis: 1000000,
          expectedGrowthRate: 7.0,
          dividendYield: 2.0,
          reinvestDividends: true,
          rothPercentage: 40,
          contributionMode: 'percentage',
          contributionValue: '0',
          isIncluded: true,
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
        {
          id: 'ev_ss_shadow',
          name: 'Estimated Social Security',
          category: 'income',
          type: 'social_security',
          owner: 'primary',
          amount: 25000,
          frequency: 'yearly',
          growthRate: 0,
          adjustForInflation: true,
          startTriggerType: 'age',
          startTriggerValue: '67',
          endTriggerType: 'end_of_plan',
        },
      ],
      flows: [],
      settings: {
        fixedInflationRate: 3.0,
        withdrawalMethod: 'textbook',
        enableRothConversions: false,
      },
    };

    const ep = buildEnginePlan(richExportPlan);
    const snapshotBefore = JSON.stringify(ep);
    const mcRes = runMonteCarloSimulation(ep, { seed: 42, numberOfTrials: 1000 });
    expect(JSON.stringify(ep)).toBe(snapshotBefore); // Immutability
    expect(mcRes.totalTrials).toBe(1000);
    expect(mcRes.model).toBe('historical_bootstrap');
    expect(mcRes.equityAllocation).toBe(80);
    expect(mcRes.assumedMeanNominalReturn).toBeGreaterThan(5);

    const sim = runRetirementSimulation(ep);
    const audit = runPlanDiagnostics(ep, sim, richExportPlan);
    const md = buildFirePlanAuditMarkdown({
      plan: richExportPlan,
      enginePlan: ep,
      simResults: sim,
      mcResults: mcRes,
      auditReport: audit,
    });

    // Item #6: Section 2 matches SOY ($1,000,000), not EOY Year 1
    expect(md).toContain('**Current Total Portfolio (Included Accounts)**: $1,000,000');
    // Item #7: Section 3 splits 60% Trad ($600,000) / 40% Roth ($400,000)
    expect(md).toContain('Pre-Tax Traditional (401k/IRA/403b): $600,000 (60.0%)');
    expect(md).toContain('Tax-Free Roth (IRA/401k): $400,000 (40.0%)');
    // Item #10a: Zero-percentage account never prints bare "| percentage |"
    expect(md).not.toContain('| percentage |');
    expect(md).toContain('0% ($0/yr)');
    // Item #10b: Shadowed SS event annotated clearly
    expect(md).toContain('*(Suppressed — Profile PIA active)*');
    // Item #5: MC reconciliation metadata present
    expect(md).toContain('1000 seeded trials');
    expect(md).toContain('Return Assumption Reconciliation');
    // Item #8: Section 9 note reflects tax gross-up inclusion
    expect(md).toContain('iterative tax gross-up withdrawals');
  });
});
