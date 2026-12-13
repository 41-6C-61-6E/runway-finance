import { computeStateTax, type StateTaxConfig } from "@/lib/tax/bracket-tax";
import { isFireEligibleAccount } from "@/lib/utils/account-scope";
import { DEFAULT_2026_RULES, IRS_UNIFORM_LIFETIME_TABLE, getRmdStartAge } from "@/lib/constants/retirement-defaults";
import { HISTORICAL_TAX_RULES } from "@/lib/constants/historical-tax-rules";
import {
  type EnginePlan,
  type SimulationOutput,
  type EngineAccount,
  type EngineLiability,
  type EngineFlow,
  type YearlySimulationResult,
  type YearlyAccountBalance,
  type AccountDrawdownDetail,
  getAccountCategory,
} from "./types";
import { getYearSalary, isEventActive, getSsClaimingMultiplier } from "./helpers";

export function runRetirementSimulation(
  plan: EnginePlan,
  yearGrowthFn?: (yearIndex: number, acc: EngineAccount) => { growth: number; dividend: number }
): SimulationOutput {
  const currentYear = new Date().getFullYear();
  const primaryBirthYear = plan.primaryBirthYear || 1985;
  const startAge = currentYear - primaryBirthYear;
  const maxYears = Math.max(1, (plan.lifeExpectancyAge || 100) - startAge);

  const filingStatus = plan.filingStatus || 'single';
  const isMfj = filingStatus === 'married_joint';
  const isMfs = filingStatus === 'married_separate';
  const isHoH = filingStatus === 'head_of_household';
  const baseRules = plan.rules || DEFAULT_2026_RULES;
  // Pre-loop convenience alias (the simulation loop block-declares its own
  // per-year `rules` below for T-2); keep any pre/post-loop consumers intact.
  const rules = baseRules;

  // Mutable deep clones of state for simulation loop (with Roth percentage splitting)
  const accountsState: Record<string, EngineAccount> = {};
  const eligibleAccounts = (plan.accounts || []).filter((a) => (a as any).isIncluded !== false && isFireEligibleAccount(a));
  for (const acc of eligibleAccounts) {
    if (acc.rothPercentage !== undefined && acc.rothPercentage > 0 && acc.rothPercentage < 100) {
      const rothPct = acc.rothPercentage / 100;
      const tradPct = 1 - rothPct;
      const is401k = acc.type.includes('401k');
      const tradId = `${acc.id}_trad`;
      const rothId = `${acc.id}_roth`;

      accountsState[tradId] = {
        ...acc,
        id: tradId,
        name: `${acc.name} (Pre-Tax Traditional)`,
        type: is401k ? 'traditional_401k' : 'traditional_ira',
        balance: acc.balance * tradPct,
        costBasis: acc.costBasis * tradPct,
        rothPercentage: undefined,
      };

      accountsState[rothId] = {
        ...acc,
        id: rothId,
        name: `${acc.name} (Tax-Free Roth)`,
        type: is401k ? 'roth_401k' : 'roth_ira',
        balance: acc.balance * rothPct,
        costBasis: acc.costBasis * rothPct,
        rothPercentage: undefined,
      };
    } else if (acc.rothPercentage === 100) {
      const is401k = acc.type.includes('401k');
      accountsState[acc.id] = {
        ...acc,
        type: is401k ? 'roth_401k' : (acc.type.includes('ira') ? 'roth_ira' : acc.type),
      };
    } else {
      accountsState[acc.id] = { ...acc };
    }
  }

  const liabilitiesState: Record<string, EngineLiability> = {};
  for (const liab of plan.liabilities) {
    liabilitiesState[liab.id] = { ...liab };
  }

  const yearlyResults: YearlySimulationResult[] = [];
  let depletionAge: number | undefined;

  // Track IRMAA surcharges queue (2-year lookback)
  const irmaaSurchargeQueue: Record<number, number> = {};
  // WS-02-F04: Track 5-year Roth conversion vintages per account for IRC § 408A seasoning rules
  const rothConversionVintages: Array<{ year: number; amount: number; remaining: number; accountId?: string }> = [];

  for (let yearOffset = 0; yearOffset < maxYears; yearOffset++) {
    const simYear = currentYear + yearOffset;
    const primaryAge = startAge + yearOffset;
    const spouseAge = plan.spouseBirthYear ? simYear - plan.spouseBirthYear : undefined;

    // WS-02-F05: Spousal survival status & widow's penalty transition
    const isSpouseDeceased = isMfj && spouseAge !== undefined && spouseAge > (plan.spouseLifeExpectancyAge || 100);
    const effectiveIsMfj = isMfj && !isSpouseDeceased;

    const milestonesReached: string[] = [];
    if (primaryAge === plan.retirementAge) milestonesReached.push('Primary Target Retirement Age');
    if (spouseAge !== undefined && plan.spouseRetirementAge && spouseAge === plan.spouseRetirementAge) {
      milestonesReached.push(`${plan.spouseName || 'Spouse'} Target Retirement Age`);
    }
    if (isSpouseDeceased && spouseAge === (plan.spouseLifeExpectancyAge || 100) + 1) {
      milestonesReached.push("Spousal Survivor Transition & Widow's Tax Filing Transition");
    }

    // Additional Milestones
    if (primaryAge === plan.retirementAge && primaryAge < 65) milestonesReached.push(`ACA Premium Tax Credit Subsidy Window Begins (Age ${primaryAge})`);
    if (primaryAge === 50) milestonesReached.push('Catch-up Contribution Limits Unlocked (Age 50)');
    if (primaryAge === 55) milestonesReached.push('Rule of 55 Access & HSA Catch-up Unlocked (Age 55)');
    if (primaryAge === 60) milestonesReached.push('Penalty-Free Retirement Access (Age 59½)');
    if (primaryAge === 62) milestonesReached.push('Early Social Security Eligibility (Age 62)');
    if (primaryAge === 63) milestonesReached.push('Medicare IRMAA 2-Year MAGI Lookback Window Begins (Age 63)');
    if (primaryAge === 65) milestonesReached.push('Medicare Eligibility & ACA Transition (Age 65)');
    if (primaryAge === 67) milestonesReached.push('Full Social Security Retirement Age (Age 67)');
    if (primaryAge === 70) milestonesReached.push('Maximum Social Security Benefit Age (Age 70)');
    // SECURE 2.0 birth-year bands (T-7): 1951–1959→73 · 1960→75 · 1961→76 ·
    // 1962→77 · 1963→78 · 1964→79 · 1965+→80.
    const rmdStartAge = getRmdStartAge(primaryBirthYear);
    if (primaryAge === rmdStartAge) milestonesReached.push(`Mandatory RMD Start Age (${rmdStartAge})`);

    const inflationRate = (plan.settings?.fixedInflationRate ?? 3.0) / 100;
    // WS-02-F17: Compound actual historical inflation rates when provided
    const compoundInflation = (() => {
      if (plan.settings?.yearlyInflationRates && plan.settings.yearlyInflationRates.length > 0) {
        let factor = 1.0;
        for (let y = 0; y < yearOffset; y++) {
          factor *= (1 + (plan.settings.yearlyInflationRates[y] ?? inflationRate));
        }
        return factor;
      }
      return Math.pow(1 + inflationRate, yearOffset);
    })();

    // ── T-2: per-year statutory rule selection (see TAX_PAYROLL_REVIEW §1.3). ──
    // 'inflationEscalated' (default): every statutory dollar figure is
    // inflated from the base year — the legacy behavior, bit-identical.
    // 'statutory': simulated years with a published rule row (2024/2025, or a
    // user-maintained system_tax_rules row) use exact statutory values
    // (scale 1); later years fall back to inflation-escalated base values.
    // The block-scoped `rules` shadow routes every in-loop rules.* read to
    // the selected year set without touching any call site.
    const statutoryRow = plan.settings?.projectionMode === 'statutory'
      ? (HISTORICAL_TAX_RULES[simYear] as typeof baseRules | undefined)
      : undefined;
    const rules: typeof baseRules = statutoryRow ?? baseRules;
    const ruleScale = statutoryRow ? 1 : compoundInflation;

    // 0. Check IRMAA surcharges triggered from 2 years prior (age 65+)
    // WS-02-F14: Check Medicare eligibility (age 65+) for primary or spouse
    const isMedicareEligible = primaryAge >= 65 || (effectiveIsMfj && spouseAge !== undefined && spouseAge >= 65);
    const irmaaSurchargeAnnual = isMedicareEligible ? irmaaSurchargeQueue[simYear] || 0 : 0;

    // 1. Income Calculation — primary/spouse salary from plan-level fields, events for other income
    const isPrimaryWorking = primaryAge < plan.retirementAge;
    const isSpouseWorking = effectiveIsMfj && spouseAge !== undefined && spouseAge < (plan.spouseRetirementAge || plan.retirementAge);

    const adjustedPrimarySalary = isPrimaryWorking
      ? getYearSalary(plan.primarySalary || 0, plan.primarySalaryYear || currentYear, plan.primarySalaryRaisePct || 0, plan.primarySalaryOverrides, simYear)
      : 0;
    const adjustedSpouseSalary = isSpouseWorking
      ? getYearSalary(plan.spouseSalary || 0, plan.spouseSalaryYear || currentYear, plan.spouseSalaryRaisePct || 0, plan.spouseSalaryOverrides, simYear)
      : 0;

    let salaryIncome = adjustedPrimarySalary + adjustedSpouseSalary;
    let primarySalaryIncome = adjustedPrimarySalary;
    let spouseSalaryIncome = adjustedSpouseSalary;
    let primarySsIncome = 0;
    let spouseSsIncome = 0;
    let pensionIncome = 0;
    let otherIncome = 0;

    for (const ev of plan.events) {
      if (ev.category !== 'income') continue;
      if (ev.type === 'salary') continue; // Primary/spouse salary comes from plan-level fields
      if (!isEventActive(ev, simYear, primaryAge, plan.retirementAge, spouseAge, plan.spouseRetirementAge, yearOffset)) continue;

      const baseAmt = ev.amount * (ev.frequency === 'monthly' ? 12 : 1);
      const growthMult = Math.pow(1 + ev.growthRate / 100, yearOffset);
      const inflMult = ev.adjustForInflation ? compoundInflation : 1;
      let val = baseAmt * growthMult * inflMult;
      if (ev.growthCap && val > ev.growthCap) val = ev.growthCap;

      if (ev.type === 'pension') pensionIncome += val;
      else if (ev.type === 'social_security') {
        if (ev.owner === 'spouse' && !isSpouseDeceased) spouseSsIncome += val;
        else primarySsIncome += val;
      } else otherIncome += val;
    }

    // Dynamic Social Security Start Age Overrides if configured in Plan
    if (plan.primarySsMonthlyAmount && primaryAge >= (plan.primarySsStartAge || 67)) {
      const baseMonthly = plan.primarySsMonthlyAmount;
      const startAgeOpt = plan.primarySsStartAge || 67;
      const claimingMult = getSsClaimingMultiplier(startAgeOpt, rules);
      primarySsIncome = baseMonthly * 12 * claimingMult * compoundInflation;
    }

    // WS-02-F11: Spousal Social Security Benefit Rules (Bipartisan Budget Act & no DRCs)
    if (effectiveIsMfj && plan.spouseSsMonthlyAmount && spouseAge !== undefined && spouseAge >= (plan.spouseSsStartAge || 67)) {
      const spouseMonthly = plan.spouseSsMonthlyAmount;
      const spouseStartOpt = plan.spouseSsStartAge || 67;
      const spouseOwnMult = getSsClaimingMultiplier(spouseStartOpt, rules);
      const spouseOwnBenefit = spouseMonthly * 12 * spouseOwnMult * compoundInflation;

      if (plan.enableSpousalSsBenefit !== false && plan.primarySsMonthlyAmount && primaryAge >= (plan.primarySsStartAge || 67)) {
        const halfPrimary = plan.primarySsMonthlyAmount * 0.5;
        // Delayed Retirement Credits do NOT apply to spousal benefits (cap multiplier at 1.0)
        const spousalMult = Math.min(1.0, spouseOwnMult);
        const spousalBenefit = halfPrimary * 12 * spousalMult * compoundInflation;
        spouseSsIncome = Math.max(spouseOwnBenefit, spousalBenefit);
      } else {
        spouseSsIncome = spouseOwnBenefit;
      }
    }

    // WS-02-F05: SSA Survivor Transition upon spousal death
    if (isSpouseDeceased) {
      let deceasedSpouseAnnualSs = 0;
      if (plan.spouseSsMonthlyAmount) {
        const spouseStartOpt = plan.spouseSsStartAge || 67;
        const spouseOwnMult = getSsClaimingMultiplier(spouseStartOpt, rules);
        deceasedSpouseAnnualSs = plan.spouseSsMonthlyAmount * 12 * spouseOwnMult * compoundInflation;
      }
      primarySsIncome = Math.max(primarySsIncome, deceasedSpouseAnnualSs);
      spouseSsIncome = 0;
    }

    const totalSsIncome = primarySsIncome + spouseSsIncome;
    const grossIncome = salaryIncome + pensionIncome + totalSsIncome + otherIncome;

    // 2. Expense Events Calculation
    let livingExpenses = irmaaSurchargeAnnual;
    let annualHealthcareExpenses = 0;
    for (const ev of plan.events) {
      if (ev.category !== 'expense') continue;
      if (!isEventActive(ev, simYear, primaryAge, plan.retirementAge, spouseAge, plan.spouseRetirementAge, yearOffset)) continue;
      const baseAmt = ev.amount * (ev.frequency === 'monthly' ? 12 : 1);
      const growthMult = Math.pow(1 + ev.growthRate / 100, yearOffset);
      const inflMult = ev.adjustForInflation ? compoundInflation : 1;
      let val = baseAmt * growthMult * inflMult;
      if (ev.growthCap && val > ev.growthCap) val = ev.growthCap;
      livingExpenses += val;
      if (ev.type === 'healthcare') {
        annualHealthcareExpenses += val;
      }
    }

    // Debt Payments (amortization)
    let debtPayments = 0;
    for (const liabId in liabilitiesState) {
      const liab = liabilitiesState[liabId];
      if (liab.balance > 0) {
        const annualInterest = liab.balance * (liab.interestRate / 100);
        const annualPay = liab.monthlyPayment * 12;
        const pay = Math.min(liab.balance + annualInterest, annualPay);
        const principalPaid = Math.max(0, pay - annualInterest);
        debtPayments += pay;
        liab.balance = Math.max(0, liab.balance - principalPaid);
      }
    }

    const totalExpenses = livingExpenses + debtPayments;

    // Helper to get applicable salary base for a flow (Primary vs Spouse vs Combined)
    const getFlowSalaryBase = (flow: EngineFlow, targetAcc: EngineAccount) => {
      const source = flow.salarySource || (targetAcc.owner === 'spouse' ? 'spouse' : targetAcc.owner === 'primary' ? 'primary' : 'combined');
      if (source === 'spouse') {
        if (adjustedSpouseSalary > 0) return adjustedSpouseSalary;
        if (adjustedPrimarySalary > 0) return adjustedPrimarySalary;
        return salaryIncome > 0 ? salaryIncome : grossIncome;
      }
      if (source === 'primary') {
        if (adjustedPrimarySalary > 0) return adjustedPrimarySalary;
        if (adjustedSpouseSalary > 0) return adjustedSpouseSalary;
        return salaryIncome > 0 ? salaryIncome : grossIncome;
      }
      const combined = adjustedPrimarySalary + adjustedSpouseSalary;
      if (combined > 0) return combined;
      return salaryIncome > 0 ? salaryIncome : grossIncome;
    };

    // Helper to get salary base for per-account contributions
    const getAccountSalaryBase = (acc: EngineAccount) => {
      const source = acc.contributionSalarySource || (acc.owner === 'spouse' ? 'spouse' : acc.owner === 'joint' || acc.owner === 'combined' ? 'combined' : 'primary');
      if (source === 'spouse') {
        if (adjustedSpouseSalary > 0) return adjustedSpouseSalary;
        if (adjustedPrimarySalary > 0) return adjustedPrimarySalary;
        return salaryIncome > 0 ? salaryIncome : grossIncome;
      }
      if (source === 'combined') {
        const combined = adjustedPrimarySalary + adjustedSpouseSalary;
        if (combined > 0) return combined;
        return salaryIncome > 0 ? salaryIncome : grossIncome;
      }
      if (adjustedPrimarySalary > 0) return adjustedPrimarySalary;
      if (adjustedSpouseSalary > 0) return adjustedSpouseSalary;
      return salaryIncome > 0 ? salaryIncome : grossIncome;
    };

    // Helper to get match target account (redirects Roth 401k employer match to Traditional 401k)
    const getMatchTarget = (origAcc: EngineAccount, targetAcc: EngineAccount): EngineAccount => {
      if (targetAcc.type !== 'roth_401k') return targetAcc;
      const tradId = `${origAcc.id}_trad`;
      if (accountsState[tradId]) return accountsState[tradId];
      const existingTrad = Object.values(accountsState).find(a => a.type === 'traditional_401k' && a.owner === targetAcc.owner);
      if (existingTrad) return existingTrad;
      accountsState[tradId] = {
        id: tradId,
        name: `${origAcc.name} (Pre-Tax Employer Match)`,
        type: 'traditional_401k',
        owner: targetAcc.owner || 'primary',
        balance: 0,
        costBasis: 0,
        expectedGrowthRate: targetAcc.expectedGrowthRate,
        dividendYield: targetAcc.dividendYield,
        reinvestDividends: targetAcc.reinvestDividends,
        qualifiedDividendRatio: targetAcc.qualifiedDividendRatio,
      };
      return accountsState[tradId];
    };

    // Helper to get statutory contribution cap per owner & account type
    const getOwnerCap = (owner: string, accType: string) => {
      const ownerAge = owner === 'spouse' && spouseAge !== undefined ? spouseAge : primaryAge;
      const ownerCatchUp50 = ownerAge >= 50;
      const ownerCatchUp55 = ownerAge >= 55;
      const ownerCatchUp60_63 = ownerAge >= 60 && ownerAge <= 63;
      const t = (accType || '').toLowerCase();

      if (t.includes('401k') || t.includes('403b') || t.includes('sep') || t.includes('simple')) {
        const base = (rules.contributionLimits?.k401 ?? 23500) * ruleScale;
        let catchup = 0;
        if (ownerCatchUp60_63 && rules.contributionLimits?.k401SpecialCatchUp) {
          catchup = rules.contributionLimits.k401SpecialCatchUp * ruleScale;
        } else if (ownerCatchUp50) {
          catchup = (rules.contributionLimits?.k401CatchUp ?? 7500) * ruleScale;
        }
        return Math.round(base + catchup);
      }
      if (t === 'hsa') {
        const hsaBase = ((isMfj || owner === 'joint')
          ? (rules.contributionLimits?.hsaFamily ?? 8550)
          : (rules.contributionLimits?.hsaSingle ?? 4300)) * ruleScale;
        const catchup = (ownerCatchUp55 ? (rules.contributionLimits?.hsaCatchUp ?? 1000) : 0) * ruleScale;
        return Math.round(hsaBase + catchup);
      }
      if (t.includes('ira')) {
        const base = (rules.contributionLimits?.ira ?? 7000) * ruleScale;
        const catchup = (ownerCatchUp50 ? (rules.contributionLimits?.iraCatchUp ?? 1000) : 0) * ruleScale;
        return Math.round(base + catchup);
      }
      return Infinity;
    };

    // Track cumulative annual contributions per owner across tax-advantaged categories
    const owner401kContribs: Record<string, number> = { primary: 0, spouse: 0, joint: 0 };
    const ownerIraContribs: Record<string, number> = { primary: 0, spouse: 0, joint: 0 };
    let totalHsaContrib = 0;

    // 3. Pre-Tax Savings Contributions (Traditional 401k, Traditional IRA, HSA)
    let surplusSaved = 0;
    let totalPreTaxContrib = 0;
    let hsaPreTaxContrib = 0;
    const sortedFlows = [...plan.flows].sort((a, b) => a.rank - b.rank);

    const isPrimaryAccumulation = primaryAge < plan.retirementAge;
    const isSpouseAccumulation = isMfj && spouseAge !== undefined && spouseAge < (plan.spouseRetirementAge || plan.retirementAge);
    const isAccumulation = isPrimaryAccumulation || isSpouseAccumulation;

    // Determine if we use per-account contributions or legacy flows
    const hasAccountContributions = plan.accounts.some(a => a.contributionMode && a.contributionMode !== 'none');

    if (isAccumulation && (salaryIncome > 0 || hasAccountContributions)) {
      if (hasAccountContributions) {
        // ── Per-Account Contribution Mode (new) ──
        // Phase 1: Pre-tax accounts
        for (const origAcc of plan.accounts) {
          if (!origAcc.contributionMode || origAcc.contributionMode === 'none') continue;
          let targetAcc = accountsState[origAcc.id];
          if (!targetAcc) {
            targetAcc = accountsState[`${origAcc.id}_trad`] || accountsState[`${origAcc.id}_roth`];
          }
          if (!targetAcc) continue;

          const isIra = targetAcc.type.includes('ira');
          const accOwnerStillWorking = (isMfj && isIra)
            ? isAccumulation
            : (targetAcc.owner === 'spouse' ? isSpouseAccumulation : isPrimaryAccumulation);
          if (!accOwnerStillWorking) continue;

          const cat = getAccountCategory(targetAcc.type);
          const isPreTax = cat === 'taxDeferred' || targetAcc.type === 'hsa';
          if (!isPreTax) continue;

          const owner = targetAcc.owner || 'primary';
          const salaryBase = getAccountSalaryBase(origAcc);
          const isSplit = origAcc.rothPercentage !== undefined && origAcc.rothPercentage > 0 && origAcc.rothPercentage < 100;
          const tradShare = isSplit ? (100 - origAcc.rothPercentage!) / 100 : 1;

          let requestedAlloc = 0;
          const contribVal = Number(origAcc.contributionValue || 0);
          if (origAcc.contributionMode === 'percentage' && contribVal > 0) {
            const pct = contribVal <= 1 ? contribVal * 100 : contribVal;
            requestedAlloc = salaryBase * (pct / 100) * tradShare;
          } else if (origAcc.contributionMode === 'fixed_amount' && contribVal > 0) {
            requestedAlloc = contribVal * compoundInflation * tradShare;
          } else if (origAcc.contributionMode === 'maximize') {
            if (targetAcc.type.includes('401k')) {
              const remCap = Math.max(0, getOwnerCap(owner, targetAcc.type) - (owner401kContribs[owner] || 0));
              requestedAlloc = remCap * tradShare;
            } else if (targetAcc.type === 'hsa') {
              const remCap = Math.max(0, getOwnerCap(owner, 'hsa') - totalHsaContrib);
              requestedAlloc = remCap;
            } else {
              const remCap = Math.max(0, getOwnerCap(owner, targetAcc.type) - (ownerIraContribs[owner] || 0));
              requestedAlloc = remCap * tradShare;
            }
          }

          // Enforce per-owner category limits
          let capLimit = Infinity;
          if (targetAcc.type.includes('401k')) {
            capLimit = Math.max(0, getOwnerCap(owner, targetAcc.type) - (owner401kContribs[owner] || 0));
          } else if (targetAcc.type === 'hsa') {
            capLimit = Math.max(0, getOwnerCap(owner, 'hsa') - totalHsaContrib);
          } else if (targetAcc.type.includes('ira')) {
            capLimit = Math.max(0, getOwnerCap(owner, targetAcc.type) - (ownerIraContribs[owner] || 0));
          }

          const maxSalaryAvail = Math.max(0, salaryBase - totalPreTaxContrib);
          const alloc = Math.min(maxSalaryAvail, Math.min(capLimit, requestedAlloc));
          if (alloc > 0) {
            targetAcc.balance += alloc;
            totalPreTaxContrib += alloc;
            if (targetAcc.type.includes('401k')) owner401kContribs[owner] = (owner401kContribs[owner] || 0) + alloc;
            else if (targetAcc.type.includes('ira')) ownerIraContribs[owner] = (ownerIraContribs[owner] || 0) + alloc;
            else if (targetAcc.type === 'hsa') {
              hsaPreTaxContrib += alloc;
              totalHsaContrib += alloc;
            }
            surplusSaved += alloc;

            // Company match (pre-tax employer match goes to Traditional 401(k))
            if (origAcc.companyMatchRate != null && origAcc.companyMatchLimit != null) {
              const matchLimitPct = origAcc.companyMatchLimit <= 1 ? origAcc.companyMatchLimit * 100 : origAcc.companyMatchLimit;
              const matchableContrib = Math.min(alloc, salaryBase * (matchLimitPct / 100));
              const matchAmount = matchableContrib * origAcc.companyMatchRate;
              if (matchAmount > 0) {
                const matchTarget = getMatchTarget(origAcc, targetAcc);
                matchTarget.balance += matchAmount;
                surplusSaved += matchAmount;
              }
            }
          }
        }
      } else if (salaryIncome > 0) {
        // ── Legacy Flow Waterfall Mode (backward compat) ──
        for (const flow of sortedFlows) {
          let targetAcc = accountsState[flow.targetAccountId];
          if (!targetAcc) {
            targetAcc = accountsState[`${flow.targetAccountId}_trad`] || accountsState[`${flow.targetAccountId}_roth`];
          }
          if (!targetAcc) continue;

          const isIraFlow = targetAcc.type.includes('ira');
          const accOwnerStillWorking = (isMfj && isIraFlow)
            ? isAccumulation
            : (targetAcc.owner === 'spouse' ? isSpouseAccumulation : isPrimaryAccumulation);
          if (!accOwnerStillWorking) continue;

          const isPreTax = targetAcc.type === 'traditional_401k' || targetAcc.type === 'traditional_ira' || targetAcc.type === 'hsa';
          if (!isPreTax) continue;

          const owner = targetAcc.owner || 'primary';
          const salaryBase = getFlowSalaryBase(flow, targetAcc);

          let requestedAlloc = 0;
          if (flow.ruleType === 'percentage' && flow.ruleValue) {
            const pct = flow.ruleValue <= 1 ? flow.ruleValue * 100 : flow.ruleValue;
            requestedAlloc = salaryBase * (pct / 100);
          } else if (flow.ruleType === 'fixed_amount' && flow.ruleValue) {
            requestedAlloc = flow.ruleValue * compoundInflation;
          } else if (flow.ruleType === 'save_maintain') {
            const targetBal = (flow.ruleValue || 0) * compoundInflation;
            requestedAlloc = Math.max(0, targetBal - targetAcc.balance);
          } else if (flow.ruleType === 'maximize') {
            if (targetAcc.type.includes('401k')) {
              requestedAlloc = Math.max(0, getOwnerCap(owner, targetAcc.type) - (owner401kContribs[owner] || 0));
            } else if (targetAcc.type === 'hsa') {
              requestedAlloc = Math.max(0, getOwnerCap(owner, 'hsa') - totalHsaContrib);
            } else {
              requestedAlloc = Math.max(0, getOwnerCap(owner, targetAcc.type) - (ownerIraContribs[owner] || 0));
            }
          }

          let capLimit = Infinity;
          if (targetAcc.type.includes('401k')) {
            capLimit = Math.max(0, getOwnerCap(owner, targetAcc.type) - (owner401kContribs[owner] || 0));
          } else if (targetAcc.type === 'hsa') {
            capLimit = Math.max(0, getOwnerCap(owner, 'hsa') - totalHsaContrib);
          } else if (targetAcc.type.includes('ira')) {
            capLimit = Math.max(0, getOwnerCap(owner, targetAcc.type) - (ownerIraContribs[owner] || 0));
          }

          const maxSalaryAvail = Math.max(0, salaryBase - totalPreTaxContrib);
          const alloc = Math.min(maxSalaryAvail, Math.min(capLimit, requestedAlloc));
          if (alloc > 0) {
            targetAcc.balance += alloc;
            totalPreTaxContrib += alloc;
            if (targetAcc.type.includes('401k')) owner401kContribs[owner] = (owner401kContribs[owner] || 0) + alloc;
            else if (targetAcc.type.includes('ira')) ownerIraContribs[owner] = (ownerIraContribs[owner] || 0) + alloc;
            else if (targetAcc.type === 'hsa') {
              hsaPreTaxContrib += alloc;
              totalHsaContrib += alloc;
            }
            surplusSaved += alloc;

            if (flow.matchRate != null && flow.matchLimit != null) {
              const matchableContrib = Math.min(alloc, salaryBase * (flow.matchLimit / 100));
              const matchAmount = matchableContrib * flow.matchRate;
              let matchTarget = flow.matchAccountId ? (accountsState[flow.matchAccountId] || accountsState[`${flow.matchAccountId}_trad`]) : targetAcc;
              if (matchTarget && matchAmount > 0) {
                matchTarget.balance += matchAmount;
                surplusSaved += matchAmount;
              }
            }
          }
        }
      }
    }

    // 4. Tax Estimation (MFJ & Pre-Tax Deduction Aware)
    // Federal & state ordinary income tax is reduced by total pre-tax contributions (401k, IRA, HSA)
    const taxableSalary = Math.max(0, salaryIncome - totalPreTaxContrib);
    // Under IRC Section 3121, FICA tax (Social Security & Medicare) is reduced ONLY by HSA (cafeteria plan) contributions, NOT 401k/IRA contributions
    const ficaTaxableSalary = Math.max(0, salaryIncome - hsaPreTaxContrib);

    const stdDeductionBase = isHoH
      ? parseFloat(rules.standardDeductionHoH || '22500')
      : (effectiveIsMfj
          ? parseFloat(rules.standardDeductionMfj || '30000')
          : (isMfs
              ? parseFloat(rules.standardDeductionMfs || '15000')
              : parseFloat(rules.standardDeductionSingle || rules.standardDeduction || '15000')));
    let stdDeduction = stdDeductionBase * ruleScale;  // T-2: statutory rows carry their own SD
    const age65Boost = rules.additionalStdDeduction65Plus;
    if (age65Boost) {
      if (primaryAge >= 65) {
        stdDeduction += ((effectiveIsMfj || isMfs) ? age65Boost.marriedPerPerson : age65Boost.singleOrHoH) * ruleScale;
      }
      if (effectiveIsMfj && spouseAge !== undefined && spouseAge >= 65) {
        stdDeduction += age65Boost.marriedPerPerson * ruleScale;
      }
    }

    const ficaRules = rules.ficaRules || DEFAULT_2026_RULES.ficaRules;
    // 2026 OASDI taxable maximum per SSA: $184,500 (was the 2025 cap by mistake).
    // WS-02-F09: OASDI wage base cap applies individually per earner under IRC § 3121(a)(1)
    const ssWageBase = (ficaRules.ssWageBaseCap ?? 184500) * ruleScale;  // T-2: cap tracks the selected year
    const primaryFicaSalary = Math.max(0, adjustedPrimarySalary - hsaPreTaxContrib);
    const spouseFicaSalary = Math.max(0, adjustedSpouseSalary);
    const primarySsTaxable = Math.min(primaryFicaSalary, ssWageBase);
    const spouseSsTaxable = effectiveIsMfj ? Math.min(spouseFicaSalary, ssWageBase) : 0;
    const ssFica = (primarySsTaxable + spouseSsTaxable) * (ficaRules.ssTaxRate ?? 0.062);
    const medicareFica = ficaTaxableSalary * (ficaRules.medicareTaxRate ?? 0.0145);
    const addMedicareThresh = effectiveIsMfj
      ? (ficaRules.addMedicareThresholdMfj ?? 250000)
      : (isMfs ? (ficaRules.addMedicareThresholdMfs ?? 125000) : (ficaRules.addMedicareThresholdSingle ?? 200000));
    const addMedicareFica = Math.max(0, ficaTaxableSalary - addMedicareThresh) * (ficaRules.addMedicareTaxRate ?? 0.009);
    const ficaTax = ssFica + medicareFica + addMedicareFica;

    const provisionalIncome = taxableSalary + pensionIncome + otherIncome + totalSsIncome * 0.5;
    const ssThresholds = rules.ssTaxationThresholds || DEFAULT_2026_RULES.ssTaxationThresholds;
    const ssSingleTiers = ssThresholds.single || { tier1: 25000, tier2: 34000 };
    const ssJointTiers = ssThresholds.married_joint || { tier1: 32000, tier2: 44000 };
    const ssTier1 = isMfs ? 0 : (effectiveIsMfj ? ssJointTiers.tier1 : ssSingleTiers.tier1);
    const ssTier2 = isMfs ? 0 : (effectiveIsMfj ? ssJointTiers.tier2 : ssSingleTiers.tier2);

    // WS-02-F13: Social Security Provisional Income Formula under IRC § 86 / IRS Pub 915
    let taxableSs = 0;
    if (isMfs) {
      taxableSs = Math.min(0.85 * totalSsIncome, 0.85 * provisionalIncome);
    } else if (provisionalIncome > ssTier2) {
      const tier1Amount = Math.min(0.50 * totalSsIncome, 0.50 * (ssTier2 - ssTier1));
      taxableSs = Math.min(0.85 * totalSsIncome, tier1Amount + 0.85 * (provisionalIncome - ssTier2));
    } else if (provisionalIncome > ssTier1) {
      taxableSs = Math.min(0.50 * totalSsIncome, 0.50 * (provisionalIncome - ssTier1));
    }

    const taxableOrdinaryIncome = Math.max(0, taxableSalary + pensionIncome + otherIncome + taxableSs - stdDeduction);

    let ordinaryTax = 0;
    // WS-02-F05: Single bracket multiplier when spouse is deceased (Widow's tax penalty)
    const bracketMult = effectiveIsMfj ? 2 : 1;
    const activeOrdinaryBrackets = (isHoH && rules.headOfHouseholdBrackets) ? rules.headOfHouseholdBrackets : rules.ordinaryTaxBrackets;

    for (let i = 0; i < activeOrdinaryBrackets.length; i++) {
      const b = activeOrdinaryBrackets[i];
      const thresh = b.threshold * bracketMult * ruleScale;
      if (taxableOrdinaryIncome > thresh) {
        const nextB = activeOrdinaryBrackets[i + 1];
        const nextThresh = nextB ? nextB.threshold * bracketMult * ruleScale : Infinity;
        const taxableChunk = Math.min(taxableOrdinaryIncome - thresh, nextThresh - thresh);
        ordinaryTax += taxableChunk * b.rate;
      }
    }

    let capGainsTax = 0;
    let niitTax = 0;
    let earlyPenaltyTax = 0;
    const stateTaxRate = (plan.settings?.incomeTaxModifier || 0) / 100;
    // ── L-1: graduated state table when the plan configures one; the flat
    // `incomeTaxModifier` fallback is bit-identical to the legacy behavior.
    const stateTaxCfg: StateTaxConfig = {
      stateTaxBrackets: plan.settings?.stateTaxBrackets,
      stateTaxStandardDeduction: plan.settings?.stateTaxStandardDeduction,
      stateGrossFloorRate: plan.settings?.stateGrossFloorRate,
      stateCode: plan.settings?.stateCode,
      // MFJ: double the table thresholds (state joint ≈ 2× single), same
      // convention as the federal bracketMult.
      bracketMultOverride: bracketMult,
    };
    // WS-02-F15: Pass federal AGI to prevent double-deducting federal standard deduction
    const federalAgiInitial = taxableSalary + pensionIncome + otherIncome + taxableSs;
    let stateTax = computeStateTax(
      taxableOrdinaryIncome,
      grossIncome,
      plan.settings?.incomeTaxModifier || 0,
      stateTaxCfg,
      ruleScale,
      federalAgiInitial
    );
    let taxesPaid = ficaTax + ordinaryTax + capGainsTax + stateTax;
    const initialTaxesPaid = taxesPaid;
    let effectiveTaxRate = grossIncome > 0 ? (taxesPaid / grossIncome) * 100 : 0;
    let netCashFlow = 0;

    let deficitWithdrawn = 0;
    let discretionaryDeficitWithdrawn = 0;
    let rmdMandatoryDrawdown = 0;
    let shortfall = 0;
    const accountDrawdowns: AccountDrawdownDetail[] = [];
    const drawdownsByType = { cash: 0, taxable: 0, traditional: 0, roth: 0, hsa: 0 };
    const earlyWithdrawalWarnings: string[] = [];
    const earlyPenaltyDetails: { age: number; accountId: string; accountName: string; accountType: string; amount: number; penalty: number }[] = [];
    let rothConversionAmount = 0;
    let totalTaxableGains = 0;
    let totalNonQualifiedRothEarnings = 0;
    let totalNonQualifiedHsaWithdrawals = 0;
    let remainingQualifiedHealthcare = annualHealthcareExpenses;

    // Dynamic Penalty Rules from DB
    const penaltyRules = rules.earlyPenaltyRules || DEFAULT_2026_RULES.earlyPenaltyRules;
    const ira401kPenAge = penaltyRules.ira401kPenaltyAge ?? 59.5;
    const ruleOf55PenAge = penaltyRules.ruleOf55Age ?? 55;
    const hsaPenAge = penaltyRules.hsaPenaltyAge ?? 65;
    const ira401kPenRate = penaltyRules.ira401kPenaltyRate ?? 0.10;
    const hsaPenRate = penaltyRules.hsaPenaltyRate ?? 0.20;

    // Helper: penalty-free withdrawable capacity for an account in the current simulation year
    const getPenaltyFreeCapacity = (acc: EngineAccount): number => {
      if (acc.balance <= 0) return 0;
      const accOwnerAge = acc.owner === 'spouse' && spouseAge !== undefined ? spouseAge : primaryAge;
      const accOwnerRetirementAge = acc.owner === 'spouse' && plan.spouseRetirementAge ? plan.spouseRetirementAge : plan.retirementAge;
      const cat = getAccountCategory(acc.type);
      const is401k = acc.type.includes('401k') || acc.type.includes('403b');

      if (cat === 'cash' || cat === 'taxable') {
        return acc.balance;
      }
      if (cat === 'taxDeferred') {
        const isRuleOf55 = is401k && accOwnerAge >= ruleOf55PenAge && accOwnerRetirementAge >= ruleOf55PenAge;
        return (accOwnerAge >= ira401kPenAge || isRuleOf55) ? acc.balance : 0;
      }
      if (cat === 'taxFree') {
        if (accOwnerAge >= ira401kPenAge) return acc.balance;
        const accVintages = rothConversionVintages.filter((v) => (!v.accountId || v.accountId === acc.id) && v.remaining > 0);
        const totalConvRemaining = accVintages.reduce((s, v) => s + v.remaining, 0);
        const regularBasis = Math.max(0, Math.max(0, acc.costBasis || 0) - totalConvRemaining);
        const seasonedConvBasis = accVintages
          .filter((v) => (simYear - v.year) >= 5)
          .reduce((s, v) => s + v.remaining, 0);
        return Math.min(acc.balance, regularBasis + seasonedConvBasis);
      }
      if (cat === 'hsa') {
        return accOwnerAge >= hsaPenAge ? acc.balance : Math.min(acc.balance, remainingQualifiedHealthcare);
      }
      return acc.balance;
    };

    // Helper: rank accounts in Pass-2 penalized fallback from lowest total tax+penalty cost to highest
    const getPenalizedFallbackRank = (acc: EngineAccount): number => {
      const cat = getAccountCategory(acc.type);
      if (cat === 'cash' || cat === 'taxable') return 0;
      if (cat === 'taxFree') {
        const hasUnseasoned = rothConversionVintages.some(
          (v) => (!v.accountId || v.accountId === acc.id) && v.remaining > 0 && (simYear - v.year) < 5
        );
        // Unseasoned Roth conversion basis incurs 10% penalty + 0% income tax; earnings incur 10% penalty + ordinary tax
        return hasUnseasoned ? 1 : 3;
      }
      if (cat === 'taxDeferred') return 2;
      if (cat === 'hsa') {
        const accOwnerAge = acc.owner === 'spouse' && spouseAge !== undefined ? spouseAge : primaryAge;
        return accOwnerAge < hsaPenAge ? 4 : 2;
      }
      return 5;
    };

    // Helper: check if an account has zero penalty-free capacity remaining
    const wouldIncurPenalty = (acc: EngineAccount): boolean => {
      return acc.balance > 0 && getPenaltyFreeCapacity(acc) <= 0;
    };

    // Helper for withdrawing from an account with penalty tracking
    const withdrawFromAcc = (acc: EngineAccount, amt: number, allowPenalty: boolean = true) => {
      let maxAvail = acc.balance;
      const accOwnerAge = acc.owner === 'spouse' && spouseAge !== undefined ? spouseAge : primaryAge;
      const accOwnerRetirementAge = acc.owner === 'spouse' && plan.spouseRetirementAge ? plan.spouseRetirementAge : plan.retirementAge;
      const cat = getAccountCategory(acc.type);
      const is401k = acc.type.includes('401k') || acc.type.includes('403b');

      if (!allowPenalty) {
        maxAvail = getPenaltyFreeCapacity(acc);
      }

      const actual = Math.min(maxAvail, amt);
      if (actual <= 0) return 0;

      // Early Withdrawal Penalty check for Traditional accounts before ira401kPenAge
      if (cat === 'taxDeferred') {
        const isRuleOf55 = is401k && accOwnerAge >= ruleOf55PenAge && accOwnerRetirementAge >= ruleOf55PenAge;
        if (accOwnerAge < ira401kPenAge && !isRuleOf55) {
          const penalty = actual * ira401kPenRate;
          earlyPenaltyTax += penalty;
          earlyWithdrawalWarnings.push(
            `Age ${accOwnerAge}: Withdrawal of $${Math.round(actual).toLocaleString()} from ${acc.name} incurred a ${(ira401kPenRate * 100).toFixed(0)}% early withdrawal penalty ($${Math.round(penalty).toLocaleString()}).`
          );
          earlyPenaltyDetails.push({ age: accOwnerAge, accountId: acc.id, accountName: acc.name, accountType: acc.type, amount: actual, penalty });
        }
      }

      // Roth IRA / Roth 401(k) Ordering Rules (IRC § 408A) — WS-02-F04
      if (cat === 'taxFree' && accOwnerAge < ira401kPenAge) {
        const currentBasis = Math.max(0, acc.costBasis || 0);
        const accVintages = rothConversionVintages.filter((v) => !v.accountId || v.accountId === acc.id);
        const totalConvRemaining = accVintages.reduce((s, v) => s + v.remaining, 0);
        const regularBasis = Math.max(0, currentBasis - totalConvRemaining);

        let remDraw = actual;
        // 1. Regular contributions drawn first (tax-free, penalty-free)
        const fromRegBasis = Math.min(remDraw, regularBasis);
        remDraw -= fromRegBasis;

        // 2. Conversion basis drawn second (FIFO order)
        if (remDraw > 0 && totalConvRemaining > 0) {
          for (const vintage of accVintages) {
            if (remDraw <= 0 || vintage.remaining <= 0) continue;
            const take = Math.min(remDraw, vintage.remaining);
            vintage.remaining -= take;
            remDraw -= take;
            // 5-year seasoning rule: penalty-free if >= 5 years since conversion
            const isSeasoned = (simYear - vintage.year) >= 5;
            if (!isSeasoned) {
              const penalty = take * ira401kPenRate;
              earlyPenaltyTax += penalty;
              earlyWithdrawalWarnings.push(
                `Age ${accOwnerAge}: Unseasoned Roth conversion withdrawal of $${Math.round(take).toLocaleString()} from ${acc.name} incurred a ${(ira401kPenRate * 100).toFixed(0)}% early penalty ($${Math.round(penalty).toLocaleString()}).`
              );
              earlyPenaltyDetails.push({ age: accOwnerAge, accountId: acc.id, accountName: acc.name, accountType: acc.type, amount: take, penalty });
            }
          }
        }

        // 3. Earnings drawn last (subject to ordinary income tax + 10% penalty)
        if (remDraw > 0) {
          const earningsWithdrawn = remDraw;
          const penalty = earningsWithdrawn * ira401kPenRate;
          earlyPenaltyTax += penalty;
          totalNonQualifiedRothEarnings += earningsWithdrawn;
          earlyWithdrawalWarnings.push(
            `Age ${accOwnerAge}: Non-qualified Roth earnings withdrawal of $${Math.round(earningsWithdrawn).toLocaleString()} from ${acc.name} incurred a ${(ira401kPenRate * 100).toFixed(0)}% early penalty ($${Math.round(penalty).toLocaleString()}).`
          );
          earlyPenaltyDetails.push({ age: accOwnerAge, accountId: acc.id, accountName: acc.name, accountType: acc.type, amount: earningsWithdrawn, penalty });
        }

        acc.costBasis = Math.max(0, currentBasis - actual);
      } else if (acc.costBasis && acc.costBasis > 0) {
        acc.costBasis = Math.max(0, acc.costBasis - actual);
      }

      // Penalty and tax for non-medical HSA withdrawals before hsaPenAge — WS-02-F07
      if (cat === 'hsa') {
        const qualifiedHsaAmount = Math.min(actual, remainingQualifiedHealthcare);
        remainingQualifiedHealthcare -= qualifiedHsaAmount;
        const nonQualifiedHsaAmount = actual - qualifiedHsaAmount;

        if (nonQualifiedHsaAmount > 0) {
          totalNonQualifiedHsaWithdrawals += nonQualifiedHsaAmount;
          if (accOwnerAge < hsaPenAge) {
            const penalty = nonQualifiedHsaAmount * hsaPenRate;
            earlyPenaltyTax += penalty;
            earlyWithdrawalWarnings.push(
              `Age ${accOwnerAge}: Non-qualified withdrawal of $${Math.round(nonQualifiedHsaAmount).toLocaleString()} from HSA incurred a ${(hsaPenRate * 100).toFixed(0)}% early penalty ($${Math.round(penalty).toLocaleString()}).`
            );
            earlyPenaltyDetails.push({ age: accOwnerAge, accountId: acc.id, accountName: acc.name, accountType: acc.type, amount: nonQualifiedHsaAmount, penalty });
          }
        }
      }

      // Track capital gains for taxable account withdrawals
      if (cat === 'taxable' && acc.balance > 0) {
        const costBasis = Math.max(0, acc.costBasis || 0);
        const gainRatio = Math.max(0, (acc.balance - costBasis) / acc.balance);
        totalTaxableGains += actual * gainRatio;
        acc.costBasis = Math.max(0, costBasis * (1 - actual / acc.balance));
      }

      acc.balance -= actual;
      accountDrawdowns.push({
        accountId: acc.id,
        accountName: acc.name,
        accountType: acc.type,
        amount: actual,
      });
      if (acc.type === 'cash') drawdownsByType.cash += actual;
      else if (cat === 'taxable') drawdownsByType.taxable += actual;
      else if (acc.type === 'traditional_ira' || acc.type === 'traditional_401k' || cat === 'taxDeferred') drawdownsByType.traditional += actual;
      else if (acc.type === 'roth_ira' || acc.type === 'roth_401k' || cat === 'taxFree') drawdownsByType.roth += actual;
      else if (acc.type === 'hsa' || cat === 'hsa') drawdownsByType.hsa += actual;
      return actual;
    };

    // 5. Post-Tax Savings Routing (Accumulation) or Deficit Drawdown & RMD Sweep (Retirement)
    const isRetired = primaryAge >= plan.retirementAge;

    if (isAccumulation) {
      // ── Accumulation Phase ──
      // During accumulation, expenses are not evaluated against portfolio balances to trigger drawdowns.
      // Net take-home cash flow available from earned income (gross salary/income after pre-tax savings and taxes):
      const availableSurplus = Math.max(0, grossIncome - totalPreTaxContrib - taxesPaid);
      let surplus = availableSurplus;

      if (hasAccountContributions) {
        // ── Per-Account Contribution Mode: Post-tax accounts ──
        for (const origAcc of plan.accounts) {
          if (surplus <= 0) break;
          if (!origAcc.contributionMode || origAcc.contributionMode === 'none') {
            continue;
          }

          let targetAcc = accountsState[origAcc.id];
          if (!targetAcc) {
            targetAcc = accountsState[`${origAcc.id}_roth`] || accountsState[`${origAcc.id}_trad`];
          }
          if (!targetAcc) continue;

          const isIra = targetAcc.type.includes('ira');
          const accOwnerStillWorking = (isMfj && isIra)
            ? isAccumulation
            : (targetAcc.owner === 'spouse' ? isSpouseAccumulation : isPrimaryAccumulation);
          if (!accOwnerStillWorking) continue;

          const cat = getAccountCategory(targetAcc.type);
          const isPreTax = cat === 'taxDeferred' || targetAcc.type === 'hsa';
          if (isPreTax) continue; // Already handled in Phase 1

          const owner = targetAcc.owner || 'primary';
          const salaryBase = getAccountSalaryBase(origAcc);
          const isSplit = origAcc.rothPercentage !== undefined && origAcc.rothPercentage > 0 && origAcc.rothPercentage < 100;
          const rothShare = isSplit ? origAcc.rothPercentage! / 100 : 1;

          let requestedAlloc = 0;
          const contribVal = Number(origAcc.contributionValue || 0);
          if (origAcc.contributionMode === 'percentage' && contribVal > 0) {
            const pct = contribVal <= 1 ? contribVal * 100 : contribVal;
            requestedAlloc = salaryBase * (pct / 100) * rothShare;
          } else if (origAcc.contributionMode === 'fixed_amount' && contribVal > 0) {
            requestedAlloc = contribVal * compoundInflation * rothShare;
          } else if (origAcc.contributionMode === 'maximize') {
            if (targetAcc.type.includes('401k')) {
              requestedAlloc = Math.max(0, getOwnerCap(owner, targetAcc.type) - (owner401kContribs[owner] || 0));
            } else if (targetAcc.type.includes('ira')) {
              requestedAlloc = Math.max(0, getOwnerCap(owner, targetAcc.type) - (ownerIraContribs[owner] || 0));
            } else {
              requestedAlloc = surplus;
            }
          } else {
            continue;
          }

          let capLimit = surplus;
          if (targetAcc.type.includes('401k')) {
            capLimit = Math.min(surplus, Math.max(0, getOwnerCap(owner, targetAcc.type) - (owner401kContribs[owner] || 0)));
          } else if (targetAcc.type.includes('ira')) {
            capLimit = Math.min(surplus, Math.max(0, getOwnerCap(owner, targetAcc.type) - (ownerIraContribs[owner] || 0)));
          }

          const alloc = Math.min(surplus, Math.min(capLimit, requestedAlloc));
          if (alloc > 0) {
            targetAcc.balance += alloc;
            if (targetAcc.type.includes('401k')) owner401kContribs[owner] = (owner401kContribs[owner] || 0) + alloc;
            else if (targetAcc.type.includes('ira')) ownerIraContribs[owner] = (ownerIraContribs[owner] || 0) + alloc;

            if (cat === 'taxable' || cat === 'taxFree') {
              targetAcc.costBasis = (targetAcc.costBasis || 0) + alloc;
            }
            surplus -= alloc;
            surplusSaved += alloc;

            if (origAcc.companyMatchRate != null && origAcc.companyMatchLimit != null) {
              const matchLimitPct = origAcc.companyMatchLimit <= 1 ? origAcc.companyMatchLimit * 100 : origAcc.companyMatchLimit;
              const matchableContrib = Math.min(alloc, salaryBase * (matchLimitPct / 100));
              const matchAmount = matchableContrib * origAcc.companyMatchRate;
              if (matchAmount > 0) {
                const matchTarget = getMatchTarget(origAcc, targetAcc);
                matchTarget.balance += matchAmount;
                const targetCat = getAccountCategory(matchTarget.type);
                if (targetCat === 'taxable' || targetCat === 'taxFree') {
                  matchTarget.costBasis = (matchTarget.costBasis || 0) + matchAmount;
                }
                surplusSaved += matchAmount;
              }
            }
          }
        }
        // Note: In accumulation phase, no surplus sweep occurs. Only defined plan details contributions are funded.
      } else {
        // ── Legacy Flow Waterfall Mode (backward compat): Post-tax ──
        for (const flow of sortedFlows) {
          if (surplus <= 0) break;
          if (flow.ruleType === 'save_leftover') continue; // No surplus sweep in accumulation
          let targetAcc = accountsState[flow.targetAccountId];
          if (!targetAcc) {
            targetAcc = accountsState[`${flow.targetAccountId}_roth`] || accountsState[`${flow.targetAccountId}_trad`];
          }
          if (!targetAcc) continue;

          const isIraFlow = targetAcc.type.includes('ira');
          const accOwnerStillWorking = (isMfj && isIraFlow)
            ? isAccumulation
            : (targetAcc.owner === 'spouse' ? isSpouseAccumulation : isPrimaryAccumulation);
          if (!accOwnerStillWorking) continue;

          const isPreTax = targetAcc.type === 'traditional_401k' || targetAcc.type === 'traditional_ira' || targetAcc.type === 'hsa';
          if (isPreTax) continue;

          const owner = targetAcc.owner || 'primary';
          const salaryBase = getFlowSalaryBase(flow, targetAcc);
          let requestedAlloc = 0;
          if (flow.ruleType === 'percentage' && flow.ruleValue) {
            requestedAlloc = salaryBase * (flow.ruleValue / 100);
          } else if (flow.ruleType === 'fixed_amount' && flow.ruleValue) {
            requestedAlloc = flow.ruleValue * compoundInflation;
          } else if (flow.ruleType === 'save_maintain') {
            const targetBal = (flow.ruleValue || 0) * compoundInflation;
            requestedAlloc = Math.max(0, targetBal - targetAcc.balance);
          } else if (flow.ruleType === 'maximize') {
            if (targetAcc.type.includes('401k')) {
              requestedAlloc = Math.max(0, getOwnerCap(owner, targetAcc.type) - (owner401kContribs[owner] || 0));
            } else if (targetAcc.type.includes('ira')) {
              requestedAlloc = Math.max(0, getOwnerCap(owner, targetAcc.type) - (ownerIraContribs[owner] || 0));
            } else {
              requestedAlloc = surplus;
            }
          }

          let capLimit = surplus;
          if (targetAcc.type.includes('401k')) {
            capLimit = Math.min(surplus, Math.max(0, getOwnerCap(owner, targetAcc.type) - (owner401kContribs[owner] || 0)));
          } else if (targetAcc.type.includes('ira')) {
            capLimit = Math.min(surplus, Math.max(0, getOwnerCap(owner, targetAcc.type) - (ownerIraContribs[owner] || 0)));
          }

          const alloc = Math.min(surplus, Math.min(capLimit, requestedAlloc));
          if (alloc > 0) {
            targetAcc.balance += alloc;
            if (targetAcc.type.includes('401k')) owner401kContribs[owner] = (owner401kContribs[owner] || 0) + alloc;
            else if (targetAcc.type.includes('ira')) ownerIraContribs[owner] = (ownerIraContribs[owner] || 0) + alloc;

            const targetCat = getAccountCategory(targetAcc.type);
            if (targetCat === 'taxable' || targetCat === 'taxFree') {
              targetAcc.costBasis = (targetCat === 'taxable' || targetCat === 'taxFree') ? ((targetAcc.costBasis || 0) + alloc) : targetAcc.costBasis;
            }
            surplus -= alloc;
            surplusSaved += alloc;
          }
        }
      }

      netCashFlow = surplusSaved;
    } else {
      // ── Distribution / Retirement Phase ──
      // 1. Evaluate baseline retirement cash flow (earned income, pensions, SS vs expenses & taxes)
      netCashFlow = grossIncome - totalExpenses - taxesPaid;
      const baselineDeficit = netCashFlow < 0 ? Math.abs(netCashFlow) : 0;
      const baselineSurplus = netCashFlow > 0 ? netCashFlow : 0;

      // 2. RMD Enforcement (Required Minimum Distributions — SECURE Act 2.0)
      const rmdOwners: Array<{ owner: string; age: number; rmdAge: number }> = [
        { owner: 'primary', age: primaryAge, rmdAge: rmdStartAge },
      ];
      if (effectiveIsMfj && spouseAge !== undefined && !isSpouseDeceased) {
        const spouseBirthYear = plan.spouseBirthYear || (simYear - spouseAge);
        const spouseRmdStartAge = getRmdStartAge(spouseBirthYear);
        rmdOwners.push({ owner: 'spouse', age: spouseAge, rmdAge: spouseRmdStartAge });
      }

      let totalRmdWithdrawnThisYear = 0;

      for (const o of rmdOwners) {
        if (o.age >= o.rmdAge) {
          const tradAccsForOwner = Object.values(accountsState).filter(
            (a) =>
              (a.owner === o.owner || (!a.owner && o.owner === 'primary')) &&
              (a.type === 'traditional_ira' || a.type === 'traditional_401k' || a.type.includes('traditional') || getAccountCategory(a.type) === 'taxDeferred') &&
              a.balance > 0
          );
          const currentTradBalance = tradAccsForOwner.reduce((s, a) => s + a.balance, 0);

          if (currentTradBalance > 0) {
            // WS-02-F02: Fallback to 29.1 for ages < 70, otherwise age 120 divisor
            const divisor = IRS_UNIFORM_LIFETIME_TABLE[o.age] || (o.age < 70 ? 29.1 : (IRS_UNIFORM_LIFETIME_TABLE[120] || 2.0));
            const totalRmdRequired = currentTradBalance / divisor;
            rmdMandatoryDrawdown += totalRmdRequired;

            let remRmd = totalRmdRequired;
            for (const acc of tradAccsForOwner) {
              if (remRmd <= 0) break;
              const accShare = (acc.balance / currentTradBalance) * totalRmdRequired;
              const actual = Math.min(acc.balance, Math.min(remRmd, accShare));
              if (actual > 0) {
                acc.balance -= actual;
                remRmd -= actual;
                totalRmdWithdrawnThisYear += actual;
                drawdownsByType.traditional += actual;
                accountDrawdowns.push({
                  accountId: acc.id,
                  accountName: acc.name,
                  accountType: acc.type,
                  amount: actual,
                });
              }
            }
          }
        }
      }

      // 3. RMDs offset the retirement expense deficit first
      let rmdExcess = 0;
      let remainingDeficit = 0;

      if (baselineDeficit > 0) {
        if (totalRmdWithdrawnThisYear >= baselineDeficit) {
          // RMD completely covers the living expenses & baseline taxes deficit
          deficitWithdrawn = baselineDeficit;
          discretionaryDeficitWithdrawn = 0;
          rmdExcess = totalRmdWithdrawnThisYear - baselineDeficit;
          remainingDeficit = 0;
        } else {
          // RMD partially covers the expense deficit; remainder drawn via withdrawal strategy
          deficitWithdrawn = totalRmdWithdrawnThisYear;
          rmdExcess = 0;
          remainingDeficit = baselineDeficit - totalRmdWithdrawnThisYear;
        }
      } else {
        // No expense deficit (income >= expenses); entire RMD is excess above expenses
        deficitWithdrawn = 0;
        discretionaryDeficitWithdrawn = 0;
        rmdExcess = totalRmdWithdrawnThisYear;
        remainingDeficit = 0;
      }

      // 4. Discretionary Drawdown for any remaining expense deficit
      if (remainingDeficit > 0) {
        let deficit = remainingDeficit;
        const allowPenalty = plan.settings?.allowPenaltyWithdrawals !== false;
        const method = plan.withdrawalMethod || plan.settings?.withdrawalMethod || 'textbook';

        if (method === 'proportional') {
          // Pass 1: Draw proportionally using exact penalty-free capacity (includes Roth principal, seasoned conversions, qualified HSA, Rule of 55)
          const safeEntries = Object.values(accountsState)
            .map((acc) => ({ acc, cap: getPenaltyFreeCapacity(acc) }))
            .filter((entry) => entry.cap > 0);
          const totalSafeCap = safeEntries.reduce((s, e) => s + e.cap, 0);

          let remDeficit = deficit;

          if (totalSafeCap > 0) {
            for (const { acc, cap } of safeEntries) {
              if (remDeficit <= 0) break;
              const propShare = (cap / totalSafeCap) * deficit;
              const w = withdrawFromAcc(acc, propShare, false);
              remDeficit -= w;
            }
            for (const { acc } of safeEntries) {
              if (remDeficit <= 0) break;
              const w = withdrawFromAcc(acc, remDeficit, false);
              remDeficit -= w;
            }
          }

          // Pass 2: Proportional fallback across remaining penalized accounts only if allowed and needed
          if (remDeficit > 0 && allowPenalty) {
            const penaltyAccs = Object.values(accountsState).filter((a) => a.balance > 0);
            const totalPenaltyBal = penaltyAccs.reduce((s, a) => s + a.balance, 0);
            if (totalPenaltyBal > 0) {
              const remBeforePass2 = remDeficit;
              for (const acc of penaltyAccs) {
                if (remDeficit <= 0) break;
                const propShare = (acc.balance / totalPenaltyBal) * remBeforePass2;
                const w = withdrawFromAcc(acc, propShare, true);
                remDeficit -= w;
              }
              for (const acc of penaltyAccs) {
                if (remDeficit <= 0) break;
                const w = withdrawFromAcc(acc, remDeficit, true);
                remDeficit -= w;
              }
            }
          }

          if (remDeficit > 0) shortfall = remDeficit;
          discretionaryDeficitWithdrawn = deficit - remDeficit;
          deficitWithdrawn += discretionaryDeficitWithdrawn;
        } else if (method === 'tax_optimized') {
          const ordBrackets = rules.ordinaryTaxBrackets || [];
          const ceilingSetting = plan.settings?.rothConversionTargetCeiling || 'top_of_12';
          let targetCeilingRate = 0.12;
          if (ceilingSetting === 'top_of_10') targetCeilingRate = 0.10;
          else if (ceilingSetting === 'top_of_12') targetCeilingRate = 0.12;
          else if (ceilingSetting === 'top_of_22') targetCeilingRate = 0.22;
          else if (ceilingSetting === 'top_of_24') targetCeilingRate = 0.24;
          else if (ceilingSetting === 'top_of_32') targetCeilingRate = 0.32;

          const targetBracketIdx = ordBrackets.findIndex((b: any) => Math.abs(b.rate - targetCeilingRate) < 0.01);
          const nextBracketObj = targetBracketIdx >= 0 ? ordBrackets[targetBracketIdx + 1] : undefined;
          const targetLimit = (nextBracketObj ? nextBracketObj.threshold : (targetCeilingRate === 0.10 ? 12400 : 48475)) * bracketMult * ruleScale;
          const currentTaxable = taxableOrdinaryIncome + drawdownsByType.traditional;
          let bracketRoom = Math.max(0, targetLimit - currentTaxable);

          if (plan.settings?.avoidIrmaaCliffs && primaryAge >= 63) {
            const preDrawProvInc = taxableSalary + pensionIncome + otherIncome + drawdownsByType.traditional + totalTaxableGains + totalSsIncome * 0.5;
            let preDrawTaxableSs = 0;
            if (isMfs) {
              preDrawTaxableSs = Math.min(0.85 * totalSsIncome, 0.85 * preDrawProvInc);
            } else if (preDrawProvInc > ssTier2) {
              preDrawTaxableSs = Math.min(0.85 * totalSsIncome, 0.50 * (ssTier2 - ssTier1) + 0.85 * (preDrawProvInc - ssTier2));
            } else if (preDrawProvInc > ssTier1) {
              preDrawTaxableSs = Math.min(0.50 * totalSsIncome, 0.50 * (preDrawProvInc - ssTier1));
            }
            const preDrawMagi = salaryIncome + pensionIncome + preDrawTaxableSs + otherIncome + drawdownsByType.traditional + totalTaxableGains;
            const irmaaGuardList = rules.irmaaThresholds || [];
            for (let idx = 1; idx < irmaaGuardList.length; idx++) {
              const tierObj = irmaaGuardList[idx];
              const irmaaLimit = (effectiveIsMfj ? tierObj.magiJoint : tierObj.magiSingle) * ruleScale;
              if (irmaaLimit > 0 && preDrawMagi < irmaaLimit) {
                bracketRoom = Math.min(bracketRoom, Math.max(0, irmaaLimit - preDrawMagi - 1000));
                break;
              }
            }
          }

          // Step A: Fill low ordinary brackets strictly from penalty-free Traditional accounts (never trigger 10% early penalty voluntarily)
          const penaltyFreeTradAccs = Object.values(accountsState).filter(
            (a) => getAccountCategory(a.type) === 'taxDeferred' && getPenaltyFreeCapacity(a) > 0
          );

          let drawnSoFar = 0;
          if (bracketRoom > 0 && deficit > 0 && penaltyFreeTradAccs.length > 0) {
            let tradNeeded = Math.min(deficit, bracketRoom);
            for (const acc of penaltyFreeTradAccs) {
              if (tradNeeded <= 0) break;
              const w = withdrawFromAcc(acc, tradNeeded, false);
              tradNeeded -= w;
              deficit -= w;
              drawnSoFar += w;
            }
          }

          // Step B (Pass 1): Cover remaining deficit strictly from penalty-free capacities first
          if (deficit > 0) {
            const categoryPriority: Record<string, number> = primaryAge < ira401kPenAge
              ? { cash: 1, taxable: 2, hsa: 3, taxFree: 4, taxDeferred: 5 }
              : { cash: 1, taxable: 2, taxFree: 3, hsa: 4, taxDeferred: 5 };
            const penaltyFreeAccs = Object.values(accountsState)
              .filter((a) => getPenaltyFreeCapacity(a) > 0)
              .sort((a, b) => (categoryPriority[getAccountCategory(a.type)] || 99) - (categoryPriority[getAccountCategory(b.type)] || 99));
            for (const acc of penaltyFreeAccs) {
              if (deficit <= 0) break;
              const w = withdrawFromAcc(acc, deficit, false);
              deficit -= w;
              drawnSoFar += w;
            }
          }

          // Step C (Pass 2): Penalized fallback ordered from lowest tax+penalty cost (unseasoned Roth basis -> Trad -> Roth earnings -> non-qual HSA)
          if (deficit > 0 && allowPenalty) {
            const penalizedAccs = Object.values(accountsState)
              .filter((a) => a.balance > 0)
              .sort((a, b) => getPenalizedFallbackRank(a) - getPenalizedFallbackRank(b));
            for (const acc of penalizedAccs) {
              if (deficit <= 0) break;
              const w = withdrawFromAcc(acc, deficit, true);
              deficit -= w;
              drawnSoFar += w;
            }
          }
          if (deficit > 0) shortfall = deficit;
          discretionaryDeficitWithdrawn = drawnSoFar;
          deficitWithdrawn += discretionaryDeficitWithdrawn;
        } else if (method === 'custom_order' && plan.customWithdrawalOrder?.length) {
          const orderedAccounts = plan.customWithdrawalOrder.flatMap((id) => [
            accountsState[id],
            accountsState[`${id}_trad`],
            accountsState[`${id}_roth`],
          ]).filter((a): a is EngineAccount => Boolean(a));
          let drawnSoFar = 0;
          for (const acc of orderedAccounts) {
            if (deficit <= 0) break;
            if (acc.balance <= 0) continue;
            const w = withdrawFromAcc(acc, deficit, allowPenalty);
            deficit -= w;
            drawnSoFar += w;
          }
          if (deficit > 0) shortfall = deficit;
          discretionaryDeficitWithdrawn = drawnSoFar;
          deficitWithdrawn += discretionaryDeficitWithdrawn;
        } else {
          // Two-pass penalty-aware sequencing for Textbook and Tax-Deferred First
          const categoryOrder: Record<string, number> =
            method === 'tax_deferred_first'
              ? { cash: 1, taxDeferred: 2, taxable: 3, taxFree: 4, hsa: 5 }
              : { cash: 1, taxable: 2, taxDeferred: 3, taxFree: 4, hsa: 5 };
          const orderedAccounts = Object.values(accountsState)
            .sort((a, b) => (categoryOrder[getAccountCategory(a.type)] ?? 9) - (categoryOrder[getAccountCategory(b.type)] ?? 9));
          let drawnSoFar = 0;

          // Pass 1: Exhaust all penalty-free sources in the chosen strategy order (before age 59.5, draws Roth basis & qualified HSA before penalized Traditional)
          for (const acc of orderedAccounts) {
            if (deficit <= 0) break;
            if (getPenaltyFreeCapacity(acc) <= 0) continue;
            const w = withdrawFromAcc(acc, deficit, false);
            deficit -= w;
            drawnSoFar += w;
          }

          // Pass 2: Fall back to penalized sources only if deficit remains and allowPenalty is true, sorted by lowest total tax+penalty cost
          if (deficit > 0 && allowPenalty) {
            const penalizedFallback = Object.values(accountsState)
              .filter((a) => a.balance > 0)
              .sort((a, b) => getPenalizedFallbackRank(a) - getPenalizedFallbackRank(b));
            for (const acc of penalizedFallback) {
              if (deficit <= 0) break;
              const w = withdrawFromAcc(acc, deficit, true);
              deficit -= w;
              drawnSoFar += w;
            }
          }

          if (deficit > 0) shortfall = deficit;
          discretionaryDeficitWithdrawn = drawnSoFar;
          deficitWithdrawn += discretionaryDeficitWithdrawn;
        }
      }

      // 5. Sweep RMDs above expenses (and baseline non-RMD surplus) into the specified account
      const totalRetirementSurplusToSweep = rmdExcess + baselineSurplus;
      if (totalRetirementSurplusToSweep > 0) {
        const surplusAcc = plan.accounts.find(a => a.isSurplusDestination);
        let destAcc = surplusAcc ? (accountsState[surplusAcc.id] || accountsState[`${surplusAcc.id}_roth`] || accountsState[`${surplusAcc.id}_trad`]) : null;
        if (!destAcc) {
          destAcc = Object.values(accountsState).find(a => (a.owner === 'primary' || a.owner === 'joint' || !a.owner) && a.type === 'cash')
            || Object.values(accountsState).find(a => (a.owner === 'primary' || a.owner === 'joint' || !a.owner) && (getAccountCategory(a.type) === 'taxable' || a.type === 'cash'))
            || Object.values(accountsState).find(a => a.type === 'cash' || getAccountCategory(a.type) === 'taxable');
        }
        if (!destAcc) {
          const newCashId = 'retirement_rmd_sweep_target';
          accountsState[newCashId] = {
            id: newCashId,
            name: 'Cash / Taxable Savings',
            type: 'cash',
            owner: 'primary',
            balance: 0,
            costBasis: 0,
            expectedGrowthRate: 2.0,
            dividendYield: 0,
            reinvestDividends: true,
            qualifiedDividendRatio: 1.0,
          };
          destAcc = accountsState[newCashId];
        }

        destAcc.balance += totalRetirementSurplusToSweep;
        const destCat = getAccountCategory(destAcc.type);
        if (destCat === 'taxable' || destCat === 'taxFree') {
          destAcc.costBasis = (destCat === 'taxable' || destCat === 'taxFree') ? ((destAcc.costBasis || 0) + totalRetirementSurplusToSweep) : destAcc.costBasis;
        }
        surplusSaved += totalRetirementSurplusToSweep;
      }
    }

    // 5b. Roth Conversion Ladder Engine (Retired, before RMD age)
    let rothBracketHeadroom = 0;
    if (plan.settings?.enableRothConversions && isRetired && primaryAge < rmdStartAge) {
      const ceilingSetting = plan.settings.rothConversionTargetCeiling || 'top_of_12';
      let convHeadroom = 0;

      // Calculate dynamic pre-conversion provisional income & taxable Social Security under IRS Pub 915
      const preConvProvInc = taxableSalary + pensionIncome + otherIncome + drawdownsByType.traditional + totalTaxableGains + totalSsIncome * 0.5;
      let preConvTaxableSs = 0;
      if (isMfs) {
        preConvTaxableSs = Math.min(0.85 * totalSsIncome, 0.85 * preConvProvInc);
      } else if (preConvProvInc > ssTier2) {
        preConvTaxableSs = Math.min(0.85 * totalSsIncome, 0.50 * (ssTier2 - ssTier1) + 0.85 * (preConvProvInc - ssTier2));
      } else if (preConvProvInc > ssTier1) {
        preConvTaxableSs = Math.min(0.50 * totalSsIncome, 0.50 * (preConvProvInc - ssTier1));
      }
      const preConvMagi = salaryIncome + pensionIncome + preConvTaxableSs + otherIncome + drawdownsByType.traditional + totalTaxableGains;

      if (ceilingSetting === 'irmaa_tier1') {
        const irmaaList = rules.irmaaThresholds || [];
        if (irmaaList.length > 1) {
          const tier1 = irmaaList[1];
          const baseIrmaaLimit = isMfj ? tier1.magiJoint : tier1.magiSingle;
          const irmaaLimit = baseIrmaaLimit * ruleScale;  // T-2
          convHeadroom = Math.max(0, irmaaLimit - preConvMagi - 1000);
        }
      } else {
        let targetCeilingRate = 0.12;
        if (ceilingSetting === 'top_of_10') targetCeilingRate = 0.10;
        else if (ceilingSetting === 'top_of_12') targetCeilingRate = 0.12;
        else if (ceilingSetting === 'top_of_22') targetCeilingRate = 0.22;
        else if (ceilingSetting === 'top_of_24') targetCeilingRate = 0.24;
        else if (ceilingSetting === 'top_of_32') targetCeilingRate = 0.32;

        const targetBracketIdx = rules.ordinaryTaxBrackets.findIndex((b: any) => Math.abs(b.rate - targetCeilingRate) < 0.01);
        const nextBracketObj = rules.ordinaryTaxBrackets[targetBracketIdx + 1];
        const targetCeilingDollars = (nextBracketObj ? nextBracketObj.threshold : 47150) * bracketMult * ruleScale;

        const currentTaxable = taxableOrdinaryIncome + drawdownsByType.traditional;
        convHeadroom = Math.max(0, targetCeilingDollars - currentTaxable);
      }

      if (ceilingSetting !== 'irmaa_tier1' && plan.settings.avoidIrmaaCliffs && primaryAge >= 63) {
        const irmaaGuardList = rules.irmaaThresholds || [];
        for (let idx = 1; idx < irmaaGuardList.length; idx++) {
          const tierObj = irmaaGuardList[idx];
          const baseIrmaaLimit = isMfj ? tierObj.magiJoint : tierObj.magiSingle;
          const irmaaLimit = baseIrmaaLimit * ruleScale;  // T-2
          if (irmaaLimit > 0 && preConvMagi < irmaaLimit) {
            convHeadroom = Math.min(convHeadroom, Math.max(0, irmaaLimit - preConvMagi - 1000));
            break;
          }
        }
      }

      rothBracketHeadroom = convHeadroom;

      if (convHeadroom > 500) {
        const ownersToConvert = ['primary'];
        if (effectiveIsMfj && spouseAge !== undefined) ownersToConvert.push('spouse');

        const ownersWithTrad = ownersToConvert.filter((owner) =>
          Object.values(accountsState).some(
            (a) =>
              (a.owner === owner || (!a.owner && owner === 'primary')) &&
              getAccountCategory(a.type) === 'taxDeferred' &&
              a.balance > 0
          )
        );

        if (ownersWithTrad.length > 0) {
          let remainingHeadroom = convHeadroom;
          // Pass 1 allocates balanced headroom across owners holding Traditional funds; Pass 2 sweeps leftover if one owner depletes
          for (let pass = 0; pass < 2 && remainingHeadroom > 1; pass++) {
            const perOwnerCap = pass === 0 ? remainingHeadroom / ownersWithTrad.length : remainingHeadroom;
            for (const owner of ownersWithTrad) {
              if (remainingHeadroom <= 0) break;
              const tradAccs = Object.values(accountsState).filter(
                (a) =>
                  (a.owner === owner || (!a.owner && owner === 'primary')) &&
                  getAccountCategory(a.type) === 'taxDeferred' &&
                  a.balance > 0
              );
              if (tradAccs.length === 0) continue;

              let rothAcc = Object.values(accountsState).find(
                (a) =>
                  (a.owner === owner || (!a.owner && owner === 'primary')) &&
                  getAccountCategory(a.type) === 'taxFree'
              );

              if (!rothAcc) {
                const newRothId = `roth_conversion_target_acc_${owner}`;
                accountsState[newRothId] = {
                  id: newRothId,
                  name: `${owner === 'spouse' ? (plan.spouseName || 'Spouse') : 'Primary'} Roth IRA (Conversion Target)`,
                  type: 'roth_ira',
                  owner: owner,
                  balance: 0,
                  costBasis: 0,
                  expectedGrowthRate: tradAccs[0].expectedGrowthRate ?? 5.5,
                  dividendYield: tradAccs[0].dividendYield ?? 1.5,
                  reinvestDividends: true,
                  qualifiedDividendRatio: 1.0,
                };
                rothAcc = accountsState[newRothId];
              }

              let remRoom = Math.min(remainingHeadroom, perOwnerCap);
              for (const tradAcc of tradAccs) {
                if (remRoom <= 0) break;
                const convAmt = Math.min(tradAcc.balance, remRoom);
                if (convAmt > 0) {
                  tradAcc.balance -= convAmt;
                  rothAcc.balance += convAmt;
                  // Converted dollars add to Roth conversion basis and a per-account 5-year seasoning vintage (IRC § 408A)
                  rothAcc.costBasis = (rothAcc.costBasis || 0) + convAmt;
                  rothConversionVintages.push({
                    year: simYear,
                    amount: convAmt,
                    remaining: convAmt,
                    accountId: rothAcc.id,
                  });
                  remRoom -= convAmt;
                  remainingHeadroom -= convAmt;
                  rothConversionAmount += convAmt;
                }
              }
            }
          }
        }
      }
    }

    // 5c. Tax Reconciliation — ordinary tax, capital gains tax, and 3.8% NIIT tax
    let finalTaxableOrdinary = taxableOrdinaryIncome;
    const hsaOrdinaryIncome = totalNonQualifiedHsaWithdrawals;
    const additionalOrdinaryIncome = drawdownsByType.traditional + rothConversionAmount + totalNonQualifiedRothEarnings + hsaOrdinaryIncome;
    if (additionalOrdinaryIncome > 0 || totalTaxableGains > 0) {
      // Recalculate provisional income & taxable Social Security incorporating traditional drawdowns & conversions (IRS Pub 915)
      const updatedProvisional = taxableSalary + pensionIncome + otherIncome + additionalOrdinaryIncome + totalTaxableGains + totalSsIncome * 0.5;
      if (isMfs) {
        taxableSs = Math.min(0.85 * totalSsIncome, 0.85 * updatedProvisional);
      } else if (updatedProvisional > ssTier2) {
        const tier1Amount = Math.min(0.50 * totalSsIncome, 0.50 * (ssTier2 - ssTier1));
        taxableSs = Math.min(0.85 * totalSsIncome, tier1Amount + 0.85 * (updatedProvisional - ssTier2));
      } else if (updatedProvisional > ssTier1) {
        taxableSs = Math.min(0.50 * totalSsIncome, 0.50 * (updatedProvisional - ssTier1));
      } else {
        taxableSs = 0;
      }

      const fullTaxableOrdinary = Math.max(0,
        taxableSalary + pensionIncome + otherIncome + taxableSs + additionalOrdinaryIncome - stdDeduction
      );
      finalTaxableOrdinary = fullTaxableOrdinary;
      ordinaryTax = 0;
      for (let i = 0; i < activeOrdinaryBrackets.length; i++) {
        const b = activeOrdinaryBrackets[i];
        const thresh = b.threshold * bracketMult * ruleScale;
        if (fullTaxableOrdinary > thresh) {
          const nextB = activeOrdinaryBrackets[i + 1];
          const nextThresh = nextB ? nextB.threshold * bracketMult * ruleScale : Infinity;
          const taxableChunk = Math.min(fullTaxableOrdinary - thresh, nextThresh - thresh);
          ordinaryTax += taxableChunk * b.rate;
        }
      }

      if (totalTaxableGains > 0 && rules.capitalGainsBrackets) {
        const capBrackets = rules.capitalGainsBrackets;
        const ordinaryBase = fullTaxableOrdinary;
        for (let i = 0; i < capBrackets.length; i++) {
          const b = capBrackets[i];
          const thresh = b.threshold * bracketMult * ruleScale;
          const nextB = capBrackets[i + 1];
          const nextThresh = nextB ? nextB.threshold * bracketMult * ruleScale : Infinity;
          const bracketStart = Math.max(thresh, ordinaryBase);
          const bracketEnd = Math.min(nextThresh, ordinaryBase + totalTaxableGains);
          if (bracketEnd > bracketStart) {
            capGainsTax += (bracketEnd - bracketStart) * b.rate;
          }
        }
      }

      const totalTaxableIncome = grossIncome + additionalOrdinaryIncome + totalTaxableGains;
      // ── L-1: keep the graduated/flat parity with the initial state-tax
      // computation (both use the same helper + table).
      // WS-02-F15: Pass federal AGI to prevent double-deducting federal standard deduction
      const federalAgiReconciled = taxableSalary + pensionIncome + otherIncome + taxableSs + additionalOrdinaryIncome + totalTaxableGains;
      stateTax = computeStateTax(
        fullTaxableOrdinary + totalTaxableGains,
        totalTaxableIncome,
        plan.settings?.incomeTaxModifier || 0,
        stateTaxCfg,
        ruleScale,
        federalAgiReconciled
      );
    }

    // Precalculate taxable dividend income for Net Investment Income (IRC § 1411)
    let totalTaxableDividends = 0;
    for (const accId in accountsState) {
      const a = accountsState[accId];
      const isTaxableType = a.type === 'taxable' || a.type === 'crypto' || a.type === 'brokerage' || a.type === 'investment' || getAccountCategory(a.type) === 'taxable';
      if (isTaxableType && a.balance > 0 && a.dividendYield) {
        totalTaxableDividends += a.balance * (a.dividendYield / 100);
      }
    }

    // Compute Net Investment Income Tax (NIIT) — WS-02-F10
    const netInvestmentIncome = totalTaxableGains + totalTaxableDividends;
    const magi = salaryIncome + pensionIncome + taxableSs + otherIncome + drawdownsByType.traditional + rothConversionAmount + netInvestmentIncome;
    const niitRules = rules.niitRules || DEFAULT_2026_RULES.niitRules;
    const niitRate = niitRules.rate ?? 0.038;
    const niitThreshBase = effectiveIsMfj ? (niitRules.thresholdMfj ?? 250000) : (isMfs ? (niitRules.thresholdMfs ?? 125000) : (niitRules.thresholdSingle ?? 200000));
    // Statutory thresholds under IRC § 1411 are NOT indexed for inflation
    const niitThresh = niitThreshBase;
    if (magi > niitThresh && netInvestmentIncome > 0) {
      const excessMagi = magi - niitThresh;
      niitTax = niitRate * Math.min(netInvestmentIncome, excessMagi);
    }

    // ── T-5: Alternative Minimum Tax (opt-in via plan.settings.enableAmt) ──
    // Simplified IRC §55: AMT tax base = MAGI (+ HSA ordinary income) with
    // the state/local tax add-back (state income tax is nondeductible for AMT
    // purposes). Exemption base (2025 statutory) is inflation-escalated the
    // same way as the other statutory amounts, then phased out at 25% above
    // the phaseout-start threshold. AMT is 26% of (base − exemption); only
    // the excess over the regular federal income tax is charged.
    let amtTax = 0;
    if (plan.settings?.enableAmt) {
      const amtExemptBase = ((effectiveIsMfj ? 139000 : isMfs ? 69500 : 85800) * ruleScale);
      const amtPhaseoutStart = ((isMfs ? 699500 : effectiveIsMfj ? 1399000 : 699500) * ruleScale);
      const amtTaxBase = magi + hsaOrdinaryIncome + stateTax;
      const amtExempt = Math.max(0, amtExemptBase - 0.25 * Math.max(0, amtTaxBase - amtPhaseoutStart));
      // WS-02-F19: Regular Tax for AMT purposes does NOT include NIIT (IRC § 55)
      const federalRegTax = ordinaryTax + capGainsTax;
      const minimumTax = Math.max(0, (amtTaxBase - amtExempt) * 0.26);
      amtTax = Math.max(0, minimumTax - federalRegTax);
    }

    taxesPaid = ficaTax + ordinaryTax + capGainsTax + stateTax + niitTax + amtTax;

    // Deduct incremental taxes (plus any early withdrawal penalties) from liquid accounts first,
    // falling back to retirement accounts if liquid cash/taxable accounts are exhausted.
    // WS-02-F16: Adjust cost basis proportionally when paying incremental taxes from taxable accounts.
    const taxDelta = Math.max(0, taxesPaid - initialTaxesPaid) + earlyPenaltyTax;
    if (taxDelta > 0) {
      let remTaxDelta = taxDelta;
      const taxPayPriority: Record<string, number> = {
        cash: 1,
        taxable: 2,
        taxDeferred: 3,
        taxFree: 4,
        hsa: 5,
      };
      const sortedTaxAccs = Object.values(accountsState)
        .filter((a) => a.balance > 0)
        .sort((a, b) => (taxPayPriority[getAccountCategory(a.type)] ?? 99) - (taxPayPriority[getAccountCategory(b.type)] ?? 99));
      for (const acc of sortedTaxAccs) {
        if (remTaxDelta <= 0) break;
        const w = Math.min(acc.balance, remTaxDelta);
        if (acc.costBasis && acc.costBasis > 0 && acc.balance > 0) {
          acc.costBasis = Math.max(0, acc.costBasis * (1 - w / acc.balance));
        }
        acc.balance = Math.max(0, acc.balance - w);
        remTaxDelta -= w;
      }
      if (remTaxDelta > 0) {
        shortfall += remTaxDelta;
      }
    }
    const totalTaxBase = grossIncome + additionalOrdinaryIncome + totalTaxableGains;
    effectiveTaxRate = totalTaxBase > 0 ? ((taxesPaid + earlyPenaltyTax) / totalTaxBase) * 100 : 0;

    // 5d. Compute MAGI & Queue IRMAA Surcharges for Year Y+2 (inflation-indexed with ruleScale)
    // WS-02-F14: Check Medicare eligibility per spouse for IRMAA in payment year
    let irmaaTier = 0;
    let irmaaNotice: { tier: number; surcharge: number; magi: number; threshold: number } | undefined;
    const irmaaList = rules.irmaaThresholds || [];
    for (let idx = irmaaList.length - 1; idx >= 0; idx--) {
      const tierObj = irmaaList[idx];
      const baseLimit = effectiveIsMfj ? tierObj.magiJoint : tierObj.magiSingle;
      const limit = baseLimit * ruleScale;
      if (magi >= limit && limit > 0) {
        irmaaTier = idx;
        let medicareCountInPayYear = 0;
        if (primaryAge + 2 >= 65) medicareCountInPayYear++;
        if (effectiveIsMfj && spouseAge !== undefined && (spouseAge + 2 >= 65) && (!plan.spouseLifeExpectancyAge || (spouseAge + 2) <= plan.spouseLifeExpectancyAge)) {
          medicareCountInPayYear++;
        }
        const annualSurcharge = (tierObj.partBMonthly + tierObj.partDMonthly) * 12 * (medicareCountInPayYear > 0 ? medicareCountInPayYear : 1) * ruleScale;
        irmaaSurchargeQueue[simYear + 2] = annualSurcharge;
        irmaaNotice = {
          tier: irmaaTier,
          surcharge: annualSurcharge,
          magi,
          threshold: limit,
        };
        milestonesReached.push(`IRMAA Tier ${irmaaTier} Threshold Breached (MAGI $${Math.round(magi).toLocaleString()})`);
        break;
      }
    }

    // 5e. Compute ACA Healthcare Subsidy for Early Retirement (Age < HSA Penalty Age / 65)
    let acaSubsidy = 0;
    const hsaExemptAge = rules.earlyPenaltyRules?.hsaPenaltyAge ?? 65;
    if (isRetired && primaryAge < hsaExemptAge) {
      const acaRules = rules.acaRules || DEFAULT_2026_RULES.acaRules;
      const fplBase = parseFloat(rules.fplAmount || String(acaRules.fplBaseSingle ?? 15060));
      const fplHousehold = fplBase * (effectiveIsMfj ? (acaRules.fplMfjMultiplier ?? 1.35) : 1.0) * ruleScale;  // T-2
      const fplPercent = (magi / fplHousehold) * 100;

      let premiumCapPct = 0.085;
      const subsTable = rules.acaSubsidyTable || [];
      for (let i = subsTable.length - 1; i >= 0; i--) {
        if (fplPercent <= subsTable[i].fplPercent) {
          premiumCapPct = subsTable[i].premiumCapPercent;
        }
      }

      const benchmarkCost = (effectiveIsMfj ? (acaRules.benchmarkCostMfj ?? 16800) : (acaRules.benchmarkCostSingle ?? 8400)) * ruleScale;  // T-2
      const maxContrib = magi * premiumCapPct;
      acaSubsidy = Math.max(0, benchmarkCost - maxContrib);
    }

    // 5. Asset Growth & Dividend Yield Accrual
    let taxableTotal = 0;
    let taxDeferredTotal = 0;
    let taxFreeTotal = 0;
    let hsaTotal = 0;
    let cashTotal = 0;
    let unreinvestedDividendsToCash = 0;
    let totalDivTax = 0;
    let cumulativeQualDivs = 0;
    const accountBalances: YearlyAccountBalance[] = [];

    for (const accId in accountsState) {
      const acc = accountsState[accId];
      if (acc.balance > 0) {
        let growth: number;
        let divYield: number;

        if (yearGrowthFn) {
          const res = yearGrowthFn(yearOffset, acc);
          growth = res.growth;
          divYield = res.dividend;
        } else {
          // WS-02-F18: expectedGrowthRate is capital growth, dividendYield is dividend return added on top
          growth = acc.expectedGrowthRate / 100;
          divYield = (acc.dividendYield || 0) / 100;
        }

        const isTaxableType = acc.type === 'taxable' || acc.type === 'crypto' || acc.type === 'brokerage' || acc.type === 'investment' || getAccountCategory(acc.type) === 'taxable';

        if (isTaxableType && divYield > 0) {
          const divAmount = acc.balance * divYield;
          const qualRatio = acc.qualifiedDividendRatio ?? 1.0;
          const qualDivs = divAmount * qualRatio;
          const ordDivs = divAmount * (1 - qualRatio);

          let qualDivTax = 0;
          if (rules.capitalGainsBrackets && qualDivs > 0) {
            const capBrackets = rules.capitalGainsBrackets;
            // WS-02-F06: Stack qualified dividends on top of ordinary income + capital gains + prior qual dividends
            const ordinaryBase = finalTaxableOrdinary + totalTaxableGains + cumulativeQualDivs;
            for (let i = 0; i < capBrackets.length; i++) {
              const b = capBrackets[i];
              const thresh = b.threshold * bracketMult * ruleScale;
              const nextB = capBrackets[i + 1];
              const nextThresh = nextB ? nextB.threshold * bracketMult * ruleScale : Infinity;
              const bracketStart = Math.max(thresh, ordinaryBase);
              const bracketEnd = Math.min(nextThresh, ordinaryBase + qualDivs);
              if (bracketEnd > bracketStart) {
                qualDivTax += (bracketEnd - bracketStart) * b.rate;
              }
            }
            cumulativeQualDivs += qualDivs;
          } else {
            qualDivTax = qualDivs * 0.15;
          }

          let ordDivTax = 0;
          if (ordDivs > 0) {
            const topMarginalRate = (() => {
              const ordBase = finalTaxableOrdinary;
              for (let i = rules.ordinaryTaxBrackets.length - 1; i >= 0; i--) {
                const b = rules.ordinaryTaxBrackets[i];
                if (ordBase >= b.threshold * bracketMult * ruleScale) return b.rate;
              }
              return 0.10;
            })();
            ordDivTax = ordDivs * topMarginalRate;
          }

          const divTax = qualDivTax + ordDivTax;
          totalDivTax += divTax;

          if (acc.reinvestDividends) {
            acc.balance = Math.max(0, acc.balance * (1 + growth) + Math.max(0, divAmount - divTax));
            acc.costBasis = (acc.costBasis || 0) + Math.max(0, divAmount - divTax);
          } else {
            acc.balance = Math.max(0, acc.balance * (1 + growth));
            const netDiv = Math.max(0, divAmount - divTax);
            unreinvestedDividendsToCash += netDiv;
          }
        } else {
          acc.balance = Math.max(0, acc.balance * (1 + growth + divYield));
        }

        const cat = getAccountCategory(acc.type);
        if (cat === 'taxable') taxableTotal += acc.balance;
        else if (cat === 'taxDeferred') taxDeferredTotal += acc.balance;
        else if (cat === 'taxFree') taxFreeTotal += acc.balance;
        else if (cat === 'hsa') hsaTotal += acc.balance;
        else cashTotal += acc.balance;

        accountBalances.push({
          id: acc.id,
          name: acc.name,
          type: acc.type,
          category: cat,
          owner: acc.owner || 'primary',
          balance: acc.balance,
          costBasis: acc.costBasis,
        });
      }
    }

    if (unreinvestedDividendsToCash > 0) {
      let divCashAcc = Object.values(accountsState).find((a) => getAccountCategory(a.type) === 'cash');
      if (!divCashAcc) {
        const divCashId = 'unreinvested_dividends_cash';
        accountsState[divCashId] = {
          id: divCashId,
          name: 'Cash (Unreinvested Dividends)',
          type: 'cash',
          owner: 'primary',
          balance: 0,
          costBasis: 0,
          expectedGrowthRate: 2.0,
          dividendYield: 0,
          reinvestDividends: true,
          qualifiedDividendRatio: 1.0,
        };
        divCashAcc = accountsState[divCashId];
      }
      divCashAcc.balance += unreinvestedDividendsToCash;
      cashTotal += unreinvestedDividendsToCash;
      const existingEntry = accountBalances.find((b) => b.id === divCashAcc!.id);
      if (existingEntry) {
        existingEntry.balance = divCashAcc.balance;
      } else {
        accountBalances.push({
          id: divCashAcc.id,
          name: divCashAcc.name,
          type: divCashAcc.type,
          category: 'cash',
          owner: divCashAcc.owner || 'primary',
          balance: divCashAcc.balance,
          costBasis: divCashAcc.costBasis,
        });
      }
    }

    const totalLiabilities = Object.values(liabilitiesState).reduce((sum, l) => sum + l.balance, 0);
    const totalAssets = taxableTotal + taxDeferredTotal + taxFreeTotal + hsaTotal + cashTotal;
    const netWorth = totalAssets - totalLiabilities;
    const liquidNetWorth = taxableTotal + taxFreeTotal + cashTotal;

    // FI Target Check
    const targetFiMultiplier = plan.fiTargetMultiplier || 25;
    if (netWorth >= targetFiMultiplier * livingExpenses && livingExpenses > 0) {
      if (!milestonesReached.some((m) => m.includes('FI Target'))) {
        milestonesReached.push(`FI Target Achieved (${targetFiMultiplier}× Expenses)`);
      }
    }

    if (netWorth <= 0 && depletionAge === undefined) {
      depletionAge = primaryAge;
    }

    // 0% Long-Term Capital Gains tax headroom and NIIT headroom
    const ltcg15Bracket = rules.capitalGainsBrackets?.find((b: any) => b.rate === 0.15)
      || rules.capitalGainsBrackets?.[1]
      || { threshold: 50600 };
    const ltcg0PctCeiling = ltcg15Bracket.threshold * bracketMult * ruleScale;  // T-2
    const capitalGains0PctRoom = Math.max(0, ltcg0PctCeiling - finalTaxableOrdinary);
    const niitHeadroom = Math.max(0, niitThresh - magi);

      taxesPaid = ficaTax + ordinaryTax + capGainsTax + stateTax + niitTax + totalDivTax + amtTax;
    effectiveTaxRate = totalTaxBase > 0 ? ((taxesPaid + earlyPenaltyTax) / totalTaxBase) * 100 : 0;

    yearlyResults.push({
      year: simYear,
      primaryAge,
      spouseAge,
      totalAssets,
      totalLiabilities,
      netWorth,
      liquidNetWorth,
      grossIncome,
      salaryIncome,
      primarySalaryIncome,
      spouseSalaryIncome,
      ssIncome: totalSsIncome,
      taxableSs,
      primarySsIncome,
      spouseSsIncome,
      pensionIncome,
      otherIncome,
      totalExpenses,
      livingExpenses,
      debtPayments,
      taxesPaid,
      ordinaryTax,
      capGainsTax,
      divTax: totalDivTax,
      stateTax,
      ficaTax,
      niitTax,
      amtTax,
      earlyPenaltyTax,
      acaSubsidy,
      effectiveTaxRate,
      netCashFlow,
      surplusSaved,
      deficitWithdrawn,
      discretionaryDeficitWithdrawn,
      rmdMandatoryDrawdown,
      portfolioBreakdown: {
        taxable: taxableTotal,
        taxDeferred: taxDeferredTotal,
        taxFree: taxFreeTotal,
        hsa: hsaTotal,
        cash: cashTotal,
      },
      accountBalances,
      accountDrawdowns,
      drawdownsByType,
      rothConversionAmount,
      rothBracketHeadroom,
      magi,
      irmaaTier,
      irmaaSurchargeAnnual,
      irmaaNotice,
      capitalGains0PctRoom,
      niitHeadroom,
      earlyWithdrawalWarnings,
      earlyPenaltyDetails,
      shortfall: shortfall > 0 ? shortfall : undefined,
      milestonesReached,
    });
  }

  const endingNetWorth = yearlyResults.length > 0 ? yearlyResults[yearlyResults.length - 1].netWorth : 0;

  const heirTaxRate = (plan.settings?.heirFlatIncomeTaxRate ?? 25.0) / 100;
  const adminCostRate = (plan.settings?.administrativeCostRate ?? 1.0) / 100;
  const finalResult = yearlyResults[yearlyResults.length - 1];

  const deferredDrag = (finalResult?.portfolioBreakdown.taxDeferred ?? 0) * heirTaxRate;
  const adminDrag = (finalResult?.totalAssets ?? 0) * adminCostRate;
  const netLegacy = Math.max(0, endingNetWorth - deferredDrag - adminDrag);

  return {
    planId: plan.id,
    yearlyResults,
    success: endingNetWorth > 0 && depletionAge === undefined,
    endingNetWorth,
    netLegacy,
    depletionAge,
  };
}
