import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { accounts, accountSnapshots, userSettings } from '@/lib/db/schema';
import { eq, and, inArray, asc, sql } from 'drizzle-orm';
import { logger } from '@/lib/logger';
import { getSessionDEK } from '@/lib/crypto-context';
import { decryptField, decryptRows } from '@/lib/crypto';
import { isRealEstateType } from '@/lib/constants/account-types';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseMetadata(value: unknown): Record<string, unknown> {
  if (!value) return {};
  if (isRecord(value)) return value;
  if (typeof value !== 'string') return {};

  try {
    const parsed = JSON.parse(value);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function getStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}


export async function GET(request: Request) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

  const userId = session.user.id;
  const dek = await getSessionDEK();
  const { searchParams } = new URL(request.url);
  const monthsRaw = parseInt(searchParams.get('months') || '24', 10);
  const months = Number.isFinite(monthsRaw) ? Math.max(1, Math.min(monthsRaw, 600)) : 24;
  // L-1 (2026-08-27 security review): compute the snapshot cutoff in JS and
  // bind it as a parameter, instead of interpolating user input into a SQL
  // INTERVAL via sql.raw.
  const cutoff = new Date();
  cutoff.setUTCMonth(cutoff.getUTCMonth() - months);
  const cutoffDate = cutoff.toISOString().slice(0, 10);

  const db = getDb();

  try {
    const allAccounts = await db
      .select()
      .from(accounts)
      .where(and(
        eq(accounts.userId, userId),
        eq(accounts.isHidden, false),
        eq(accounts.isExcludedFromNetWorth, false)
      ))
      .orderBy(asc(accounts.displayOrder));

    // Decrypt all accounts
    const decryptedAccounts = await decryptRows('accounts', allAccounts, dek);

    // Fetch user settings to respect imported data toggles
    const userSettingsList = await db
      .select()
      .from(userSettings)
      .where(eq(userSettings.userId, userId))
      .limit(1);

    const userSetting = userSettingsList[0];
    const rawShowImported = userSetting?.showImportedData;
    const importSettings = {
      global: true,
      netWorth: true,
      realEstate: true,
      cashFlowProjections: true,
      ...(typeof rawShowImported === 'object' && rawShowImported !== null ? rawShowImported : {}),
    } as Record<string, boolean>;

    const isImportRealEstateEnabled = importSettings.global !== false && importSettings.realEstate !== false;

    const realEstateAccounts = decryptedAccounts.filter((a: any) => {
      const isImported = a.externalId?.startsWith('imported-');
      if (isImported && !isImportRealEstateEnabled) return false;
      return isRealEstateType(a.type);
    });
    const mortgageAccounts = decryptedAccounts.filter((a: any) => {
      const isImported = a.externalId?.startsWith('imported-');
      if (isImported && !isImportRealEstateEnabled) return false;
      return a.type === 'mortgage' || a.type === 'heloc' || a.type === 'loan';
    });
    const mortgageMap = new Map(mortgageAccounts.map((m: any) => [m.id, m]));

    const properties = await Promise.all(
      realEstateAccounts.map(async (property: any) => {
        const meta = parseMetadata(property.metadata);
        const linkedMortgageIds = getStringArray(meta.mortgageAccountIds);
        
        // Find all mortgages that either have their ID in property's mortgageAccountIds,
        // OR have linkedPropertyId in their metadata pointing to this property.id
        const linkedMortgages = mortgageAccounts.filter((m: any) => {
          const mMeta = parseMetadata(m.metadata);
          return linkedMortgageIds.includes(m.id) || mMeta.linkedPropertyId === property.id;
        });

        const propertyValue = parseFloat(property.balance);
        const totalMortgageBalance = linkedMortgages.reduce((sum, m) => {
          const mMeta = parseMetadata(m.metadata);
          const status = typeof mMeta.mortgageStatus === 'string' ? mMeta.mortgageStatus : 'active';
          if (status === 'paid_off' || status === 'refinanced') return sum;
          return sum + Math.abs(parseFloat(m.balance) || 0);
        }, 0);
        const equity = propertyValue - totalMortgageBalance;
        const ltv = propertyValue > 0 ? (totalMortgageBalance / propertyValue) * 100 : 0;
        const sellerClosingCostPercent = typeof meta.sellerClosingCostPercent === 'number' && meta.sellerClosingCostPercent >= 0
          ? meta.sellerClosingCostPercent
          : 8.0;
        const saleProceeds = propertyValue * (1 - sellerClosingCostPercent / 100) - totalMortgageBalance;

        const snapshotsConditions = [
          eq(accountSnapshots.userId, userId),
          eq(accountSnapshots.accountId, property.id),
          sql`${accountSnapshots.snapshotDate} >= ${cutoffDate}::date`
        ];
        if (!isImportRealEstateEnabled) {
          snapshotsConditions.push(eq(accountSnapshots.isImported, false));
        }

        const snapshots = await db
          .select({
            snapshotDate: accountSnapshots.snapshotDate,
            balance: accountSnapshots.balance,
            isSynthetic: accountSnapshots.isSynthetic,
          })
          .from(accountSnapshots)
          .where(and(...snapshotsConditions))
          .orderBy(asc(accountSnapshots.snapshotDate));

        const decryptedSnapshots = await Promise.all(snapshots.map(async (s) => ({
          date: s.snapshotDate,
          value: parseFloat(await decryptField(s.balance, dek)),
          isSynthetic: s.isSynthetic,
        })));

        const allLinkedIds = Array.from(new Set([
          ...linkedMortgageIds,
          ...linkedMortgages.map((m) => m.id),
        ]));

        const mortgageSnapshotsConditions = [
          eq(accountSnapshots.userId, userId),
          inArray(accountSnapshots.accountId, allLinkedIds),
          sql`${accountSnapshots.snapshotDate} >= ${cutoffDate}::date`
        ];
        if (!isImportRealEstateEnabled) {
          mortgageSnapshotsConditions.push(eq(accountSnapshots.isImported, false));
        }

        const mortgageSnapshots = allLinkedIds.length > 0
          ? await db
              .select({ snapshotDate: accountSnapshots.snapshotDate, balance: accountSnapshots.balance, accountId: accountSnapshots.accountId, isSynthetic: accountSnapshots.isSynthetic })
              .from(accountSnapshots)
              .where(and(...mortgageSnapshotsConditions))
              .orderBy(asc(accountSnapshots.snapshotDate))
          : [];

        const decryptedMortgageSnapshots = await Promise.all(mortgageSnapshots.map(async (s) => ({
          accountId: s.accountId,
          date: s.snapshotDate,
          value: parseFloat(await decryptField(s.balance, dek)),
          isSynthetic: s.isSynthetic,
        })));

        return {
          id: property.id,
          name: property.name,
          value: propertyValue,
          mortgageBalance: Math.abs(totalMortgageBalance),
          manualValue: (meta.manualValue as number) ?? null,
          metadata: meta,
          linkedMortgages: linkedMortgages.map((m: any) => {
            const mortgageMeta = parseMetadata(m.metadata);
            return {
              id: m.id,
              name: m.name,
              balance: parseFloat(m.balance),
              originalLoanAmount: parseFloat(String(mortgageMeta?.originalLoanAmount ?? '0')),
              interestRate: parseFloat(String(mortgageMeta?.interestRate ?? '0')),
              monthlyPayment: parseFloat(String(mortgageMeta?.monthlyPayment ?? '0')),
              termMonths: parseInt(String(mortgageMeta?.termMonths ?? '360'), 10),
              extraPrincipal: parseFloat(String(mortgageMeta?.extraPrincipal ?? '0')),
              pmi: parseFloat(String(mortgageMeta?.pmi ?? '0')),
              escrow: parseFloat(String(mortgageMeta?.escrow ?? mortgageMeta?.escrowAmount ?? '0')),
              metadata: mortgageMeta ?? {},
            };
          }),
          equity,
          ltv,
          sellerClosingCostPercent,
          saleProceeds,
          snapshots: decryptedSnapshots,
          mortgageSnapshots: decryptedMortgageSnapshots,
        };
      })
    );

    const totalValue = properties.reduce((s, p) => s + p.value, 0);
    const totalMortgage = properties.reduce((s, p) => s + p.mortgageBalance, 0);
    const totalEquity = properties.reduce((s, p) => s + p.equity, 0);
    const overallLtv = totalValue > 0 ? (totalMortgage / totalValue) * 100 : 0;

    return NextResponse.json({
      properties,
      summary: {
        totalValue,
        totalMortgage,
        totalEquity,
        overallLtv,
        propertyCount: properties.length,
        sellerClosingCostPercent: 8.0,
      },
    });
  } catch (error) {
    logger.error('Error fetching real estate data', { error });
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
}
