import { formatCurrency } from '@/lib/utils/format';
import { getRmdStartAge } from '@/lib/constants/retirement-defaults';
import {
  EnginePlan,
  SimulationOutput,
  PlanAuditReport,
  getAccountCategory,
  splitAccountBalanceByBucket,
} from '@/lib/services/retirement-engine';
import type { MonteCarloOutput } from '@/lib/services/monte-carlo';

export interface AccountContributionBreakdown {
  employeeAnnual: number;
  employerMatchAnnual: number;
  totalAnnual: number;
}

/** Computes accurate annual employee contribution + employer match for a plan account. */
export function computeAccountAnnualContribution(
  acc: Record<string, any>,
  plan?: Record<string, any> | null
): AccountContributionBreakdown {
  if (!acc || acc.isIncluded === false) {
    return { employeeAnnual: 0, employerMatchAnnual: 0, totalAnnual: 0 };
  }

  const primarySalary = parseFloat(plan?.primarySalary) || 0;
  const spouseSalary = parseFloat(plan?.spouseSalary) || 0;
  const combinedSalary = primarySalary + spouseSalary;
  const owner = (acc.owner || 'primary').toLowerCase();
  const source = (acc.contributionSalarySource || (owner === 'spouse' ? 'spouse' : owner === 'joint' || owner === 'combined' ? 'combined' : 'primary')).toLowerCase();

  const salaryBase =
    source === 'spouse'
      ? spouseSalary > 0 ? spouseSalary : primarySalary
      : source === 'combined'
      ? combinedSalary
      : primarySalary > 0 ? primarySalary : combinedSalary;

  const mode = (acc.contributionMode || 'none').toLowerCase();
  const rawVal = parseFloat(acc.contributionValue) || 0;
  const typeLower = (acc.type || '').toLowerCase();
  const isMfj = Boolean(plan?.hasSpouse) || plan?.filingStatus === 'married_joint';

  let employeeAnnual = 0;
  if (mode === 'percentage' && rawVal > 0) {
    const pct = rawVal <= 1 ? rawVal * 100 : rawVal;
    employeeAnnual = salaryBase * (pct / 100);
  } else if (mode === 'fixed_amount' && rawVal > 0) {
    employeeAnnual = rawVal;
  } else if (mode === 'maximize') {
    if (typeLower.includes('401k') || typeLower.includes('403b')) employeeAnnual = 23500;
    else if (typeLower === 'hsa') employeeAnnual = isMfj ? 8550 : 4300;
    else if (typeLower.includes('ira')) employeeAnnual = 7000;
  } else if (Number(acc.annualContribution) > 0) {
    employeeAnnual = Number(acc.annualContribution);
  }

  let employerMatchAnnual = 0;
  const matchRate = parseFloat(acc.companyMatchRate) || 0;
  const matchLimit = parseFloat(acc.companyMatchLimit) || 0;
  if (matchRate > 0 && matchLimit > 0 && salaryBase > 0 && employeeAnnual > 0) {
    const limitPct = matchLimit <= 1 ? matchLimit * 100 : matchLimit;
    const matchable = Math.min(employeeAnnual, salaryBase * (limitPct / 100));
    employerMatchAnnual = matchable * matchRate;
  }

  return {
    employeeAnnual,
    employerMatchAnnual,
    totalAnnual: employeeAnnual + employerMatchAnnual,
  };
}

export function formatCategoryLabel(type: string | undefined, taxCategoryFallback?: string): string {
  if (type) {
    const cat = getAccountCategory(type);
    if (cat === 'taxDeferred') return 'Pre-Tax Traditional';
    if (cat === 'taxFree') return 'Tax-Free Roth';
    if (cat === 'taxable') return 'Taxable Brokerage';
    if (cat === 'hsa') return 'HSA (Triple Tax-Free)';
    if (cat === 'cash') return 'Cash & Savings';
  }
  return taxCategoryFallback || 'Taxable';
}

function formatTrigger(type: string | undefined, val: string | number | undefined, fallback: string): string {
  if (!type) return fallback;
  if (type === 'now') return 'Now';
  if (type === 'retirement') return 'At Retirement';
  if (type === 'end_of_plan') return 'End of Plan';
  if (type === 'age') return `Age ${val ?? '?'}`;
  if (type === 'year') return `Year ${val ?? '?'}`;
  if (type === 'after_n_years') return `After ${val ?? '?'} yrs`;
  return `${type}${val ? ` (${val})` : ''}`;
}

function formatFilingStatus(status: string | undefined, hasSpouse: boolean): string {
  if (status) {
    const s = status.toLowerCase();
    if (s === 'single') return 'Single Filer';
    if (s.includes('joint')) return 'Married Filing Jointly';
    if (s.includes('separate')) return 'Married Filing Separately';
    if (s.includes('head')) return 'Head of Household';
    return status;
  }
  return hasSpouse ? 'Married Filing Jointly' : 'Single Filer';
}

function formatWithdrawalMethod(method: string | undefined, enableRoth?: boolean): string {
  if (method === 'textbook' && enableRoth) return 'Roth Conversion Ladder (Taxable First + 12% Conversions)';
  if (!method || method === 'textbook') return 'Taxable First (Textbook)';
  if (method === 'proportional') return 'Proportional (Pro-Rata)';
  if (method === 'tax_deferred_first') return 'Tax-Deferred First (Waterfall)';
  if (method === 'tax_optimized') return 'Tax Bracket Filling (Tax-Optimized)';
  if (method === 'custom_order') return 'Custom Account Priority Order';
  return method;
}

export interface BuildFireMarkdownParams {
  plan: Record<string, any>;
  enginePlan: EnginePlan;
  simResults: SimulationOutput;
  mcResults: MonteCarloOutput | null;
  auditReport: PlanAuditReport;
  includeFullYearlyTable?: boolean;
}

export function buildFirePlanAuditMarkdown({
  plan,
  enginePlan,
  simResults,
  mcResults,
  auditReport,
  includeFullYearlyTable = true,
}: BuildFireMarkdownParams): string {
  const currentYear = new Date().getFullYear();
  const primaryBirthYear = Number(enginePlan.primaryBirthYear) || 1985;
  const currentAge = currentYear - primaryBirthYear;
  const retirementAge = Number(enginePlan.retirementAge) || 60;
  const lifeExpectancyAge = Number(enginePlan.lifeExpectancyAge) || 100;
  const yearsToRetire = Math.max(0, retirementAge - currentAge);
  const retirementYear = currentYear + yearsToRetire;
  const rmdStartAge = getRmdStartAge(primaryBirthYear);

  const infPct = Number(enginePlan.settings?.fixedInflationRate ?? 3.0);
  const infRate = (Number.isFinite(infPct) ? infPct : 3.0) / 100;
  const disc = (idx: number) => Math.pow(1 + infRate, idx);

  const allAccounts = Array.isArray(plan?.accounts) && plan.accounts.length > 0 ? plan.accounts : enginePlan.accounts;
  const includedAccounts = enginePlan.accounts;

  // Expenses & FIRE Target
  const expenseEvents = enginePlan.events.filter((e) => e.category === 'expense');
  const incomeEvents = enginePlan.events.filter((e) => e.category === 'income');
  const retirementExpensesReal =
    expenseEvents.length > 0
      ? expenseEvents.reduce((s, e) => s + e.amount * (e.frequency === 'monthly' ? 12 : 1), 0)
      : Number(plan?.annualRetirementExpenses) || 0;

  const fiMult = Number(plan?.fiTargetMultiplier ?? enginePlan.fiTargetMultiplier) || 25;
  const swrPct = fiMult > 0 ? 100 / fiMult : 4.0;
  const targetFireNumber = retirementExpensesReal * fiMult;

  const yearly = simResults.yearlyResults || [];
  // Use SOY balances (accounts - liabilities) to match Section 3 instead of EOY Year 1 netWorth
  const startNW =
    enginePlan.accounts.reduce((s, a) => s + (Number(a.balance) || 0), 0) -
    enginePlan.liabilities.reduce((s, l) => s + (Number(l.balance) || 0), 0);
  const retireIdx = yearly.findIndex((y) => y.primaryAge >= retirementAge);
  const retireYr = retireIdx >= 0 ? yearly[retireIdx] : undefined;
  const retireNwNominal = retireYr?.netWorth ?? 0;
  const retireNwReal = retireIdx >= 0 ? retireNwNominal / disc(retireIdx) : 0;

  const lastIdx = Math.max(0, yearly.length - 1);
  const endNwNominal = yearly[lastIdx]?.netWorth ?? simResults.endingNetWorth ?? 0;
  const endNwReal = endNwNominal / disc(lastIdx);

  const crossoverIdx = yearly.findIndex((y, idx) => y.netWorth / disc(idx) >= targetFireNumber && targetFireNumber > 0);
  const crossoverAge = crossoverIdx >= 0 ? yearly[crossoverIdx].primaryAge : null;

  const nonCashAccs = includedAccounts.filter((a) => getAccountCategory(a.type) !== 'cash');
  const totalNonCashBal = nonCashAccs.reduce((s, a) => s + a.balance, 0);
  const weightedReturn =
    totalNonCashBal > 0
      ? nonCashAccs.reduce((s, a) => s + a.balance * (a.expectedGrowthRate + (a.dividendYield || 0)), 0) / totalNonCashBal
      : 7.0;

  // Salary overrides summary
  const formatSalaryOverrides = (overrides?: Record<number, number>) => {
    if (!overrides || Object.keys(overrides).length === 0) return 'None';
    return Object.entries(overrides)
      .sort(([a], [b]) => Number(a) - Number(b))
      .map(([yr, amt]) => `${yr}: ${formatCurrency(Number(amt))}`)
      .join(', ');
  };

  // Bucket totals (respect mixed 401(k)/IRA rothPercentage splits identically to simulation-runner)
  const bucketTotals = { cash: 0, taxable: 0, taxDeferred: 0, taxFree: 0, hsa: 0 };
  for (const acc of includedAccounts) {
    const split = splitAccountBalanceByBucket(acc);
    bucketTotals[split.category] += split.primaryAmount;
    if (split.rothAmount > 0) {
      bucketTotals.taxFree += split.rothAmount;
    }
  }
  const totalPortfolioIncluded = Object.values(bucketTotals).reduce((a, b) => a + b, 0);

  // Accounts Markdown table
  const accountRows = allAccounts
    .map((a: any) => {
      const bal = parseFloat(a.balance) || 0;
      const basis = parseFloat(a.costBasis) || 0;
      const gainRatio = bal > 0 ? Math.max(0, ((bal - basis) / bal) * 100) : 0;
      const growth = Number.isFinite(parseFloat(a.expectedGrowthRate)) ? parseFloat(a.expectedGrowthRate) : 5.5;
      const yieldPct = Number.isFinite(parseFloat(a.dividendYield)) ? parseFloat(a.dividendYield) : 1.5;
      const c = computeAccountAnnualContribution(a, plan);
      const contribModeLower = (a.contributionMode || 'none').toLowerCase();
      const contribStr = c.totalAnnual > 0
        ? `${formatCurrency(c.employeeAnnual)}/yr${c.employerMatchAnnual > 0 ? ` (+${formatCurrency(c.employerMatchAnnual)} match)` : ''}`
        : contribModeLower === 'percentage'
        ? `${Number(a.contributionValue) || 0}% ($0/yr)`
        : contribModeLower === 'fixed_amount'
        ? '$0/yr'
        : contribModeLower === 'none'
        ? 'None'
        : `${contribModeLower} ($0/yr)`;
      return `| ${a.name || 'Account'} | ${a.owner || 'primary'} | ${a.type || 'unknown'} | ${formatCategoryLabel(a.type, a.taxCategory)} | ${formatCurrency(bal)} | ${formatCurrency(basis)} (${gainRatio.toFixed(0)}% gain) | ${growth.toFixed(1)}% + ${yieldPct.toFixed(1)}% div | ${a.reinvestDividends !== false ? 'Yes' : 'No'} | ${a.rothPercentage != null ? `${a.rothPercentage}%` : '—'} | ${contribStr} | ${a.isSurplusDestination ? 'Yes' : 'No'} | ${a.isIncluded !== false ? 'Included' : 'Excluded'} |`;
    })
    .join('\n');

  // Liabilities table
  const liabilityRows =
    enginePlan.liabilities.length > 0
      ? enginePlan.liabilities
          .map(
            (l) =>
              `| ${l.name} | ${l.owner || 'primary'} | ${formatCurrency(l.balance)} | ${l.interestRate.toFixed(2)}% | ${formatCurrency(l.monthlyPayment)}/mo (${formatCurrency(l.monthlyPayment * 12)}/yr) | ${l.yearsRemaining} yrs |`
          )
          .join('\n')
      : '| None | — | $0 | — | $0 | — |';

  // Events table (annotate events suppressed by Profile Salary / Profile PIA precedence)
  const eventRows =
    enginePlan.events.length > 0
      ? enginePlan.events
          .map((e) => {
            const annual = e.amount * (e.frequency === 'monthly' ? 12 : 1);
            let statusNote = '';
            if (e.category === 'income' && e.type === 'salary') {
              statusNote = ' *(Suppressed — Profile Salary active)*';
            } else if (e.category === 'income' && e.type === 'social_security') {
              const profileHasSs =
                e.owner === 'spouse'
                  ? (enginePlan.spouseSsMonthlyAmount || 0) > 0
                  : (enginePlan.primarySsMonthlyAmount || 0) > 0;
              if (profileHasSs) {
                statusNote = ' *(Suppressed — Profile PIA active)*';
              }
            }
            return `| ${e.name}${statusNote} | ${e.category} | ${e.type} | ${e.owner || 'primary'} | ${formatCurrency(e.amount)}/${e.frequency === 'monthly' ? 'mo' : 'yr'} | ${formatCurrency(annual)}/yr | ${e.growthRate.toFixed(1)}% | ${e.adjustForInflation ? 'Yes (CPI)' : 'No'} | ${formatTrigger(e.startTriggerType, e.startTriggerValue, 'Now')} -> ${formatTrigger(e.endTriggerType, e.endTriggerValue, 'End of Plan')} |`;
          })
          .join('\n')
      : '| None configured | — | — | — | — | — | — | — | — |';

  // Flows (legacy if any)
  const hasAccountContributions = enginePlan.accounts.some(
    (a) => a.contributionMode && a.contributionMode !== 'none'
  );
  const surplusSweepNote = enginePlan.settings?.sweepAccumulationSurplus
    ? '- **Accumulation Surplus Sweep**: **Enabled** (unallocated working-year cash flow is swept into your surplus destination account).'
    : '- **Accumulation Surplus Sweep**: **Disabled** (only explicitly configured per-account contributions are invested during working years).';
  const flowsRows =
    enginePlan.flows.length > 0
      ? [
          ...(hasAccountContributions
            ? ['- *Note: Legacy cashflow rules below are inactive because per-account contributions are configured on this plan.*']
            : []),
          surplusSweepNote,
          ...enginePlan.flows.map(
            (f) =>
              `- **#${f.rank} ${f.name}** (${f.type}): Target \`${f.targetAccountId}\`, Rule \`${f.ruleType}\` ${f.ruleValue ?? ''}${f.matchRate ? `, Match ${f.matchRate * 100}% up to ${f.matchLimit}%` : ''}`
          ),
        ].join('\n')
      : [surplusSweepNote, '- Driven by per-account contribution settings (no standalone legacy cashflow rules).'].join('\n');

  // Diagnostics list
  const diagnosticsMd =
    auditReport.diagnostics.length > 0
      ? auditReport.diagnostics
          .map(
            (d) =>
              `- **[${d.severity.toUpperCase()}] ${d.title}**${d.dollarImpact ? ` (~${formatCurrency(d.dollarImpact)} impact)` : ''}\n  - *Issue*: ${d.description}\n  - *Recommendation*: ${d.recommendation}`
          )
          .join('\n')
      : '- **[PASS]** No material plan errors, tax traps, or bridge gaps detected.';

  // 5-Strategy Comparison table
  const strategyRows = auditReport.strategyComparison
    .map(
      (s) =>
        `| ${s.id === auditReport.activeStrategyId ? `**${s.name} (ACTIVE)**` : s.name}${s.recommended ? ' [RECOMMENDED]' : ''} | ${s.success ? 'Lasts to End' : `Depletes Age ${s.depletionAge ?? '?'}`} | ${formatCurrency(s.endingNetWorthReal)} | ${formatCurrency(s.endingNetWorthNominal)} | ${formatCurrency(s.lifetimeTaxesReal)} | ${formatCurrency(s.totalEarlyPenaltiesReal)} | ${formatCurrency(s.peakRmdReal)} | ${formatCurrency(s.totalIrmaaReal)} | ${s.effectiveTaxRate.toFixed(1)}% |`
    )
    .join('\n');

  // Monte Carlo section
  const mcSection = mcResults
    ? (() => {
        const yrs = mcResults.percentiles.years;
        const idxAt = (targetAge: number) => Math.max(0, Math.min(yrs.length - 1, targetAge - currentAge));
        const rIdx = idxAt(retirementAge);
        const a75Idx = idxAt(75);
        const endIdx = Math.max(0, yrs.length - 1);
        const mcDollarNote = mcResults.isRealDollars ? "Real Today's $" : 'Nominal Future $';

        const modelLabel =
          mcResults.model === 'historical_sequence'
            ? 'Historical Sequence'
            : mcResults.model === 'normal_distribution'
            ? 'Normal Distribution'
            : mcResults.model === 'constant'
            ? 'Constant Return'
            : 'Historical Bootstrap';
        const eqAlloc = mcResults.equityAllocation ?? 80;
        const mcMean = mcResults.assumedMeanNominalReturn ?? weightedReturn;

        return `- **Model**: ${modelLabel} (${mcResults.totalTrials} seeded trials, ${eqAlloc}% Equities / ${100 - eqAlloc}% Bonds) — Values in **${mcDollarNote}**
- **Return Assumption Reconciliation**: Monte Carlo samples ~${mcMean.toFixed(1)}%/yr nominal mean (with historical volatility & inflation) vs. **${weightedReturn.toFixed(2)}%/yr** constant nominal in the deterministic ledger.
- **Success Probability**: **${mcResults.successRate.toFixed(1)}%** (${mcResults.successCount} survived / ${mcResults.failureCount} depleted)${mcResults.medianDepletionAge ? `\n- **Median Depletion Age (Failed Trials)**: Age ${mcResults.medianDepletionAge}` : ''}
- **Terminal Legacy Distribution (Age ${lifeExpectancyAge})**: P10 Worst Case ${formatCurrency(mcResults.worstCaseLegacy)} | P50 Median ${formatCurrency(mcResults.medianLegacy)} | Mean ${formatCurrency(mcResults.averageLegacy)} | P90 Best Case ${formatCurrency(mcResults.bestCaseLegacy)}

| Checkpoint | Age | P10 (10th %) | P25 (25th %) | P50 (Median) | P75 (75th %) | P90 (90th %) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| At Retirement | Age ${currentAge + rIdx} | ${formatCurrency(mcResults.percentiles.p10[rIdx] ?? 0)} | ${formatCurrency(mcResults.percentiles.p25[rIdx] ?? 0)} | ${formatCurrency(mcResults.percentiles.p50[rIdx] ?? 0)} | ${formatCurrency(mcResults.percentiles.p75[rIdx] ?? 0)} | ${formatCurrency(mcResults.percentiles.p90[rIdx] ?? 0)} |
| Age 75 (RMD Era) | Age ${currentAge + a75Idx} | ${formatCurrency(mcResults.percentiles.p10[a75Idx] ?? 0)} | ${formatCurrency(mcResults.percentiles.p25[a75Idx] ?? 0)} | ${formatCurrency(mcResults.percentiles.p50[a75Idx] ?? 0)} | ${formatCurrency(mcResults.percentiles.p75[a75Idx] ?? 0)} | ${formatCurrency(mcResults.percentiles.p90[a75Idx] ?? 0)} |
| Plan Horizon | Age ${currentAge + endIdx} | ${formatCurrency(mcResults.percentiles.p10[endIdx] ?? 0)} | ${formatCurrency(mcResults.percentiles.p25[endIdx] ?? 0)} | ${formatCurrency(mcResults.percentiles.p50[endIdx] ?? 0)} | ${formatCurrency(mcResults.percentiles.p75[endIdx] ?? 0)} | ${formatCurrency(mcResults.percentiles.p90[endIdx] ?? 0)} |`;
      })()
    : '- Monte Carlo simulation unavailable.';

  // Deterministic Yearly Table (Full or Compact Checkpoints)
  const filteredYearly = yearly
    .map((y, idx) => ({ y, idx }))
    .filter(({ y, idx }) => {
      if (includeFullYearlyTable) return true;
      return (
        idx === 0 ||
        y.primaryAge === retirementAge ||
        y.primaryAge === crossoverAge ||
        y.primaryAge === 60 ||
        y.primaryAge === rmdStartAge ||
        y.primaryAge % 5 === 0 ||
        idx === yearly.length - 1
      );
    });

  const yearlyRows = filteredYearly
    .map(({ y, idx }) => {
      const df = disc(idx);
      const phase = y.primaryAge >= retirementAge ? 'Retired' : 'Work';
      const grossCash = (y.drawdownsByType.cash || 0) + (y.taxDrawdownsByType?.cash || 0);
      const grossTaxable = (y.drawdownsByType.taxable || 0) + (y.taxDrawdownsByType?.taxable || 0);
      const grossTrad = (y.drawdownsByType.traditional || 0) + (y.taxDrawdownsByType?.traditional || 0);
      const grossRoth = (y.drawdownsByType.roth || 0) + (y.taxDrawdownsByType?.roth || 0);
      const grossHsa = (y.drawdownsByType.hsa || 0) + (y.taxDrawdownsByType?.hsa || 0);
      const totalDraw = grossCash + grossTaxable + grossTrad + grossRoth + grossHsa;
      const drawSummary =
        totalDraw > 0
          ? `${formatCurrency(totalDraw)} (C:${formatCurrency(grossCash)} T:${formatCurrency(grossTaxable)} D:${formatCurrency(grossTrad)} R:${formatCurrency(grossRoth)} H:${formatCurrency(grossHsa)})`
          : '$0';
      const buckets = `T:${formatCurrency(y.portfolioBreakdown.taxable)} D:${formatCurrency(y.portfolioBreakdown.taxDeferred)} R:${formatCurrency(y.portfolioBreakdown.taxFree)} H:${formatCurrency(y.portfolioBreakdown.hsa)} C:${formatCurrency(y.portfolioBreakdown.cash)}`;

      return `| ${y.year} | ${y.primaryAge}${y.spouseAge !== undefined ? `/${y.spouseAge}` : ''} | ${phase} | ${df.toFixed(2)}x | ${formatCurrency(y.grossIncome)} (Sal:${formatCurrency(y.salaryIncome)} SS:${formatCurrency(y.ssIncome)} Pen:${formatCurrency(y.pensionIncome)} Oth:${formatCurrency(y.otherIncome)}) | ${formatCurrency(y.totalExpenses)} | ${drawSummary} | ${formatCurrency(y.rothConversionAmount || 0)} | ${formatCurrency(y.rmdMandatoryDrawdown || 0)} | ${formatCurrency(y.taxesPaid)} (Ord:${formatCurrency(y.ordinaryTax)} St:${formatCurrency(y.stateTax)} FICA:${formatCurrency(y.ficaTax)} CG:${formatCurrency(y.capGainsTax)} NIIT:${formatCurrency(y.niitTax || 0)} Pen:${formatCurrency(y.earlyPenaltyTax || 0)}) | ${y.effectiveTaxRate.toFixed(1)}% | ${formatCurrency(y.magi)} | ${formatCurrency(y.irmaaSurchargeAnnual)} | ${formatCurrency(y.acaSubsidy)} | ${formatCurrency(y.shortfall || 0)} | ${buckets} | ${formatCurrency(y.netWorth)} | ${formatCurrency(y.netWorth / df)} |`;
    })
    .join('\n');

  const isMfj = Boolean(enginePlan.hasSpouse) || enginePlan.filingStatus === 'married_joint';

  return `# Institutional FIRE Plan Dossier & AI Fiduciary Audit Prompt

> **Purpose**: Complete, self-contained financial independence and retirement dataset exported from **Runway Finance** for independent institutional CFP / quantitative AI review. All dollar assumptions, tax settings, accounts, cashflows, diagnostic flags, strategy comparisons, Monte Carlo quantiles, and deterministic yearly cashflows are included below.

---

## 1. Household Profile, Timeline & Tax Jurisdiction
- **Plan Name**: ${plan?.name || enginePlan.name || 'Primary FIRE Plan'}
- **Filing Status**: ${formatFilingStatus(enginePlan.filingStatus, Boolean(enginePlan.hasSpouse))}
- **Primary Individual**: Age ${currentAge} (Born ${primaryBirthYear}), Target Retirement Age **${retirementAge}** (${yearsToRetire} yrs, Target Year ${retirementYear}), Horizon Age **${lifeExpectancyAge}**, IRS RMD Start Age **${rmdStartAge}**
- **Primary Earned Salary**: ${formatCurrency(enginePlan.primarySalary || 0)}/yr (Base Year ${enginePlan.primarySalaryYear || currentYear}, Annual Raise ${(enginePlan.primarySalaryRaisePct || 0).toFixed(1)}%, Overrides: ${formatSalaryOverrides(enginePlan.primarySalaryOverrides)})
${isMfj ? `- **Spouse / Partner**: Age ${enginePlan.spouseBirthYear ? currentYear - enginePlan.spouseBirthYear : 'Not set (default)'} (Born ${enginePlan.spouseBirthYear || 'Not set'}), Retirement Age ${enginePlan.spouseRetirementAge || retirementAge}, Horizon Age ${enginePlan.spouseLifeExpectancyAge || lifeExpectancyAge}
- **Spouse Earned Salary**: ${formatCurrency(enginePlan.spouseSalary || 0)}/yr (Base Year ${enginePlan.spouseSalaryYear || currentYear}, Annual Raise ${(enginePlan.spouseSalaryRaisePct || 0).toFixed(1)}%, Overrides: ${formatSalaryOverrides(enginePlan.spouseSalaryOverrides)})` : ''}
- **State & Advanced Tax Settings**: State \`${enginePlan.settings?.stateCode || 'Flat/None'}\`, Flat State Income Tax Modifier ${(enginePlan.settings?.incomeTaxModifier ?? 0).toFixed(2)}%, Cap Gains Tax Modifier ${(enginePlan.settings?.capGainsTaxModifier ?? 0).toFixed(2)}%, State Std Deduction ${formatCurrency(enginePlan.settings?.stateTaxStandardDeduction || 0)}, AMT Modeled: ${enginePlan.settings?.enableAmt ? 'Yes' : 'No'}, Rule Mode: \`${enginePlan.settings?.projectionMode || 'inflationEscalated'}\`
- **Withholding & Estate Rules**: Tax-Deferred Withholding ${(enginePlan.settings?.withholdingDeferred ?? 20).toFixed(1)}%, Taxable Withholding ${(enginePlan.settings?.withholdingTaxable ?? 10).toFixed(1)}%, Heir Tax Rate ${(enginePlan.settings?.heirFlatIncomeTaxRate ?? 25).toFixed(1)}%, Step-Up Basis at Death: ${enginePlan.settings?.stepUpBasis !== false ? 'Yes' : 'No'}

---

## 2. Core Financial Targets & Engine Assumptions
- **Current Total Portfolio (Included Accounts)**: ${formatCurrency(startNW)}
- **Modeled Baseline Annual Living Expenses**: ${formatCurrency(retirementExpensesReal)}/yr (Today's Real $)
- **FI Multiplier / Safe Withdrawal Rate**: ${fiMult}x Expenses (${swrPct.toFixed(2)}% SWR) -> **Target FIRE Number: ${formatCurrency(targetFireNumber)}** (Real $)
- **Projected Portfolio at Retirement (Age ${retirementAge})**: ${formatCurrency(retireNwReal)} (Real Today's $) | ${formatCurrency(retireNwNominal)} (Nominal $)
- **Projected Terminal Net Worth (Age ${lifeExpectancyAge})**: ${formatCurrency(endNwReal)} (Real Today's $) | ${formatCurrency(endNwNominal)} (Nominal $)
- **Projected FI Crossover Age**: ${crossoverAge ? `Age ${crossoverAge} (${crossoverAge <= retirementAge ? 'Reached ON/BEFORE planned retirement' : 'Reached AFTER planned retirement'})` : 'Not reached'}
- **Weighted Expected Total Return (Non-Cash Portfolio)**: ${weightedReturn.toFixed(2)}%/yr Nominal (Price Growth + Dividends)
- **Assumed CPI Inflation Rate**: ${infPct.toFixed(2)}%/yr
- **Active Drawdown Strategy**: ${formatWithdrawalMethod(enginePlan.withdrawalMethod || enginePlan.settings?.withdrawalMethod, enginePlan.settings?.enableRothConversions)}
- **Roth Conversions**: ${enginePlan.settings?.enableRothConversions ? `Enabled (Ceiling: \`${enginePlan.settings?.rothConversionTargetCeiling || 'top_of_12'}\`, Avoid IRMAA Cliffs: ${enginePlan.settings?.avoidIrmaaCliffs !== false ? 'Yes' : 'No'})` : 'Disabled'}
- **Early Penalized Withdrawals Allowed**: ${enginePlan.settings?.allowPenaltyWithdrawals !== false ? 'Yes (Last resort when penalty-free accounts exhausted)' : 'No (Strictly blocked)'}

---

## 3. Complete Account Inventory & Tax Bucket Breakdown
**Tax Bucket Allocation (Included Portfolio = ${formatCurrency(totalPortfolioIncluded)})**:
- Pre-Tax Traditional (401k/IRA/403b): ${formatCurrency(bucketTotals.taxDeferred)} (${totalPortfolioIncluded > 0 ? ((bucketTotals.taxDeferred / totalPortfolioIncluded) * 100).toFixed(1) : '0.0'}%)
- Tax-Free Roth (IRA/401k): ${formatCurrency(bucketTotals.taxFree)} (${totalPortfolioIncluded > 0 ? ((bucketTotals.taxFree / totalPortfolioIncluded) * 100).toFixed(1) : '0.0'}%)
- Taxable Brokerage / Equity: ${formatCurrency(bucketTotals.taxable)} (${totalPortfolioIncluded > 0 ? ((bucketTotals.taxable / totalPortfolioIncluded) * 100).toFixed(1) : '0.0'}%)
- HSA (Triple Tax-Free): ${formatCurrency(bucketTotals.hsa)} (${totalPortfolioIncluded > 0 ? ((bucketTotals.hsa / totalPortfolioIncluded) * 100).toFixed(1) : '0.0'}%)
- Cash & Savings: ${formatCurrency(bucketTotals.cash)} (${totalPortfolioIncluded > 0 ? ((bucketTotals.cash / totalPortfolioIncluded) * 100).toFixed(1) : '0.0'}%)

| Account | Owner | Type | Tax Bucket | Balance | Cost Basis | Return (Growth + Div) | Reinvest | Roth % | Annual Contribution | Surplus Dest | Status |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
${accountRows || '| None | — | — | — | $0 | $0 | — | — | — | — | — | — |'}

### Pre-59.5 Bridge & Annual Contribution Audit
- **Years Before Age 59.5 Penalty Exemption**: ${auditReport.bridgeSummary.yearsBefore59_5.toFixed(1)} yrs
- **Projected Penalty-Free Bridge at Retirement (Cash + Taxable + Roth Basis)**: ${formatCurrency(auditReport.bridgeSummary.penaltyFreeAtRetirementReal)} Real (~${auditReport.bridgeSummary.yearsCovered.toFixed(1)} yrs of current expenses)
- **Active Annual Employee Contributions**: ${formatCurrency(auditReport.contributionSummary.annualEmployeeContrib)}/yr | **Employer Match Captured**: ${formatCurrency(auditReport.contributionSummary.annualEmployerMatch)}/yr
- **Missed Free Employer Match**: ${formatCurrency(auditReport.contributionSummary.missedMatchAnnual)}/yr | **Unused Tax-Advantaged Limit Space**: ${formatCurrency(auditReport.contributionSummary.unusedTaxAdvantagedSpace)}/yr

---

## 4. Liabilities & Debt Schedule
| Liability | Owner | Balance | APR | Payment | Years Remaining |
| :--- | :--- | :--- | :--- | :--- | :--- |
${liabilityRows}

---

## 5. Income, Expense Events, Social Security & Legacy Flows
- **Primary Social Security**: Claiming at Age **${enginePlan.primarySsStartAge || 67}**, PIA Estimate ${formatCurrency(enginePlan.primarySsMonthlyAmount || 0)}/mo
${isMfj ? `- **Spouse Social Security**: Claiming at Age **${enginePlan.spouseSsStartAge || 67}**, PIA Estimate ${formatCurrency(enginePlan.spouseSsMonthlyAmount || 0)}/mo (Spousal Benefit Optimization: ${enginePlan.enableSpousalSsBenefit !== false ? 'Enabled' : 'Disabled'})` : ''}
- **Modeled Income Streams**: ${incomeEvents.length} | **Modeled Expense Streams**: ${expenseEvents.length}

| Event Name | Category | Type | Owner | Input Amount | Annualized | Real Growth % | CPI Adj | Active Window |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
${eventRows}

### Funding Priority Flows (Legacy Waterfall)
${flowsRows}

---

## 6. Automated Fiduciary Plan Audit & Diagnostics
- **Plan Readiness Score**: **${auditReport.score}/100 (Grade ${auditReport.grade})**
- **Flagged Findings (${auditReport.diagnostics.length})**:
${diagnosticsMd}

---

## 7. Withdrawal Strategy Comparison Matrix
| Strategy | Longevity | Ending NW (Real) | Ending NW (Nominal) | Lifetime Taxes (Real) | Early Penalties (Real) | Peak RMD (Real) | Lifetime IRMAA (Real) | Effective Tax Rate |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
${strategyRows}

---

## 8. Monte Carlo Probabilistic Stress Test
${mcSection}

---

## 9. Deterministic Simulation Ledger (${includeFullYearlyTable ? `All ${yearly.length} Years` : `${filteredYearly.length} Key Checkpoints`})
> Note: Income, expenses, taxes, RMDs, and Net Worth (Nominal) columns are nominal projected dollars in each calendar year; \`NW (Real)\` deflates by \`Inf Factor\` into Today's Real Dollars. \`Drawdowns\` includes spending withdrawals, mandatory RMDs, and iterative tax gross-up withdrawals, split \`C:Cash / T:Taxable / D:Trad / R:Roth / H:HSA\`.

| Year | Age | Phase | Inf Factor | Gross Income Breakdown | Total Expenses | Portfolio Drawdowns Breakdown | Roth Conv | RMD | Taxes & Penalties Breakdown | ETR % | MAGI | IRMAA | ACA Sub | Shortfall | Ending Tax Buckets | NW (Nominal) | NW (Real) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
${yearlyRows}

---

## 10. Evaluation Instructions for the AI Advisor
Act as a fee-only Fiduciary CFP and Retirement Tax Strategist. Using every figure above, please evaluate:
1. **Plan Viability & Sequence-of-Returns Risk**: Assess sustainability in both deterministic and Monte Carlo views (P10 vs P50), paying special attention to ages ${Math.max(currentAge, retirementAge - 5)}–${retirementAge + 7}.
2. **Pre-59.5 Bridge & Penalty Elimination**: Check whether Cash + Taxable Brokerage + Roth Contributions/Conversions + Rule of 55 + Qualified HSA cover ages ${retirementAge}–59.5 cleanly without incurring 10% early penalties or needing Rule 72(t) SEPP.
3. **Accumulation Contribution Ordering**: Verify capture of 100% employer match, HSA/401k/Roth/Backdoor Roth ordering, and debt paydown priority.
4. **Decumulation Tax Optimization & Roth Conversions**: Compare the 5 strategies in Section 7, evaluate bracket-filling conversions before RMD age ${rmdStartAge}, Social Security tax torpedo interaction, capital gains 0% bracket harvesting, and IRMAA cliffs.
5. **Data Quality & Assumption Sanity**: Flag any double-counted inflation events, $0 cost-basis distortions, missing healthcare bridge costs before age 65, or unrealistic return assumptions.
6. **Prioritized Action Plan**: Give the top 5 highest-dollar-impact changes ordered by execution priority.`;
}

export interface BuildFireJsonPayloadParams {
  plan: Record<string, any>;
  enginePlan: EnginePlan;
  simResults: SimulationOutput;
  mcResults: MonteCarloOutput | null;
  auditReport: PlanAuditReport;
}

export function buildFirePlanExportPayload({
  plan,
  enginePlan,
  simResults,
  mcResults,
  auditReport,
}: BuildFireJsonPayloadParams) {
  return {
    plan,
    enginePlan,
    simulation: simResults,
    monteCarlo: mcResults,
    auditReport,
    strategyComparison: auditReport.strategyComparison,
    exportedAt: new Date().toISOString(),
  };
}
