import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { getSessionDEK } from '@/lib/crypto-context';
import { decryptRow } from '@/lib/crypto';
import { eq, and, gte, lte } from 'drizzle-orm';
import { accounts, netWorthSnapshots, accountSnapshots, holdingSnapshots } from '@/lib/db/schema';
import { toCsv } from '@/lib/utils/export-formatter';

export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const searchParams = req.nextUrl.searchParams;
  const snapshotType = searchParams.get('type') || 'net_worth'; // 'net_worth' | 'account' | 'holding'
  const startDate = searchParams.get('startDate');
  const endDate = searchParams.get('endDate');
  const accountId = searchParams.get('accountId');

  const userId = session.user.id;
  const db = getDb();
  const dek = await getSessionDEK();

  try {
    const accountsRaw = await db.select().from(accounts).where(eq(accounts.userId, userId));
    const decryptedAccounts = await Promise.all(
      accountsRaw.map((r) => decryptRow('accounts', r as Record<string, unknown>, dek))
    );
    const accountMap = new Map<string, string>(
      decryptedAccounts.map((a) => [a.id as string, a.name as string])
    );
    const accountCurrencyMap = new Map<string, string>(
      decryptedAccounts.map((a) => [a.id as string, (a.currency as string) || 'USD'])
    );

    let csvData: Record<string, unknown>[] = [];
    const dateStr = new Date().toISOString().split('T')[0];

    if (snapshotType === 'account') {
      const conditions = [eq(accountSnapshots.userId, userId)];
      if (startDate) conditions.push(gte(accountSnapshots.snapshotDate, startDate));
      if (endDate) conditions.push(lte(accountSnapshots.snapshotDate, endDate));
      if (accountId && accountId !== 'all') conditions.push(eq(accountSnapshots.accountId, accountId));

      const rowsRaw = await db.select().from(accountSnapshots).where(and(...conditions));
      const decrypted = await Promise.all(
        rowsRaw.map((r) => decryptRow('account_snapshots', r as Record<string, unknown>, dek))
      );
      decrypted.sort((a, b) => (b.snapshotDate as string).localeCompare(a.snapshotDate as string));

      csvData = decrypted.map((s) => ({
        Date: s.snapshotDate || '',
        Account: accountMap.get(s.accountId as string) || s.accountId || '',
        Balance: parseFloat(String(s.balance || '0')),
        Currency: accountCurrencyMap.get(s.accountId as string) || 'USD',
        SnapshotType: s.isSynthetic ? 'Synthetic' : s.isImported ? 'Imported' : 'Standard',
      }));
    } else if (snapshotType === 'holding') {
      const conditions = [eq(holdingSnapshots.userId, userId)];
      if (startDate) conditions.push(gte(holdingSnapshots.snapshotDate, startDate));
      if (endDate) conditions.push(lte(holdingSnapshots.snapshotDate, endDate));
      if (accountId && accountId !== 'all') conditions.push(eq(holdingSnapshots.accountId, accountId));

      const rowsRaw = await db.select().from(holdingSnapshots).where(and(...conditions));
      const decrypted = await Promise.all(
        rowsRaw.map((r) => decryptRow('holding_snapshots', r as Record<string, unknown>, dek))
      );
      decrypted.sort((a, b) => (b.snapshotDate as string).localeCompare(a.snapshotDate as string));

      csvData = decrypted.map((s) => ({
        Date: s.snapshotDate || '',
        Account: accountMap.get(s.accountId as string) || s.accountId || '',
        SecurityId: s.securityId || '',
        Ticker: s.ticker || '',
        Name: s.name || '',
        Shares: parseFloat(String(s.quantity ?? s.shares ?? '0')),
        PricePerShare: parseFloat(String(s.price ?? s.pricePerShare ?? '0')),
        MarketValue: parseFloat(String(s.value ?? s.marketValue ?? '0')),
        CostBasis: s.costBasis !== null && s.costBasis !== undefined && s.costBasis !== ''
          ? parseFloat(String(s.costBasis))
          : '',
      }));
    } else {
      // Net Worth snapshots
      const conditions = [eq(netWorthSnapshots.userId, userId)];
      if (startDate) conditions.push(gte(netWorthSnapshots.snapshotDate, startDate));
      if (endDate) conditions.push(lte(netWorthSnapshots.snapshotDate, endDate));

      const rowsRaw = await db.select().from(netWorthSnapshots).where(and(...conditions));
      const decrypted = await Promise.all(
        rowsRaw.map((r) => decryptRow('net_worth_snapshots', r as Record<string, unknown>, dek))
      );
      decrypted.sort((a, b) => (b.snapshotDate as string).localeCompare(a.snapshotDate as string));

      const LIQUID_TYPES = new Set(['checking', 'savings', 'cash', 'hsachecking']);
      const INVESTMENT_TYPES = new Set([
        'investment', 'brokerage', 'retirement', '401k', 'ira',
        'roth_ira', 'roth_401k', 'hsa', '529', 'otherinvestment', 'stock_option', 'crypto',
      ]);
      const REAL_ESTATE_TYPES = new Set(['real_estate', 'property']);

      const sumBreakdownTypes = (
        breakdown: Record<string, { count?: number; value?: number }> | null,
        typeSet: Set<string>
      ): number | '' => {
        if (!breakdown || typeof breakdown !== 'object') return '';
        let sum = 0;
        let matched = false;
        for (const [key, entry] of Object.entries(breakdown)) {
          if (typeSet.has(key.toLowerCase()) && entry && typeof entry.value === 'number') {
            sum += entry.value;
            matched = true;
          }
        }
        return matched ? Number(sum.toFixed(2)) : '';
      };

      csvData = decrypted.map((s) => {
        let parsedBreakdown: Record<string, { count?: number; value?: number }> | null = null;
        if (typeof s.breakdown === 'string' && s.breakdown.trim()) {
          try {
            parsedBreakdown = JSON.parse(s.breakdown);
          } catch {
            parsedBreakdown = null;
          }
        } else if (s.breakdown && typeof s.breakdown === 'object') {
          parsedBreakdown = s.breakdown as Record<string, { count?: number; value?: number }>;
        }

        return {
          Date: s.snapshotDate || '',
          TotalNetWorth: parseFloat(String(s.netWorth ?? s.totalNetWorth ?? '0')),
          TotalAssets: parseFloat(String(s.totalAssets || '0')),
          TotalLiabilities: parseFloat(String(s.totalLiabilities || '0')),
          LiquidAssets: sumBreakdownTypes(parsedBreakdown, LIQUID_TYPES),
          Investments: sumBreakdownTypes(parsedBreakdown, INVESTMENT_TYPES),
          RealEstate: sumBreakdownTypes(parsedBreakdown, REAL_ESTATE_TYPES),
          Currency: s.currency || 'USD',
        };
      });
    }

    const csvContent = toCsv(csvData);

    return new NextResponse(csvContent, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${snapshotType}_snapshots_export_${dateStr}.csv"`,
      },
    });
  } catch (err) {
    console.error('Error exporting snapshots:', err);
    return NextResponse.json({ error: 'Failed to export snapshots' }, { status: 500 });
  }
}
