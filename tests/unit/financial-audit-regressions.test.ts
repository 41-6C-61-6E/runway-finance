import { describe, it, expect } from 'vitest';
import { convertCurrency } from '@/lib/constants/currency-rates';
import {
  shiftYearMonth,
  getDaysInYearMonth,
  isValidYearMonth,
} from '@/lib/utils/date';
import {
  isAssetAccount,
  isLiabilityAccount,
  isInvestmentAccount,
  isFireEligibleAccount,
  isReportableAccount,
  computeNetWorthTotals,
} from '@/lib/utils/account-scope';
import {
  classifyCashFlowAmount,
  isExcludedFromReports,
} from '@/lib/finance/cash-flow-classify';
import { parseAmount, determineTransactionSign } from '@/lib/utils/csv-parser';
import { calcMonthlySavings } from '@/lib/utils/goals';
import { computeLiveHoldingValue, computeLiveHoldingDayChange } from '@/lib/types/investments';
import { computeTwrDailyPoints } from '@/lib/finance/investments-twr';
import {
  inferSemimonthlyAnchorPair,
  nextCadenceDate,
  computeTiesOut,
} from '@/lib/utils/paystub';
import { calculateSpousalSsMultiplier } from '@/lib/utils/social-security';
import { DEFAULT_2026_RULES, getRmdStartAge } from '@/lib/constants/retirement-defaults';
import { computeStateTax, STATE_TAX_TABLE_PRESETS } from '@/lib/tax/bracket-tax';
import {
  runRetirementSimulation,
  runPlanDiagnostics,
  resolveEventEscalation,
} from '@/lib/services/retirement-engine';
import type { EnginePlan } from '@/lib/services/retirement-engine/types';

describe('Financial Audit Regressions (Phases 1–8)', () => {
  describe('Phase 1: Currency & Calendar Date Utilities', () => {
    it('converts across currencies using USD-pegged rates and identity fast path', () => {
      expect(convertCurrency(100, 'USD', 'USD')).toBe(100);
      expect(convertCurrency(100, 'EUR', 'USD')).toBeCloseTo(109, 4);
      expect(convertCurrency(109, 'USD', 'EUR')).toBeCloseTo(100, 4);
      expect(convertCurrency(NaN, 'EUR', 'USD')).toBe(0);
    });

    it('shifts YYYY-MM months and resolves UTC calendar month lengths without DST/EOM drift', () => {
      expect(shiftYearMonth('2026-01', 1)).toBe('2026-02');
      expect(shiftYearMonth('2026-03', -2)).toBe('2026-01');
      expect(shiftYearMonth('2025-12', 1)).toBe('2026-01');
      expect(getDaysInYearMonth('2024-02')).toBe(29);
      expect(getDaysInYearMonth('2026-02')).toBe(28);
      expect(isValidYearMonth('2026-13')).toBe(false);
    });
  });

  describe('Phase 2: Account Taxonomy & Net Worth Integrity', () => {
    it('classifies specialized subtypes (hsachecking, stock_option, otherinvestment) accurately', () => {
      expect(isAssetAccount('hsachecking')).toBe(true);
      expect(isLiabilityAccount('hsachecking')).toBe(false);

      expect(isAssetAccount('stock_option')).toBe(true);
      expect(isInvestmentAccount('stock_option')).toBe(true);
      expect(isFireEligibleAccount({ type: 'stock_option' })).toBe(true);

      expect(isAssetAccount('otherinvestment')).toBe(true);
      expect(isInvestmentAccount('otherinvestment')).toBe(true);
      expect(isFireEligibleAccount({ type: 'otherinvestment' })).toBe(true);
    });

    it('excludes hidden and net-worth-excluded accounts in computeNetWorthTotals', () => {
      const totals = computeNetWorthTotals([
        { type: 'checking', balance: 10000, isHidden: false, isExcludedFromNetWorth: false },
        { type: 'credit', balance: -2000, isHidden: false, isExcludedFromNetWorth: false },
        { type: 'savings', balance: 50000, isHidden: true, isExcludedFromNetWorth: false },
        { type: 'vehicle', balance: 25000, isHidden: false, isExcludedFromNetWorth: true },
      ]);
      expect(totals.totalAssets).toBe(10000);
      expect(totals.totalLiabilities).toBe(2000);
      expect(totals.netWorth).toBe(8000);
      expect(isReportableAccount({ type: 'savings', isHidden: true })).toBe(false);
    });
  });

  describe('Phase 3: Cash Flow Signed Netting & CSV Parsing', () => {
    it('subtracts expense refunds from expenses instead of adding to income, and respects ancestor exclusions', () => {
      const diningCat = { categoryType: 'standard', isIncome: false, excludeFromReports: false };
      expect(classifyCashFlowAmount(-100, diningCat)).toEqual({ income: 0, expenses: 100, isTransfer: false });
      expect(classifyCashFlowAmount(25, diningCat)).toEqual({ income: 0, expenses: -25, isTransfer: false });

      const catMap = new Map<string, { id: string; parentId?: string | null; excludeFromReports?: boolean | null }>([
        ['parent', { id: 'parent', excludeFromReports: true }],
        ['child', { id: 'child', parentId: 'parent', excludeFromReports: false }],
      ]);
      expect(isExcludedFromReports(catMap.get('child'), catMap)).toBe(true);
    });

    it('parses European decimal, accounting parens, and liability charge signs accurately', () => {
      expect(parseAmount('1.234,56')).toBeCloseTo(1234.56, 2);
      expect(parseAmount('(1,234.56)')).toBeCloseTo(-1234.56, 2);
      expect(parseAmount('450,00-')).toBeCloseTo(-450, 2);
      expect(determineTransactionSign(120, 'debit', 'credit')).toBe(-120);
      expect(determineTransactionSign(120, 'credit', 'credit')).toBe(120);
    });
  });

  describe('Phase 5: Goals Return-Adjusted Annuity PMT', () => {
    it('computes monthly savings using annuity PMT when expected return > 0 and returns 0 when current compounds past target', () => {
      // Zero-return fallback (365.25 days = exact 12.0 months at 30.4375 days/mo)
      const zeroRate = calcMonthlySavings(12000, 365.25, 0, 0, 12000);
      expect(zeroRate).toBeCloseTo(1000, 2);

      // Compounding return lowers required monthly contribution below linear 1000
      const withReturn = calcMonthlySavings(12000, 365.25, 10, 0, 12000);
      expect(withReturn).not.toBeNull();
      expect(withReturn!).toBeLessThan(1000);
      expect(withReturn!).toBeGreaterThan(900);

      // Current $100k growing at 10% for 2 years already exceeds $105k target -> 0 monthly contribution
      const alreadyFundedByGrowth = calcMonthlySavings(5000, 730, 10, 100000, 105000);
      expect(alreadyFundedByGrowth).toBe(0);
    });
  });

  describe('Phase 6: Investments Proxy Quote Scaling & TWR Recovery', () => {
    it('scales proxy-quoted private equity by changePercent rather than qty * proxyPrice', () => {
      const privateHolding = {
        value: 20000,
        quantity: 1000,
        ticker: 'ACME',
        publicEquivalent: 'VTI',
      };
      const proxyQuote = {
        ticker: 'VTI',
        price: 290,
        change: 2.9,
        changePercent: 1.0,
        high52: null,
        low52: null,
        marketCap: null,
        shortName: null,
        priceSource: 'VTI',
      };
      // Must NOT compute 1000 * 290 = 290,000; must scale $20,000 by +1.0% = $20,200
      expect(computeLiveHoldingValue(privateHolding, proxyQuote)).toBeCloseTo(20200, 2);
      expect(computeLiveHoldingDayChange(privateHolding, proxyQuote)).toBeCloseTo(200, 2);

      const directHolding = { value: 29000, quantity: 100, ticker: 'VTI' };
      expect(computeLiveHoldingValue(directHolding, proxyQuote)).toBeCloseTo(29000, 2);
      expect(computeLiveHoldingDayChange(directHolding, proxyQuote)).toBeCloseTo(290, 2);
    });

    it('recovers TWR from T+1 flow/snapshot lag without locking cumulative factor to 0%', () => {
      const pts = computeTwrDailyPoints(
        [
          { date: '2026-01-01', value: 10000 },
          { date: '2026-01-02', value: 10000 }, // Large flow arrived before snapshot update
          { date: '2026-01-03', value: 11000 },
        ],
        new Map([['2026-01-02', 9900]])
      );
      expect(pts[pts.length - 1].twr).toBeGreaterThan(-100);
      // Day 3 gains +10% on cumulative factor so TWR rises strictly above Day 2
      expect(pts[2].twr).toBeGreaterThan(pts[1].twr);
    });
  });

  describe('Phase 7: FIRE Engine, 2026 IRS Rules & Social Security', () => {
    it('reflects official 2026 IRS deductions/limits, SECURE 2.0 RMD age, state rules, and SSA spousal formula', () => {
      expect(Number(DEFAULT_2026_RULES.standardDeduction)).toBe(16100);
      expect(DEFAULT_2026_RULES.mfjOrdinaryBrackets[1].threshold).toBe(24800);
      expect(DEFAULT_2026_RULES.contributionLimits.ira).toBe(7500);
      expect(DEFAULT_2026_RULES.contributionLimits.k401).toBe(24500);
      expect(getRmdStartAge(1955)).toBe(73);
      expect(getRmdStartAge(1962)).toBe(75);

      // Spousal early claiming at age 62 (60 months before FRA 67) => 65% of 50% primary PIA
      expect(calculateSpousalSsMultiplier(62, 67)).toBeCloseTo(0.65, 4);
      expect(calculateSpousalSsMultiplier(67, 67)).toBe(1.0);
      expect(calculateSpousalSsMultiplier(70, 67)).toBe(1.0); // No DRCs on spousal benefit

      // State SS exemption skips SS income; TX & TN are zero-income-tax states
      const caTaxOnlySs = computeStateTax(
        40000,
        40000,
        0,
        {
          stateCode: 'CA',
          stateTaxBrackets: STATE_TAX_TABLE_PRESETS.CA.brackets,
          stateTaxStandardDeduction: STATE_TAX_TABLE_PRESETS.CA.stdDeduction,
          exemptSocialSecurityFromStateTax: true,
        },
        1,
        40000,
        40000
      );
      expect(caTaxOnlySs).toBe(0);
      expect(
        computeStateTax(100000, 100000, 0, { stateCode: 'TX', stateTaxBrackets: STATE_TAX_TABLE_PRESETS.TX.brackets }, 1)
      ).toBe(0);
      expect(STATE_TAX_TABLE_PRESETS.TX.brackets).toEqual([]);
      expect(STATE_TAX_TABLE_PRESETS.TN.brackets).toEqual([]);
    });

    it('preserves taxable cost basis proportionally, handles mixed-couple RMD, triggers depletionAge on shortfall, and handles non-div-reinvest dividends cleanly', () => {
      const currentYear = new Date().getFullYear();
      const plan: EnginePlan = {
        id: 'audit-fire-plan',
        name: 'Audit Regression Plan',
        hasSpouse: true,
        primaryBirthYear: currentYear - 55,
        spouseBirthYear: currentYear - 76, // Older spouse already past RMD age during primary accumulation
        filingStatus: 'married_joint',
        retirementAge: 65,
        lifeExpectancyAge: 90,
        spouseRetirementAge: 70,
        spouseLifeExpectancyAge: 95,
        primarySalary: 0,
        spouseSalary: 0,
        accounts: [
          {
            id: 'taxable-1',
            name: 'Taxable Brokerage',
            type: 'brokerage',
            owner: 'primary',
            balance: 200000,
            costBasis: 100000,
            expectedGrowthRate: 0,
            dividendYield: 2.0,
            reinvestDividends: false,
            qualifiedDividendRatio: 1.0,
          },
          {
            id: 'spouse-ira',
            name: 'Spouse Trad IRA',
            type: 'traditional_ira',
            owner: 'spouse',
            balance: 300000,
            costBasis: 0,
            expectedGrowthRate: 0,
            dividendYield: 0,
            reinvestDividends: false,
          },
        ],
        liabilities: [],
        events: [
          {
            id: 'exp-1',
            name: 'Core Living Expenses',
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
        settings: {
          fixedInflationRate: 0,
          withdrawalMethod: 'textbook',
        },
      };

      const sim = runRetirementSimulation(plan);
      expect(sim.yearlyResults.length).toBeGreaterThan(0);
      const yr0 = sim.yearlyResults[0];
      // Older spouse (age 76) must receive mandatory RMD even though primary (age 55) is pre-retirement!
      expect(yr0.rmdMandatoryDrawdown ?? 0).toBeGreaterThan(0);
      // Taxable account should never go negative on cost basis or suffer double reduction
      const taxableDetail = yr0.accountBalances.find((a) => a.id === 'taxable-1');
      expect(taxableDetail).toBeDefined();
      expect(taxableDetail!.balance).toBeGreaterThanOrEqual(0);
      // With 500k starting assets, 0% real growth, and 50k/yr spending + taxes, portfolio depletes before age 90
      expect(sim.success).toBe(false);
      expect(sim.depletionAge).not.toBeNull();
    });

    it('resolves multiple inflation inputs to conservative worst-case rates without double-compounding, blocks redundant SS events, and emits info diagnostic', () => {
      const expCpiWins = resolveEventEscalation({ category: 'expense', growthRate: 2.5, adjustForInflation: true }, 3.0);
      expect(expCpiWins.hasMultipleInflation).toBe(true);
      expect(expCpiWins.effectiveRatePct).toBe(3.0);
      expect(expCpiWins.normalized).toEqual({ adjustForInflation: true, growthRate: 0 });

      const expEventWins = resolveEventEscalation({ category: 'expense', growthRate: 4.5, adjustForInflation: true }, 3.0);
      expect(expEventWins.hasMultipleInflation).toBe(true);
      expect(expEventWins.effectiveRatePct).toBe(4.5);
      expect(expEventWins.normalized).toEqual({ adjustForInflation: false, growthRate: 4.5 });

      const incCpiWins = resolveEventEscalation({ category: 'income', growthRate: 5.0, adjustForInflation: true }, 3.0);
      expect(incCpiWins.hasMultipleInflation).toBe(true);
      expect(incCpiWins.effectiveRatePct).toBe(3.0);
      expect(incCpiWins.normalized).toEqual({ adjustForInflation: true, growthRate: 0 });

      const incEventWins = resolveEventEscalation({ category: 'income', growthRate: 2.0, adjustForInflation: true }, 3.0);
      expect(incEventWins.hasMultipleInflation).toBe(true);
      expect(incEventWins.effectiveRatePct).toBe(2.0);
      expect(incEventWins.normalized).toEqual({ adjustForInflation: false, growthRate: 2.0 });

      const currentYear = new Date().getFullYear();
      const simPlan: EnginePlan = {
        id: 'double-inf-sim',
        name: 'Double Inflation Worst Case Plan',
        hasSpouse: false,
        primaryBirthYear: currentYear - 65,
        filingStatus: 'single',
        retirementAge: 65,
        lifeExpectancyAge: 76,
        primarySalary: 0,
        primarySsMonthlyAmount: 2500,
        primarySsStartAge: 70,
        accounts: [
          {
            id: 'cash-1',
            name: 'Cash',
            type: 'cash',
            owner: 'primary',
            balance: 2000000,
            costBasis: 2000000,
            expectedGrowthRate: 0,
            dividendYield: 0,
            reinvestDividends: false,
          },
        ],
        liabilities: [],
        events: [
          {
            id: 'ev-exp-cpi-wins',
            name: 'Living Expenses',
            category: 'expense',
            type: 'living_expense',
            owner: 'primary',
            amount: 10000,
            frequency: 'yearly',
            growthRate: 2.5,
            adjustForInflation: true,
            startTriggerType: 'now',
            endTriggerType: 'end_of_plan',
          },
          {
            id: 'ev-exp-custom-wins',
            name: 'Healthcare',
            category: 'expense',
            type: 'healthcare',
            owner: 'primary',
            amount: 10000,
            frequency: 'yearly',
            growthRate: 4.5,
            adjustForInflation: true,
            startTriggerType: 'now',
            endTriggerType: 'end_of_plan',
          },
          {
            id: 'ev-inc-legacy-ss',
            name: 'Legacy SS Event',
            category: 'income',
            type: 'social_security',
            owner: 'primary',
            amount: 32000,
            frequency: 'yearly',
            growthRate: 0,
            adjustForInflation: true,
            startTriggerType: 'age',
            startTriggerValue: '67',
            endTriggerType: 'end_of_plan',
          },
          {
            id: 'ev-inc-pension',
            name: 'Dual-Rate Pension',
            category: 'income',
            type: 'pension',
            owner: 'primary',
            amount: 10000,
            frequency: 'yearly',
            growthRate: 2.0,
            adjustForInflation: true,
            startTriggerType: 'now',
            endTriggerType: 'end_of_plan',
          },
        ],
        flows: [],
        settings: {
          fixedInflationRate: 3.0,
          withdrawalMethod: 'textbook',
        },
      };

      const sim = runRetirementSimulation(simPlan);
      const yr10 = sim.yearlyResults[10];
      // Expenses should equal 10000*1.03^10 + 10000*1.045^10 (NOT stacked 5.575% / 7.635%)
      const expectedYr10Exp = 10000 * Math.pow(1.03, 10) + 10000 * Math.pow(1.045, 10);
      expect(yr10.livingExpenses).toBeCloseTo(expectedYr10Exp, 0);
      // Income should use conservative min(3%, 2%) = 2% for Dual-Rate Pension
      expect(yr10.pensionIncome).toBeCloseTo(10000 * Math.pow(1.02, 10), 0);
      // Age 67..69 must have $0 Social Security (Profile starts at 70; legacy SS event at 67 skipped)
      const age67 = sim.yearlyResults.find((y) => y.primaryAge === 67);
      expect(age67?.ssIncome).toBe(0);

      // Diagnostics emits non-penalizing info notice with batch cleanup action
      const report = runPlanDiagnostics(simPlan, sim);
      const diag = report.diagnostics.find((d) => d.id.startsWith('double-inflation-'));
      expect(diag).toBeDefined();
      expect(diag?.severity).toBe('info');
      expect(diag?.action?.planUpdate?.updateEvents).toHaveLength(3);
    });
  });

  describe('Phase 8: Payroll Semimonthly Anchors & Calendar-Year YTD Tie-Out', () => {
    it('preserves {15, EOM} semimonthly pay dates and resets YTD checks at calendar year boundary', () => {
      const pair = inferSemimonthlyAnchorPair(['2026-01-15', '2026-01-31']);
      expect(pair).toBe('15_eom');
      expect(nextCadenceDate('2026-02-15', 'semimonthly', pair)).toBe('2026-02-28');
      expect(nextCadenceDate('2026-02-28', 'semimonthly', pair)).toBe('2026-03-15');

      // After-tax deduction included in Net Pay identity (gross - taxes - preTax - postTax = net)
      const tiesOutSameYear = computeTiesOut(
        {
          checkDate: '2026-02-15',
          gross: 5000,
          taxes: 1000,
          deductions: 500,
          afterTaxDeductions: 250,
          net: 3250,
          grossYtd: 10000,
          taxesYtd: 2000,
          deductionsYtd: 1000,
          afterTaxDeductionsYtd: 500,
        },
        [
          {
            checkDate: '2026-01-31',
            gross: 5000,
            taxes: 1000,
            deductions: 500,
            afterTaxDeductions: 250,
            net: 3250,
            grossYtd: 5000,
            taxesYtd: 1000,
            deductionsYtd: 500,
            afterTaxDeductionsYtd: 250,
          },
        ]
      );
      expect(tiesOutSameYear).toBe(true);

      // January 1st paycheck resets YTD cleanly without failing against Dec 31st prior-year YTD
      const tiesOutNewYear = computeTiesOut(
        {
          checkDate: '2027-01-15',
          gross: 5000,
          taxes: 1000,
          deductions: 500,
          afterTaxDeductions: 250,
          net: 3250,
          grossYtd: 5000,
          taxesYtd: 1000,
          deductionsYtd: 500,
          afterTaxDeductionsYtd: 250,
        },
        [
          {
            checkDate: '2026-12-31',
            gross: 5000,
            taxes: 1000,
            deductions: 500,
            afterTaxDeductions: 250,
            net: 3250,
            grossYtd: 120000,
            taxesYtd: 24000,
            deductionsYtd: 12000,
            afterTaxDeductionsYtd: 6000,
          },
        ]
      );
      expect(tiesOutNewYear).toBe(true);
    });
  });
});
