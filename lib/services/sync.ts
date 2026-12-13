import { getDb, getPool } from '@/lib/db';
import { simplifinConnections, accounts, transactions, syncLogs, netWorthSnapshots, accountSnapshots, monthlyCashFlow, categorySpendingSummary, categoryIncomeSummary, categories, transactionTags } from '@/lib/db/schema';
import { generateHistoricalAccountSnapshots, getEarliestTransactionDate, formatToCents } from '@/lib/services/account-history';
import { applyRulesToTransactions } from '@/lib/services/rules-engine';
import { ensureCompoundCategories, ensureEmployerContributions } from '@/lib/db/seed-categories';
import { invalidateUserSearchCache, getUserTransactionsFromCache } from '@/lib/services/search-cache';
import { invalidateUserServerCache } from '@/lib/server-cache';
import { userSettings } from '@/lib/db/schema';
import { eq, and, or, inArray, isNull, sql, gte, lte, lt, desc } from 'drizzle-orm';
import { decryptField, encryptField, encryptRow, decryptRow, decryptRows } from '@/lib/crypto';
import { getSessionDEK, getServerDEK } from '@/lib/crypto-context';
import { fetchAccounts, SimpleFINError } from '@/lib/simplefin';
import { logger } from '@/lib/logger';
import { toCashFlowAmount, computeNetWorthTotals, computeCategoryBreakdown } from '@/lib/utils/account-scope';
import { parseProviderBalance, resolveEffectiveBalance } from '@/lib/utils/balance-source';
import { formatInTimezone } from '@/lib/utils/date';

import { isSimilarDescription } from '@/lib/utils/description-matching';

const LOG_TAG = '[sync]';

/**
 * Prunes sync logs older than the retention threshold (default 90 days).
 */
export async function pruneOldSyncLogs(retentionDays = 90): Promise<number> {
  try {
    const db = getDb();
    const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
    const deleted = await db
      .delete(syncLogs)
      .where(lt(syncLogs.startedAt, cutoff))
      .returning({ id: syncLogs.id });
    if (deleted.length > 0) {
      logger.info(`${LOG_TAG} Pruned ${deleted.length} sync log(s) older than ${retentionDays} days`);
    }
    return deleted.length;
  } catch (err) {
    logger.debug(`${LOG_TAG} Failed to prune sync_logs:`, err);
    return 0;
  }
}

const activeDetectionUsers = new Set<string>();

function ms(start: number): number {
  return Date.now() - start;
}


import {
  createNetWorthSnapshot,
  createAccountSnapshots,
} from "./sync/snapshot-creators";

import {
  triggerUserSummariesRebuild,
  updateMonthlyCashFlowSummaries,
  updateCategorySpendingSummaries,
  updateCategoryIncomeSummaries,
  deleteOldPendingTransactions,
} from "./sync/summary-rebuilders";

export {
  createNetWorthSnapshot,
  createAccountSnapshots,
  triggerUserSummariesRebuild,
  updateMonthlyCashFlowSummaries,
  updateCategorySpendingSummaries,
  updateCategoryIncomeSummaries,
  deleteOldPendingTransactions,
};

export async function syncConnection(connectionId: string, userId: string, dekOverride?: Uint8Array): Promise<{
  status: 'success' | 'error';
  accountsSynced: number;
  transactionsFetched: number;
  transactionsNew: number;
  transactionsUpdated: number;
  errorMessage?: string;
  details?: Array<{
    externalId: string;
    name: string;
    type: string;
    currency: string;
    balance: string;
    transactionsFetched: number;
    transactionsNew: number;
    transactionsPending: number;
    wasNewAccount: boolean;
  }>;
  durationMs?: number;
}> {
  const startedAt = Date.now();

  logger.info(`${LOG_TAG} Sync started`, { connectionId, userId });

  const [settings] = await getDb()
    .select({
      notifyLargeTransactions: userSettings.notifyLargeTransactions,
      largeTransactionThreshold: userSettings.largeTransactionThreshold,
    })
    .from(userSettings)
    .where(eq(userSettings.userId, userId))
    .limit(1);

  // Get DEK — either from override (cron) or from session (user request)
  let dek: Uint8Array;
  try {
    dek = dekOverride ?? await getSessionDEK();
  } catch (err) {
    return {
      status: 'error',
      accountsSynced: 0,
      transactionsFetched: 0,
      transactionsNew: 0,
      transactionsUpdated: 0,
      errorMessage: 'Encryption key unavailable — authentication required',
    };
  }

  const [log] = await getDb()
    .insert(syncLogs)
    .values({
      userId: userId,
      connectionId,
      status: 'running',
      accountsSynced: String(0),
      transactionsFetched: String(0),
      transactionsNew: String(0),
      startedAt: new Date(),
    })
    .returning();

  try {
    const [connection] = await getDb()
      .select()
      .from(simplifinConnections)
      .where(eq(simplifinConnections.id, connectionId))
      .limit(1);

    if (!connection) {
      throw new Error('Connection not found');
    }

    if (connection.userId !== userId) {
      throw new Error('Connection unauthorized');
    }

    const accessUrl = await decryptField(
      connection.accessUrlEncrypted,
      dek,
    );

    // Ensure compound categories exist for this user
    await ensureCompoundCategories(userId, dek);
    await ensureEmployerContributions(userId, dek);

    const [syncUserSettings] = await getDb()
      .select({ timezone: userSettings.timezone })
      .from(userSettings)
      .where(eq(userSettings.userId, userId))
      .limit(1);
    const userTimezone = syncUserSettings?.timezone || 'America/New_York';

    const now = new Date();
    const startDate = connection.lastSyncAt
      ? new Date(connection.lastSyncAt.getTime() - 14 * 24 * 60 * 60 * 1000)
      : new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);

    logger.debug(`${LOG_TAG} Fetching SimpleFIN data`, {
      connectionId,
      dateRange: { from: startDate.toISOString(), to: now.toISOString() },
      firstSync: !connection.lastSyncAt,
    });

    const data = await fetchAccounts(accessUrl, startDate, now);

    let accountsSynced = 0;
    let transactionsNew = 0;
    let transactionsUpdated = 0;

    const externalIdToAccountId = new Map<string, string>();

    // Pre-fetch existing account external IDs for this connection to detect new accounts
    const existingExternalIds = new Set<string>();
    const existingAccts = await getDb()
      .select({ externalId: accounts.externalId })
      .from(accounts)
      .where(eq(accounts.connectionId, connectionId));
    for (const a of existingAccts) existingExternalIds.add(a.externalId);

    const accountDetails: Array<{
  externalId: string;
  name: string;
  type: string;
  currency: string;
  balance: string;
  transactionsFetched: number;
  transactionsNew: number;
  transactionsPending: number;
  wasNewAccount: boolean;
}> = [];

    // Track plaintext transaction data for in-memory rule matching
    const rawTxData: Array<{
      externalId: string;
      accountId: string;
      description: string;
      payee: string | null;
      memo: string | null;
      amount: string;
    }> = [];

    logger.info(`${LOG_TAG} SimpleFIN data fetched`, {
      connectionId,
      accountsInResponse: data.accounts.length,
      totalTransactions: data.accounts.reduce((s, a) => s + (a.transactions?.length ?? 0), 0),
      durationMs: ms(startedAt),
    });

    const disabledAccounts = connection.disabledAccounts || [];

    let hasNewAccounts = false;

    for (const sfAccount of data.accounts) {
      if (disabledAccounts.includes(sfAccount.id)) {
        logger.debug(`${LOG_TAG} Skipping sync-disabled SimpleFIN account: ${sfAccount.name} (${sfAccount.id})`);
        continue;
      }
      const [existingAccount] = await getDb()
        .select({
          id: accounts.id,
          balance: accounts.balance,
          balanceDate: accounts.balanceDate,
          currentBalance: accounts.currentBalance,
          availableBalance: accounts.availableBalance,
          type: accounts.type,
        })
        .from(accounts)
        .where(
          and(
            eq(accounts.userId, userId),
            eq(accounts.externalId, sfAccount.id)
          )
        )
        .limit(1);

      // Raw provider balances. `available-balance` is optional in the protocol
      // (omitted when equal to `balance`, or when MX/the bank doesn't report it).
      const currentNum = parseProviderBalance(sfAccount.balance) ?? 0;
      const availableNum = parseProviderBalance(sfAccount['available-balance']);
      // Prefer the stored (possibly user-edited) type over name inference.
      const accountType = existingAccount?.type ?? inferAccountType(sfAccount);
      const { value: balanceNum } = resolveEffectiveBalance({
        current: currentNum,
        available: availableNum,
        accountType,
        source: connection.balanceSource,
      });

      let skipBalanceUpdate = false;
      let targetBalance = await encryptField(formatToCents(balanceNum), dek);
      let targetBalanceDate = new Date(sfAccount['balance-date'] * 1000);
      let targetCurrentBalance: string | null = await encryptField(formatToCents(currentNum), dek);
      let targetAvailableBalance: string | null = availableNum !== null
        ? await encryptField(formatToCents(availableNum), dek)
        : null;

      if (existingAccount) {
        const oldBalanceStr = await decryptField(existingAccount.balance, dek);
        const oldBalanceNum = parseFloat(oldBalanceStr);
        const newBalanceNum = balanceNum;

        if (
          !isNaN(oldBalanceNum) &&
          !isNaN(newBalanceNum) &&
          newBalanceNum === 0 &&
          Math.abs(oldBalanceNum) > 10.0
        ) {
          const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
          
          const dbTxs = await getDb()
            .select({ amount: transactions.amount })
            .from(transactions)
            .where(
              and(
                eq(transactions.accountId, existingAccount.id),
                eq(transactions.deleted, false),
                gte(transactions.date, sevenDaysAgo)
              )
            );

          const decryptedDbTxs = await Promise.all(
            dbTxs.map(async (t) => {
              const decrypted = await decryptField(t.amount, dek);
              return parseFloat(decrypted) || 0;
            })
          );

          const currentSyncTxs = (sfAccount.transactions || []).map((t) => parseFloat(t.amount) || 0);

          const allTxs = [...decryptedDbTxs, ...currentSyncTxs];
          // For liability accounts (oldBalanceNum < 0), payoffs are positive transactions (amt > 0);
          // for asset accounts (oldBalanceNum > 0), outflows are negative transactions (amt < 0).
          const directionalSum = oldBalanceNum < 0
            ? allTxs.filter((amt) => amt > 0).reduce((sum, amt) => sum + amt, 0)
            : allTxs.filter((amt) => amt < 0).reduce((sum, amt) => sum + amt, 0);

          const expectedDrop = Math.abs(oldBalanceNum);
          const actualDrop = Math.abs(directionalSum);

          if (actualDrop < expectedDrop * 0.5) {
            logger.warn(`${LOG_TAG} Suspected transient zero balance dropout for account ${sfAccount.name} (${sfAccount.id}). Skipping balance update to 0.`, {
              oldBalance: oldBalanceNum,
              newBalance: newBalanceNum,
              directionalTxVolume: directionalSum,
            });
            skipBalanceUpdate = true;
            targetBalance = existingAccount.balance;
            targetBalanceDate = existingAccount.balanceDate || new Date();
            targetCurrentBalance = existingAccount.currentBalance;
            targetAvailableBalance = existingAccount.availableBalance;
          }
        }
      }

      const [orphanedAccount] = await getDb()
        .select({ id: accounts.id })
        .from(accounts)
        .where(
          and(
            eq(accounts.userId, userId),
            eq(accounts.externalId, sfAccount.id),
            isNull(accounts.connectionId)
          )
        )
        .limit(1);

      let upserted: typeof accounts.$inferSelect;

      if (orphanedAccount) {
        [upserted] = await getDb()
          .update(accounts)
          .set({
            connectionId,
            balance: targetBalance,
            balanceDate: targetBalanceDate,
            currentBalance: targetCurrentBalance,
            availableBalance: targetAvailableBalance,
            institution: await encryptField(sfAccount.org.name, dek),
            updatedAt: now,
          })
          .where(eq(accounts.id, orphanedAccount.id))
          .returning();
      } else {
        [upserted] = await getDb()
          .insert(accounts)
          .values({
            userId: userId,
            connectionId,
            externalId: sfAccount.id,
            name: await encryptField(sfAccount.name, dek),
            currency: (sfAccount.currency && sfAccount.currency.trim()) || 'USD',
            balance: targetBalance,
            balanceDate: targetBalanceDate,
            currentBalance: targetCurrentBalance,
            availableBalance: targetAvailableBalance,
            type: inferAccountType(sfAccount),
            institution: await encryptField(sfAccount.org.name, dek),
            isHidden: false,
            isExcludedFromNetWorth: false,
            displayOrder: 0,
          })
          .onConflictDoUpdate({
            target: [accounts.connectionId, accounts.externalId],
            set: {
              balance: targetBalance,
              balanceDate: targetBalanceDate,
              currentBalance: targetCurrentBalance,
              availableBalance: targetAvailableBalance,
              institution: await encryptField(sfAccount.org.name, dek),
              currency: (sfAccount.currency && sfAccount.currency.trim()) || 'USD',
              updatedAt: now,
            },
          })
          .returning();
      }

      externalIdToAccountId.set(sfAccount.id, upserted.id);
      accountsSynced++;

      // Trigger custom account balance alerts check
      const { checkAccountBalanceAlerts } = await import('@/lib/services/notifications');
      checkAccountBalanceAlerts(userId, upserted.id, balanceNum, dek).catch((e) => {
        logger.error('[sync] Failed to check custom account balance alerts:', e);
      });

      const wasNewAccount = !orphanedAccount && !existingExternalIds.has(sfAccount.id);
      if (wasNewAccount) {
        hasNewAccounts = true;
      }
      const acctDetail: {
        externalId: string;
        name: string;
        type: string;
        currency: string;
        balance: string;
        transactionsFetched: number;
        transactionsNew: number;
        transactionsPending: number;
        wasNewAccount: boolean;
      } = {
        externalId: sfAccount.id,
        name: sfAccount.name,
        type: inferAccountType(sfAccount),
        currency: (sfAccount.currency && sfAccount.currency.trim()) || 'USD',
        balance: formatToCents(balanceNum),
        transactionsFetched: sfAccount.transactions?.length ?? 0,
        transactionsNew: 0,
        transactionsPending: 0,
        wasNewAccount,
      };

      if (sfAccount.transactions) {
        const incomingIds = new Set(sfAccount.transactions.map((t) => t.id));
        for (const sfTx of sfAccount.transactions) {
          const amountNum = parseFloat(sfTx.amount);
          const accountId = upserted.id;

          const transactionTimestamp = sfTx.transacted_at ?? sfTx.posted;
          const dateMs = transactionTimestamp > 0 ? transactionTimestamp * 1000 : now.getTime();
          const txDate = formatInTimezone(new Date(dateMs), userTimezone);
          const txPostedDate = sfTx.posted > 0
            ? formatInTimezone(new Date(sfTx.posted * 1000), userTimezone)
            : null;

          // Encrypt sensitive fields before storing
          const txData = {
            userId: userId,
            accountId,
            externalId: sfTx.id,
            date: txDate,
            postedDate: txPostedDate,
            amount: await encryptField(formatToCents(amountNum), dek),
            description: await encryptField(sfTx.description, dek),
            payee: sfTx.payee ? await encryptField(sfTx.payee, dek) : null,
            memo: sfTx.memo ? await encryptField(sfTx.memo, dek) : null,
            pending: sfTx.pending ?? false,
          };

          // Keep plaintext for rule matching
          rawTxData.push({
            externalId: sfTx.id,
            accountId,
            description: sfTx.description,
            payee: sfTx.payee ?? null,
            memo: sfTx.memo ?? null,
            amount: String(amountNum),
          });

          // Check if transaction already exists BEFORE upserting (matches unique constraint on accountId + externalId)
          const [existingTx] = await getDb()
            .select({ id: transactions.id })
            .from(transactions)
            .where(
              and(
                eq(transactions.userId, userId),
                eq(transactions.accountId, accountId),
                eq(transactions.externalId, sfTx.id)
              )
            )
            .limit(1);

          await getDb()
            .insert(transactions)
            .values(txData)
            .onConflictDoUpdate({
              target: [transactions.accountId, transactions.externalId],
              set: {
                date: sql`CASE WHEN ${transactions.dateOverridden} THEN ${transactions.date} ELSE ${txData.date} END`,
                amount: txData.amount,
                pending: sfTx.pending ?? false,
                description: txData.description,
                postedDate: txPostedDate,
                updatedAt: now,
              },
            });

          if (existingTx) {
            transactionsUpdated++;
          } else {
            transactionsNew++;
            acctDetail.transactionsNew++;

            // Custom transaction alerts check
            const { checkTransactionAlerts } = await import('@/lib/services/notifications');
            checkTransactionAlerts(userId, {
              externalId: sfTx.id,
              accountId,
              description: sfTx.description,
              payee: sfTx.payee ?? null,
              memo: sfTx.memo ?? null,
              amount: String(amountNum),
              date: txDate,
            }).catch((e) => {
              logger.error('[sync] Failed to run custom transaction alert checks:', e);
            });

            // Transaction alert check (skip for hidden/excluded accounts)
            if (upserted.isHidden || upserted.isExcludedFromNetWorth) {
              // skip
            } else if (settings?.notifyLargeTransactions) {
              const absAmount = Math.abs(amountNum);
              if (absAmount >= (settings.largeTransactionThreshold ?? 100)) {
                const decDesc = sfTx.description;
                const encodedDesc = encodeURIComponent(decDesc || '');
                const linkUrl = `/transactions?search=${encodedDesc}&startDate=${txDate}&endDate=${txDate}`;
                const { sendPushNotification } = await import('@/lib/services/notifications');
                sendPushNotification(
                  userId,
                  `Transaction Alert`,
                  `New transaction of $${absAmount.toFixed(2)} at ${decDesc}.`,
                  linkUrl,
                  'large_transaction',
                  `large_tx:${sfTx.id}`
                ).catch((e) => {
                  logger.error('[sync] Failed to send transaction notification:', e);
                });
              }
            }
          }
          if (sfTx.pending) {
            acctDetail.transactionsPending++;
          }
        }
      }

      accountDetails.push(acctDetail);
    }

    logger.info(`${LOG_TAG} Accounts and transactions processed`, {
      connectionId,
      accountsSynced,
      transactionsNew,
      transactionsUpdated,
      durationMs: ms(startedAt),
    });

    // Apply categorization rules using in-memory plaintext data
    if (rawTxData.length > 0) {
      // Read back IDs and existing categoryIds from DB
      const syncedTxnsWithIds = await getDb()
        .select({
          id: transactions.id,
          externalId: transactions.externalId,
          categoryId: transactions.categoryId,
        })
        .from(transactions)
        .where(
          and(
            eq(transactions.userId, userId),
            inArray(
              transactions.externalId,
              rawTxData.map((t) => t.externalId)
            )
          )
        );

      // Merge plaintext descriptions back for rule matching
      const syncedWithPlaintext = syncedTxnsWithIds.map((dbTx) => {
        const raw = rawTxData.find((r) => r.externalId === dbTx.externalId);
        return {
          id: dbTx.id,
          description: raw?.description ?? '',
          payee: raw?.payee ?? null,
          memo: raw?.memo ?? null,
          amount: raw?.amount ?? '0',
          categoryId: dbTx.categoryId,
        };
      });

      const uncategorized = syncedWithPlaintext.filter((t) => !t.categoryId);
      let ruleCategorizedTxIds = new Set<string>();
      if (syncedWithPlaintext.length > 0) {
        const ruleResults = await applyRulesToTransactions(syncedWithPlaintext, userId, dek);
        ruleCategorizedTxIds = new Set(
          Array.from(ruleResults.entries())
            .filter(([, action]) => action.shouldUpdateCategory && action.categoryId)
            .map(([txId]) => txId)
        );
        logger.info(`${LOG_TAG} Categorization rules applied`, {
          connectionId,
          transactionsEvaluated: syncedWithPlaintext.length,
          matchedByRules: ruleResults.size,
          durationMs: ms(startedAt),
        });
        for (const [txId, action] of ruleResults) {
          if (action.shouldUpdateCategory) {
            const updateData: Record<string, unknown> = { updatedAt: new Date() };
            if (action.categoryId) updateData.categoryId = action.categoryId;
            if (action.payee) {
              updateData.payee = await encryptField(action.payee, dek);
            }
            if (action.reviewed !== null) updateData.reviewed = action.reviewed;
            if (Object.keys(updateData).length > 1) {
              await getDb()
                .update(transactions)
                .set(updateData)
                .where(and(eq(transactions.id, txId), eq(transactions.userId, userId)));
            }
          }

          if (action.shouldUpdateTags) {
            if (action.overrideExisting) {
              await getDb()
                .delete(transactionTags)
                .where(eq(transactionTags.transactionId, txId));
            }
            if (action.setTagId) {
              await getDb()
                .insert(transactionTags)
                .values({ transactionId: txId, tagId: action.setTagId })
                .onConflictDoNothing();
            }
          }
        }
      } else {
        logger.debug(`${LOG_TAG} No uncategorized transactions to apply rules to`, { connectionId });
      }

      // Auto-trigger AI analysis if user has it enabled, scoped to transactions that remain uncategorized
      const remainingUncategorized = uncategorized.filter((t) => !ruleCategorizedTxIds.has(t.id));
      if (remainingUncategorized.length > 0) {
        try {
          const userSettingsRow = await getDb()
            .select()
            .from(userSettings)
            .where(eq(userSettings.userId, userId))
            .limit(1);

          if (
            userSettingsRow.length > 0 &&
            userSettingsRow[0].aiEnabled !== false &&
            userSettingsRow[0].aiSuggestionsEnabled !== false &&
            userSettingsRow[0].aiAutoAnalyze
          ) {
            logger.info(`${LOG_TAG} Auto-triggering AI analysis after sync`, { connectionId, userId, count: remainingUncategorized.length });
            try {
              const { startAiAnalysis } = await import('@/lib/services/ai-analysis-runner');
              const started = startAiAnalysis(userId, {
                dek,
                transactionIds: remainingUncategorized.map((t) => t.id),
              });
              logger.info(`${LOG_TAG} AI auto-analysis ${started}`, { connectionId, userId });
            } catch (err) {
              logger.error(`${LOG_TAG} AI analysis failed to start (non-fatal)`, { connectionId, userId, error: String(err) });
            }
          }
        } catch (err) {
          logger.debug(`${LOG_TAG} AI auto-categorization check failed (non-fatal)`, {
            connectionId,
            userId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    await getDb()
      .update(simplifinConnections)
      .set({
        lastSyncAt: now,
        lastSyncStatus: 'ok',
        lastSyncError: null,
      })
      .where(eq(simplifinConnections.id, connectionId));

    const transactionsFetched = data.accounts.reduce(
      (sum, a) => sum + (a.transactions?.length ?? 0),
      0
    );

    const detailsEncrypted = await encryptField(JSON.stringify(accountDetails), dek);

    await getDb()
      .update(syncLogs)
      .set({
        status: 'success',
        completedAt: now,
        accountsSynced: String(accountsSynced),
        transactionsFetched: String(transactionsFetched),
        transactionsNew: String(transactionsNew),
        durationMs: String(Date.now() - log.startedAt.getTime()),
        details: detailsEncrypted,
      })
      .where(eq(syncLogs.id, log.id));

    const today = new Date().toISOString().split('T')[0];
    await createNetWorthSnapshot(userId, dek, today);
    logger.debug(`${LOG_TAG} Net worth snapshot created`, { userId, date: today, durationMs: ms(startedAt) });

    await createAccountSnapshots(userId, dek, today);
    logger.debug(`${LOG_TAG} Account snapshots created`, { userId, date: today, durationMs: ms(startedAt) });

    // Refresh goal allocations, milestone alerts, and daily allocation history snapshots (non-fatal)
    import('@/lib/services/goal-allocation').then(async ({ updateGoalAllocations, snapshotAllocationsToHistory }) => {
      // Pass the DEK explicitly: this runs in the background and for cron
      // syncs there is no request scope, so getSessionDEK() (auth()) would throw.
      await updateGoalAllocations(userId, dek);
      await snapshotAllocationsToHistory(userId, dek);
    }).catch((err) => {
      logger.error(`${LOG_TAG} Failed to update goal allocations (non-fatal):`, err);
    });

    for (const sfAccount of data.accounts) {
      const accountId = externalIdToAccountId.get(sfAccount.id);
      if (!accountId) continue;

      const earliestTx = await getEarliestTransactionDate(accountId);
      if (!earliestTx) continue;

      const toDate = new Date(now);
      toDate.setDate(toDate.getDate() - 1);
      const toDateStr = toDate.toISOString().split('T')[0];

      if (earliestTx < toDateStr) {
        const result = await generateHistoricalAccountSnapshots(
          accountId,
          userId,
          earliestTx,
          toDateStr,
          dek,
          startDate.toISOString().split('T')[0]
        );
        if (result.syntheticCount > 0) {
          logger.info(`${LOG_TAG} Backfilled synthetic snapshots`, {
            accountId,
            externalId: sfAccount.id,
            syntheticCount: result.syntheticCount,
            range: { from: earliestTx, to: toDateStr },
          });
        }
      }
    }

    if (hasNewAccounts) {
      const { recalculateNetWorthSnapshots } = await import('@/lib/services/account-history');
      await recalculateNetWorthSnapshots(userId, dek);
      logger.info(`${LOG_TAG} Recalculated net worth snapshots historically for new accounts`, { userId });
    }

    // Automatically delete pending transactions older than 30 days if enabled
    await deleteOldPendingTransactions(userId).catch((err) => {
      logger.error(`${LOG_TAG} Failed to delete old pending transactions (non-fatal):`, err);
    });

    // Invalidate search cache BEFORE rebuilding summary tables so rebuilders read fresh DB state
    if (transactionsNew > 0 || transactionsUpdated > 0) {
      invalidateUserSearchCache(userId);
    }

    // Rebuild summary tables (coalesced); wait for the fresh data before running alerts
    const summariesReady = triggerUserSummariesRebuild(userId, dek);

    // Trigger custom cash flow alerts check
    const { checkCashFlowAlerts, checkRecurringPriceChangesAndNotify, checkUpcomingBillsAndNotify, checkMonthlySummaryAndNotify, healSyncAlerts } = await import('@/lib/services/notifications');
    await summariesReady;
    checkCashFlowAlerts(userId, dek).catch((e) => {
      logger.error('[sync] Failed to check cash flow alerts:', e);
    });

    // R1: re-arm sync-failure alerts now that this connection synced OK, and
    // mark the resolved sync_error inbox rows read.
    healSyncAlerts(userId, connectionId).catch((e) => {
      logger.debug('[sync] Failed to heal sync alerts (non-fatal):', e);
    });

    // R12a: month-boundary cash flow summary (fires at most once per month).
    checkMonthlySummaryAndNotify(userId, dek).catch((e) => {
      logger.error('[sync] Failed to check monthly summary:', e);
    });

    // Run recurring transaction detection, price alerts & bill reminders (non-fatal)
    if (transactionsNew + transactionsUpdated > 0) {
      if (activeDetectionUsers.has(userId)) {
        logger.info(`${LOG_TAG} Skipping recurring detection (concurrent sync already running)`, { userId: userId });
      } else {
        try {
          const { detectRecurringTransactions } = await import('@/lib/services/recurring-detection');
          activeDetectionUsers.add(userId);
          detectRecurringTransactions(userId, dek)
            .then(() => checkRecurringPriceChangesAndNotify(userId, dek))
            .then(() => checkUpcomingBillsAndNotify(userId, dek))
            .catch((err) => {
              logger.warn(`${LOG_TAG} Recurring detection failed (non-fatal):`, err);
            })
            .finally(() => {
              activeDetectionUsers.delete(userId);
            });
        } catch (err) {
          activeDetectionUsers.delete(userId);
          logger.warn(`${LOG_TAG} Failed to load recurring detection:`, err);
        }
      }
    }



    const totalDurationMs = Date.now() - startedAt;

    logger.info(`${LOG_TAG} Sync completed successfully`, {
      connectionId,
      accountsSynced,
      transactionsFetched,
      transactionsNew,
      transactionsUpdated,
      totalDurationMs,
    });

    return {
      status: 'success',
      accountsSynced,
      transactionsFetched,
      transactionsNew,
      transactionsUpdated,
      details: accountDetails,
      durationMs: totalDurationMs,
    };
  } catch (err) {
    let errorMessage = err instanceof Error ? err.message : String(err);

    if (errorMessage.includes('Decryption failed')) {
      errorMessage =
        'SimpleFIN connection key mismatch. Please delete and reconnect using a new SimpleFIN Bridge API key.';
    }

    await getDb()
      .update(syncLogs)
      .set({
        status: 'error',
        completedAt: new Date(),
        errorMessage,
        durationMs: String(Date.now() - log.startedAt.getTime()),
      })
      .where(eq(syncLogs.id, log.id));

    await getDb()
      .update(simplifinConnections)
      .set({
        lastSyncStatus: 'error',
        lastSyncError: errorMessage,
      })
      .where(eq(simplifinConnections.id, connectionId));

    logger.error(`${LOG_TAG} Sync failed`, {
      connectionId,
      error: errorMessage,
      durationMs: ms(startedAt),
    });

    return {
      status: 'error',
      accountsSynced: 0,
      transactionsFetched: 0,
      transactionsNew: 0,
      transactionsUpdated: 0,
      errorMessage,
      details: [],
      durationMs: Date.now() - startedAt,
    };
  }
}

function inferAccountType(sfAccount: { name: string }): string {
  const name = sfAccount.name.toLowerCase();
  if (name.includes('mortgage')) return 'mortgage';
  if (name.includes('student')) return 'studentloan';
  if (name.includes('auto loan') || name.includes('car loan')) return 'autoloan';
  if (name.includes('heloc')) return 'heloc';
  if (name.includes('credit')) return 'credit';
  if (name.includes('loan')) return 'loan';
  if (name.includes('savings') || name.includes('save')) return 'savings';
  if (name.includes('investment') || name.includes('brokerage')) return 'investment';
  if (name.includes('checking') || name.includes('deposit')) return 'checking';
  return 'other';
}

