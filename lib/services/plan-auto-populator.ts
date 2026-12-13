import { getDb } from '@/lib/db';
import { accounts, paystubs, plans, planAccounts, planEvents, planFlows, planSettings } from '@/lib/db/schema';
import { eq } from 'drizzle-orm';
import { encryptRow, decryptRow } from '@/lib/crypto';
import { isFireEligibleAccount, isReportableAccount } from '@/lib/utils/account-scope';

export function normalizeAccountMatchName(name?: string | null): string {
  return (name || '').trim().toLowerCase();
}

export function mapUserAccountToPlanAccountType(acc: { type?: string | null; subtype?: string | null }): string {
  const accType = (acc.type || '').toLowerCase();
  const accSubtype = (acc.subtype || '').toLowerCase();

  const isSavings =
    accType === 'savings' ||
    accSubtype === 'savings' ||
    accType === 'cd' ||
    accSubtype === 'cd' ||
    accType === 'money_market' ||
    accSubtype === 'money_market' ||
    accType === 'cash';

  if (isSavings) return 'cash';
  if (['rothira', 'roth_ira', 'roth'].some((t) => accType.includes(t) || accSubtype.includes(t))) return 'roth_ira';
  if (['traditionalira', 'traditional_ira'].some((t) => accType.includes(t) || accSubtype.includes(t))) return 'traditional_ira';
  if (['401k', '403b', 'sepira', 'simpleira', 'retirement'].some((t) => accType.includes(t) || accSubtype.includes(t))) return 'traditional_401k';
  if (accType === 'hsa' || accType === 'health' || accSubtype === 'hsa') return 'hsa';
  if (accType === '529' || accSubtype === '529') return '529';
  if (accType === 'crypto') return 'crypto';
  if (['stock_option', 'equity', 'rsu', 'espp'].some((t) => accType.includes(t) || accSubtype.includes(t))) return 'stock_option';
  return 'taxable';
}

export function buildDefaultPlanSettingsValues(planId: string, userId: string) {
  return {
    planId,
    userId,
    ratesMode: 'fixed',
    fixedInflationRate: '3.0',
    fixedBenefitCola: '0.0',
    historicalStartYear: 1928,
    historicalLoopbackYear: 1928,
    withholdingDeferred: '20.0',
    withholdingTaxable: '10.0',
    incomeTaxModifier: '0.0',
    capGainsTaxModifier: '0.0',
    etrLocalTax: false,
    etrPropertyTax: false,
    etrReturnOfCapital: false,
    etrNonTaxableSales: false,
    spendingMortgagePrincipal: false,
    spendingDebtPrincipal: true,
    heirFlatIncomeTaxRate: '25.0',
    stepUpBasis: true,
    realEstateLiquidationRate: '6.0',
    administrativeCostRate: '1.0',
    charitableGiving: '0.0',
    charitableAllocationStrategy: 'tax_inefficient_first',
    allowPenaltyWithdrawals: true,
    enableRothConversions: false,
    rothConversionTargetCeiling: 'top_of_12',
    avoidIrmaaCliffs: true,
  };
}

function getDefaultAccountContributionConfig(type: string, allowSurplusDest: boolean) {
  let contribMode = 'none';
  let contribVal: string | undefined = undefined;
  let matchRate: string | undefined = undefined;
  let matchLimit: string | undefined = undefined;
  let isSurplusDest = false;

  if (type.includes('401k')) {
    contribMode = 'percentage';
    contribVal = '5.0';
    matchRate = '1.0';
    matchLimit = '5.0';
  } else if (type.includes('roth')) {
    contribMode = 'maximize';
  } else if (type === 'taxable' && allowSurplusDest) {
    isSurplusDest = true;
  }

  return { contribMode, contribVal, matchRate, matchLimit, isSurplusDest };
}

function getAccountRothPercentage(acc: { metadata?: unknown }): number | undefined {
  if (!acc.metadata) return undefined;
  try {
    const meta = typeof acc.metadata === 'string' ? JSON.parse(acc.metadata) : acc.metadata;
    if (meta && typeof (meta as Record<string, unknown>).rothPercentage === 'number') {
      return (meta as Record<string, number>).rothPercentage;
    }
  } catch {
    // Ignore malformed metadata JSON
  }
  return undefined;
}

export interface SyncPlanAccountsOptions {
  addAllNew?: boolean;
  addLiveAccountIds?: string[];
  updateBalances?: boolean;
  accountInclusions?: Record<string, boolean>;
}

export async function syncPlanAccountsWithLiveFinances(
  planId: string,
  userId: string,
  dek: Uint8Array,
  options: SyncPlanAccountsOptions = {}
): Promise<{ addedCount: number; updatedCount: number }> {
  const db = getDb();
  const [rawUserAccs, rawPlanAccs] = await Promise.all([
    db.select().from(accounts).where(eq(accounts.userId, userId)),
    db.select().from(planAccounts).where(eq(planAccounts.planId, planId)),
  ]);

  const decryptedUserAccs = await Promise.all(rawUserAccs.map((a) => decryptRow('accounts', a, dek)));
  const liveAccounts = decryptedUserAccs.filter(
    (acc) => isReportableAccount(acc) && isFireEligibleAccount(acc)
  );
  const existingPlanAccs = await Promise.all(rawPlanAccs.map((a) => decryptRow('plan_accounts', a, dek)));

  const matchedPlanAccIds = new Set<string>();
  const liveToExisting = new Map<string, any>();

  // Pass 1: exact (normalized name + mapped type) match
  for (const liveAcc of liveAccounts) {
    const normName = normalizeAccountMatchName(liveAcc.name);
    const mappedType = mapUserAccountToPlanAccountType(liveAcc);
    const match = existingPlanAccs.find(
      (ex) =>
        !matchedPlanAccIds.has(ex.id) &&
        normalizeAccountMatchName(ex.name) === normName &&
        ex.type === mappedType
    );
    if (match) {
      matchedPlanAccIds.add(match.id);
      liveToExisting.set(liveAcc.id, match);
    }
  }

  // Pass 2: fallback to normalized name-only match among remaining unmatched accounts
  for (const liveAcc of liveAccounts) {
    if (liveToExisting.has(liveAcc.id)) continue;
    const normName = normalizeAccountMatchName(liveAcc.name);
    const match = existingPlanAccs.find(
      (ex) => !matchedPlanAccIds.has(ex.id) && normalizeAccountMatchName(ex.name) === normName
    );
    if (match) {
      matchedPlanAccIds.add(match.id);
      liveToExisting.set(liveAcc.id, match);
    }
  }

  let hasSurplusDest = existingPlanAccs.some((a) => Boolean(a.isSurplusDestination));
  let updatedCount = 0;
  let addedCount = 0;

  for (const liveAcc of liveAccounts) {
    const existing = liveToExisting.get(liveAcc.id);
    const liveBalStr = String(parseFloat(liveAcc.balance) || 0);

    if (existing) {
      if (options.updateBalances === false && !options.accountInclusions) continue;

      const oldBalNum = parseFloat(existing.balance) || 0;
      const oldBasisNum = parseFloat(existing.costBasis) || 0;
      const nextCostBasis =
        oldBasisNum === 0 || existing.costBasis === existing.balance ? liveBalStr : existing.costBasis;

      let nextIncluded = existing.isIncluded !== false;
      if (options.accountInclusions) {
        if (options.accountInclusions[existing.id] !== undefined) {
          nextIncluded = Boolean(options.accountInclusions[existing.id]);
        } else if (options.accountInclusions[liveAcc.id] !== undefined) {
          nextIncluded = Boolean(options.accountInclusions[liveAcc.id]);
        }
      }

      const nextBalance = options.updateBalances !== false ? liveBalStr : existing.balance;
      const nextBasis = options.updateBalances !== false ? nextCostBasis : existing.costBasis;

      if (
        nextBalance !== existing.balance ||
        nextBasis !== existing.costBasis ||
        nextIncluded !== (existing.isIncluded !== false)
      ) {
        const encAcc = await encryptRow(
          'plan_accounts',
          {
            ...existing,
            balance: nextBalance,
            costBasis: nextBasis,
            isIncluded: nextIncluded,
            updatedAt: new Date(),
            userId,
            planId,
          },
          dek
        );
        delete encAcc.userId;
        delete encAcc.planId;
        await db.update(planAccounts).set(encAcc).where(eq(planAccounts.id, existing.id));
        updatedCount++;
      }
      continue;
    }

    const shouldAdd =
      options.addAllNew === true ||
      (Array.isArray(options.addLiveAccountIds) && options.addLiveAccountIds.includes(liveAcc.id));
    if (!shouldAdd) continue;

    const mappedType = mapUserAccountToPlanAccountType(liveAcc);
    const rothPct = getAccountRothPercentage(liveAcc);
    const { contribMode, contribVal, matchRate, matchLimit, isSurplusDest } =
      getDefaultAccountContributionConfig(mappedType, !hasSurplusDest);
    if (isSurplusDest) hasSurplusDest = true;

    let isInc = true;
    if (options.accountInclusions && options.accountInclusions[liveAcc.id] !== undefined) {
      isInc = Boolean(options.accountInclusions[liveAcc.id]);
    }

    const encryptedAcc = await encryptRow(
      'plan_accounts',
      {
        planId,
        userId,
        name: liveAcc.name || 'Account',
        owner: 'primary',
        type: mappedType,
        balance: liveBalStr,
        costBasis: liveBalStr,
        expectedGrowthRate: mappedType === 'cash' ? '2.0' : '5.5',
        dividendYield: mappedType === 'cash' ? '0.0' : '1.5',
        reinvestDividends: true,
        qualifiedDividendRatio: '1.0',
        rothPercentage: rothPct,
        isIncluded: isInc,
        contributionMode: contribMode,
        contributionValue: contribVal,
        companyMatchRate: matchRate,
        companyMatchLimit: matchLimit,
        isSurplusDestination: isSurplusDest,
      },
      dek
    );
    await db.insert(planAccounts).values(encryptedAcc);
    addedCount++;
  }

  // Ensure plan_settings row exists for this plan
  const existingSettings = await db
    .select({ planId: planSettings.planId })
    .from(planSettings)
    .where(eq(planSettings.planId, planId))
    .limit(1);
  if (existingSettings.length === 0) {
    const defaultSettings = await encryptRow(
      'plan_settings',
      buildDefaultPlanSettingsValues(planId, userId),
      dek
    );
    await db.insert(planSettings).values(defaultSettings);
  }

  return { addedCount, updatedCount };
}

export async function populatePlanWithUserFinances(
  planId: string,
  userId: string,
  dek: Uint8Array,
  sourcePlanId?: string,
  accountInclusions?: Record<string, boolean>
) {
  const db = getDb();

  // If cloning from an existing plan (e.g. Default Plan), copy its events, flows, settings, and account rules
  if (sourcePlanId) {
    const [rawSrcAccounts, rawSrcEvents, rawSrcFlows, rawSrcSettings] = await Promise.all([
      db.select().from(planAccounts).where(eq(planAccounts.planId, sourcePlanId)),
      db.select().from(planEvents).where(eq(planEvents.planId, sourcePlanId)),
      db.select().from(planFlows).where(eq(planFlows.planId, sourcePlanId)),
      db.select().from(planSettings).where(eq(planSettings.planId, sourcePlanId)).limit(1),
    ]);

    if (rawSrcAccounts.length > 0 || rawSrcEvents.length > 0 || rawSrcFlows.length > 0) {
      await db.delete(planAccounts).where(eq(planAccounts.planId, planId));
      await db.delete(planEvents).where(eq(planEvents.planId, planId));
      await db.delete(planFlows).where(eq(planFlows.planId, planId));
      await db.delete(planSettings).where(eq(planSettings.planId, planId));

      const accountIdMap: Record<string, string> = {};

      for (const a of rawSrcAccounts) {
        const decAcc = await decryptRow('plan_accounts', a, dek);
        if (!isFireEligibleAccount(decAcc)) continue;

        let incVal = decAcc.isIncluded !== false;
        if (accountInclusions) {
          if (accountInclusions[decAcc.id] !== undefined) {
            incVal = Boolean(accountInclusions[decAcc.id]);
          } else if (accountInclusions[decAcc.name] !== undefined) {
            incVal = Boolean(accountInclusions[decAcc.name]);
          }
        }

        const encAcc = await encryptRow('plan_accounts', {
          ...decAcc,
          isIncluded: incVal,
          planId,
          userId: userId,
        }, dek);
        delete encAcc.id;
        const insertedAcc = await db.insert(planAccounts).values(encAcc).returning();
        if (decAcc.id && insertedAcc[0]) {
          accountIdMap[decAcc.id] = insertedAcc[0].id;
        }
      }

      for (const e of rawSrcEvents) {
        const decEv = await decryptRow('plan_events', e, dek);
        const encEv = await encryptRow('plan_events', {
          ...decEv,
          planId,
          userId: userId,
        }, dek);
        delete encEv.id;
        await db.insert(planEvents).values(encEv);
      }

      for (const f of rawSrcFlows) {
        const decFl = await decryptRow('plan_flows', f, dek);
        const encFl = await encryptRow('plan_flows', {
          ...decFl,
          planId,
          userId: userId,
          targetAccountId: decFl.targetAccountId ? (accountIdMap[decFl.targetAccountId] || decFl.targetAccountId) : undefined,
          matchAccountId: decFl.matchAccountId ? (accountIdMap[decFl.matchAccountId] || decFl.matchAccountId) : undefined,
        }, dek);
        delete encFl.id;
        await db.insert(planFlows).values(encFl);
      }

      if (rawSrcSettings[0]) {
        const decSt = await decryptRow('plan_settings', rawSrcSettings[0], dek);
        const encSt = await encryptRow('plan_settings', {
          ...decSt,
          planId,
          userId: userId,
        }, dek);
        delete (encSt as any).id;
        await db.insert(planSettings).values(encSt);
      }

      return;
    }
  }

  // 1. Fetch & decrypt user accounts
  const rawUserAccs = await db.select().from(accounts).where(eq(accounts.userId, userId));
  const userAccs = await Promise.all(rawUserAccs.map((a) => decryptRow('accounts', a, dek)));

  // 2. Fetch & decrypt recent paystubs for salary estimate
  const rawPaystubs = await db.select().from(paystubs).where(eq(paystubs.userId, userId)).limit(5);
  const userPaystubs = await Promise.all(rawPaystubs.map((p) => decryptRow('paystubs', p, dek)));

  let estimatedSalary = 85000; // default benchmark
  if (userPaystubs.length > 0) {
    const latestPaystub = userPaystubs[0];
    const gross = parseFloat(latestPaystub.grossCurrent) || 0;
    if (gross > 0) {
      estimatedSalary = gross * 26; // bi-weekly estimate
    }
  }

  let estimatedExpenses = Math.round(estimatedSalary * 0.5); // 50% default

  // 3. Clear existing plan accounts & mirror active Savings, Investments, and Assets into plan_accounts
  await db.delete(planAccounts).where(eq(planAccounts.planId, planId));

  const createdPlanAccs: Array<{ id: string; type: string }> = [];
  let hasSurplusDest = false;

  for (const acc of userAccs) {
    if (!isReportableAccount(acc) || !isFireEligibleAccount(acc)) {
      continue; // Skip hidden, excluded, checking, credit cards, loans, mortgages, and real estate
    }

    const type = mapUserAccountToPlanAccountType(acc);
    const rothPct = getAccountRothPercentage(acc);
    const balStr = String(parseFloat(acc.balance) || 0);
    const { contribMode, contribVal, matchRate, matchLimit, isSurplusDest } =
      getDefaultAccountContributionConfig(type, !hasSurplusDest);
    if (isSurplusDest) hasSurplusDest = true;

    let isInc = true;
    if (accountInclusions) {
      if (accountInclusions[acc.id] !== undefined) {
        isInc = Boolean(accountInclusions[acc.id]);
      } else if (accountInclusions[acc.name] !== undefined) {
        isInc = Boolean(accountInclusions[acc.name]);
      }
    }

    const encryptedAcc = await encryptRow('plan_accounts', {
      planId,
      userId: userId,
      name: acc.name || 'Account',
      owner: 'primary',
      type,
      balance: balStr,
      costBasis: balStr,
      expectedGrowthRate: type === 'cash' ? '2.0' : '5.5',
      dividendYield: type === 'cash' ? '0.0' : '1.5',
      reinvestDividends: true,
      qualifiedDividendRatio: '1.0',
      rothPercentage: rothPct,
      isIncluded: isInc,
      contributionMode: contribMode,
      contributionValue: contribVal,
      companyMatchRate: matchRate,
      companyMatchLimit: matchLimit,
      isSurplusDestination: isSurplusDest,
    }, dek);

    const inserted = await db.insert(planAccounts).values(encryptedAcc).returning();
    createdPlanAccs.push({ id: inserted[0].id, type });
  }

  // If no accounts exist, create default starter accounts
  if (createdPlanAccs.length === 0) {
    const defaultAccs = [
      { name: '401(k) / Workplace Plan', type: 'traditional_401k', balance: '25000', contribMode: 'percentage', contribVal: '5.0', matchRate: '1.0', matchLimit: '5.0', isSurplus: false },
      { name: 'Roth IRA', type: 'roth_ira', balance: '15000', contribMode: 'maximize', contribVal: undefined, matchRate: undefined, matchLimit: undefined, isSurplus: false },
      { name: 'Taxable Investment Account', type: 'taxable', balance: '10000', contribMode: 'none', contribVal: undefined, matchRate: undefined, matchLimit: undefined, isSurplus: true },
      { name: 'Emergency Cash Savings', type: 'cash', balance: '10000', contribMode: 'none', contribVal: undefined, matchRate: undefined, matchLimit: undefined, isSurplus: false },
    ];

    for (const dAcc of defaultAccs) {
      const encryptedAcc = await encryptRow('plan_accounts', {
        planId,
        userId: userId,
        name: dAcc.name,
        owner: 'primary',
        type: dAcc.type,
        balance: dAcc.balance,
        costBasis: dAcc.balance,
        expectedGrowthRate: dAcc.type === 'cash' ? '2.0' : '5.5',
        dividendYield: dAcc.type === 'cash' ? '0.0' : '1.5',
        reinvestDividends: true,
        qualifiedDividendRatio: '1.0',
        isIncluded: true,
        contributionMode: dAcc.contribMode,
        contributionValue: dAcc.contribVal,
        companyMatchRate: dAcc.matchRate,
        companyMatchLimit: dAcc.matchLimit,
        isSurplusDestination: dAcc.isSurplus,
      }, dek);

      const inserted = await db.insert(planAccounts).values(encryptedAcc).returning();
      createdPlanAccs.push({ id: inserted[0].id, type: dAcc.type });
    }
  }

  // 4. Auto-populate realistic Events (Income & Expenses) only if none exist yet
  // Note: Primary/spouse salary is driven by plan-level fields (primarySalary, spouseSalary),
  // not by salary events. Salary events are only for side jobs / additional income streams.
  const existingEvents = await db.select({ id: planEvents.id }).from(planEvents).where(eq(planEvents.planId, planId)).limit(1);
  if (existingEvents.length === 0) {
    const autoEvents = [
      {
        name: 'Base Living Expenses',
        category: 'expense',
        type: 'living_expense',
        amount: String(Math.round(estimatedExpenses)),
        frequency: 'yearly',
        growthRate: '0.0',
        adjustForInflation: true,
        startTriggerType: 'now',
        endTriggerType: 'end_of_plan',
      },
      {
        name: 'Healthcare & Insurance',
        category: 'expense',
        type: 'healthcare',
        amount: '8400',
        frequency: 'yearly',
        growthRate: '1.5',
        adjustForInflation: true,
        startTriggerType: 'now',
        endTriggerType: 'end_of_plan',
      },
      {
        name: 'Estimated Social Security',
        category: 'income',
        type: 'social_security',
        amount: '32000',
        frequency: 'yearly',
        growthRate: '0.0',
        adjustForInflation: true,
        startTriggerType: 'age',
        startTriggerValue: '67',
        endTriggerType: 'end_of_plan',
      },
    ];

    for (const ev of autoEvents) {
      const encryptedEv = await encryptRow('plan_events', {
        planId,
        userId: userId,
        name: ev.name,
        category: ev.category,
        type: ev.type,
        owner: 'primary',
        amount: ev.amount,
        frequency: ev.frequency,
        growthRate: ev.growthRate,
        adjustForInflation: ev.adjustForInflation,
        startTriggerType: ev.startTriggerType,
        startTriggerValue: ev.startTriggerValue,
        endTriggerType: ev.endTriggerType,
      }, dek);

      await db.insert(planEvents).values(encryptedEv);
    }
  }

  // 5. Auto-populate Prioritized Flows only if none exist yet
  const existingFlows = await db.select({ id: planFlows.id }).from(planFlows).where(eq(planFlows.planId, planId)).limit(1);
  if (existingFlows.length === 0) {
    const k401Acc = createdPlanAccs.find((a) => a.type.includes('401k')) || createdPlanAccs[0];
    const rothAcc = createdPlanAccs.find((a) => a.type.includes('roth')) || createdPlanAccs[0];
    const taxableAcc = createdPlanAccs.find((a) => a.type === 'taxable') || createdPlanAccs[0];

    const autoFlows = [
      {
        name: '401(k) Employer Match (5%)',
        type: 'invest',
        rank: 1,
        targetAccountId: k401Acc.id,
        ruleType: 'percentage',
        ruleValue: '5.0',
        matchRate: '1.0',
        matchLimit: '5.0',
        matchAccountId: k401Acc.id,
      },
      {
        name: 'Max Out Roth IRA',
        type: 'invest',
        rank: 2,
        targetAccountId: rothAcc.id,
        ruleType: 'maximize',
      },
      {
        name: 'Save Leftover Cash to Taxable Brokerage',
        type: 'invest',
        rank: 3,
        targetAccountId: taxableAcc.id,
        ruleType: 'save_leftover',
      },
    ];

    for (const fl of autoFlows) {
      const encryptedFl = await encryptRow('plan_flows', {
        planId,
        userId: userId,
        name: fl.name,
        type: fl.type,
        rank: fl.rank,
        targetAccountId: fl.targetAccountId,
        ruleType: fl.ruleType,
        ruleValue: fl.ruleValue,
        matchRate: fl.matchRate,
        matchLimit: fl.matchLimit,
        matchAccountId: fl.matchAccountId,
        startTriggerType: 'now',
        endTriggerType: 'end_of_plan',
      }, dek);

      await db.insert(planFlows).values(encryptedFl);
    }
  }

  // 6. Create and persist default plan_settings if not already present
  const existingSettings = await db
    .select({ planId: planSettings.planId })
    .from(planSettings)
    .where(eq(planSettings.planId, planId))
    .limit(1);
  if (existingSettings.length === 0) {
    const encryptedSettings = await encryptRow(
      'plan_settings',
      buildDefaultPlanSettingsValues(planId, userId),
      dek
    );
    await db.insert(planSettings).values(encryptedSettings);
  }

  // 7. Update plan with estimated salary only when not already configured
  const existingPlanRows = await db.select().from(plans).where(eq(plans.id, planId)).limit(1);
  const decPlan = existingPlanRows[0] ? await decryptRow('plans', existingPlanRows[0], dek) : null;
  const currentSalary = decPlan ? parseFloat(decPlan.primarySalary) || 0 : 0;

  if (currentSalary <= 0) {
    const salaryPatch: Record<string, any> = {
      primarySalary: String(Math.round(estimatedSalary)),
      primarySalaryYear: new Date().getFullYear(),
      userId: userId,
    };
    if (!decPlan?.primarySalaryRaisePct || decPlan.primarySalaryRaisePct === '0') {
      salaryPatch.primarySalaryRaisePct = '3.0';
    }
    const encryptedPlanSalary = await encryptRow('plans', salaryPatch, dek);
    delete encryptedPlanSalary.userId;
    await db.update(plans).set(encryptedPlanSalary).where(eq(plans.id, planId));
  }
}
