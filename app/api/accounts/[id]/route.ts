import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { accounts, accountTags, tags, simplifinConnections, plaidConnections, accountSnapshots, holdingSnapshots } from '@/lib/db/schema';
import { eq, and, or } from 'drizzle-orm';
import { logger } from '@/lib/logger';
import { getSessionDEK } from '@/lib/crypto-context';
import { decryptRow, encryptRow, decryptField, encryptField } from '@/lib/crypto';
import {
  createAccountSnapshots,
  createNetWorthSnapshot,
  updateCategoryIncomeSummaries,
  updateCategorySpendingSummaries,
  updateMonthlyCashFlowSummaries,
} from '@/lib/services/sync';
import { recalculateNetWorthSnapshots } from '@/lib/services/account-history';
import { MODEL_SNAPSHOT_TYPES } from '@/lib/utils/account-scope';
import { formatToCents } from '@/lib/utils/format';
import { invalidateUserServerCache } from '@/lib/server-cache';

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json(
      { error: 'unauthenticated', message: 'Authentication required' },
      { status: 401 }
    );
  }

  const userId = session.user.id;
  const dek = await getSessionDEK();
  const { id } = await params;

  try {
    const db = getDb();
    const [account] = await db
      .select()
      .from(accounts)
      .where(and(eq(accounts.id, id), eq(accounts.userId, userId)))
      .limit(1);

    if (!account) {
      return NextResponse.json(
        { error: 'not_found', message: 'Account not found' },
        { status: 404 }
      );
    }

    const decrypted = await decryptRow('accounts', account as Record<string, unknown>, dek);

    // Fetch tags for this account
    const tagRows = await db
      .select({ tagId: tags.id, tagName: tags.name, tagColor: tags.color })
      .from(accountTags)
      .leftJoin(tags, eq(accountTags.tagId, tags.id))
      .where(eq(accountTags.accountId, id));

    const acctTags = await Promise.all(
      tagRows.map(async (r) => ({
        id: r.tagId,
        name: r.tagName ? await decryptField(r.tagName, dek) : '',
        color: r.tagColor,
      }))
    );

    return NextResponse.json({ ...decrypted, tags: acctTags });
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : String(error);
    logger.error('Failed to get account', { accountId: id, error: errMsg });
    return NextResponse.json(
      { error: 'query_failed', message: errMsg },
      { status: 500 }
    );
  }
}

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json(
      { error: 'unauthenticated', message: 'Authentication required' },
      { status: 401 }
    );
  }

  const userId = session.user.id;
  const { id } = await params;

  const db = getDb();
  const [account] = await db
    .select()
    .from(accounts)
    .where(and(eq(accounts.id, id), eq(accounts.userId, userId)))
    .limit(1);

  if (!account) {
    return NextResponse.json(
      { error: 'not_found', message: 'Account not found' },
      { status: 404 }
    );
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: 'validation_error', message: 'Invalid request body' },
      { status: 400 }
    );
  }

  const dek = await getSessionDEK();
  let updateData: Record<string, unknown> = {};
  if (body.name !== undefined) updateData.name = body.name;
  if (body.isHidden !== undefined) updateData.isHidden = body.isHidden;
  if (body.isExcludedFromNetWorth !== undefined) updateData.isExcludedFromNetWorth = body.isExcludedFromNetWorth;
  if (body.displayOrder !== undefined) updateData.displayOrder = body.displayOrder;
  if (body.type !== undefined) updateData.type = body.type;
  if (body.balance !== undefined) {
    const parsedBal = typeof body.balance === 'number' ? body.balance : parseFloat(String(body.balance));
    if (!Number.isFinite(parsedBal)) {
      return NextResponse.json(
        { error: 'validation_error', message: 'Invalid balance value' },
        { status: 400 }
      );
    }
    updateData.balance = formatToCents(parsedBal);
    updateData.balanceDate = new Date();
  }
  if (body.metadata !== undefined) updateData.metadata = body.metadata;
  if (body.connectionId !== undefined) updateData.connectionId = body.connectionId;
  if (body.plaidConnectionId !== undefined) updateData.plaidConnectionId = body.plaidConnectionId;

  const hasTagUpdate = body.tagIds !== undefined;

  if (Object.keys(updateData).length === 0 && !hasTagUpdate) {
    logger.warn('No valid fields to update for account', { accountId: id });
    return NextResponse.json(
      { error: 'validation_error', message: 'No valid fields to update' },
      { status: 400 }
    );
  }

  if (body.connectionId === null && account.connectionId) {
    const [conn] = await getDb()
      .select()
      .from(simplifinConnections)
      .where(eq(simplifinConnections.id, account.connectionId))
      .limit(1);

    if (conn) {
      const disabled = conn.disabledAccounts || [];
      if (account.externalId && !disabled.includes(account.externalId)) {
        const updatedDisabled = [...disabled, account.externalId];
        await getDb()
          .update(simplifinConnections)
          .set({ disabledAccounts: updatedDisabled })
          .where(eq(simplifinConnections.id, conn.id));
        logger.info('Disabled sync for unlinked SimpleFIN account', {
          accountId: id,
          connectionId: conn.id,
          externalId: account.externalId,
        });
      }
    }
  }

  if (body.plaidConnectionId === null && account.plaidConnectionId) {
    const [conn] = await getDb()
      .select()
      .from(plaidConnections)
      .where(eq(plaidConnections.id, account.plaidConnectionId))
      .limit(1);

    if (conn) {
      const disabled = conn.disabledAccounts || [];
      if (account.externalId && !disabled.includes(account.externalId)) {
        const updatedDisabled = [...disabled, account.externalId];
        await getDb()
          .update(plaidConnections)
          .set({ disabledAccounts: updatedDisabled })
          .where(eq(plaidConnections.id, conn.id));
        logger.info('Disabled sync for unlinked Plaid account', {
          accountId: id,
          connectionId: conn.id,
          externalId: account.externalId,
        });
      }
    }
  }

  if (typeof body.connectionId === 'string' && body.connectionId) {
    const [conn] = await getDb()
      .select()
      .from(simplifinConnections)
      .where(
        and(
          eq(simplifinConnections.id, body.connectionId),
          eq(simplifinConnections.userId, userId)
        )
      )
      .limit(1);

    if (conn) {
      const disabled = conn.disabledAccounts || [];
      if (account.externalId && disabled.includes(account.externalId)) {
        const updatedDisabled = disabled.filter((id) => id !== account.externalId);
        await getDb()
          .update(simplifinConnections)
          .set({ disabledAccounts: updatedDisabled })
          .where(eq(simplifinConnections.id, conn.id));
        logger.info('Enabled sync for re-linked SimpleFIN account', {
          accountId: id,
          connectionId: conn.id,
          externalId: account.externalId,
        });
      }
    }
  }

  if (typeof body.plaidConnectionId === 'string' && body.plaidConnectionId) {
    const [conn] = await getDb()
      .select()
      .from(plaidConnections)
      .where(
        and(
          eq(plaidConnections.id, body.plaidConnectionId),
          eq(plaidConnections.userId, userId)
        )
      )
      .limit(1);

    if (conn) {
      const disabled = conn.disabledAccounts || [];
      if (account.externalId && disabled.includes(account.externalId)) {
        const updatedDisabled = disabled.filter((id) => id !== account.externalId);
        await getDb()
          .update(plaidConnections)
          .set({ disabledAccounts: updatedDisabled })
          .where(eq(plaidConnections.id, conn.id));
        logger.info('Enabled sync for re-linked Plaid account', {
          accountId: id,
          connectionId: conn.id,
          externalId: account.externalId,
        });
      }
    }
  }

  let updated = account;
  if (Object.keys(updateData).length > 0) {
    updateData = await encryptRow('accounts', updateData, dek);
    const changedFields = Object.keys(updateData);
    logger.info('Updating account fields', { accountId: id, changedFields });

    const [updatedRow] = await getDb()
      .update(accounts)
      .set(updateData)
      .where(eq(accounts.id, id))
      .returning();

    if (!updatedRow) {
      return NextResponse.json(
        { error: 'not_found', message: 'Account not found after update' },
        { status: 404 }
      );
    }
    updated = updatedRow;
  }

  // Replace tags if provided
  if (hasTagUpdate) {
    const tagIds = body.tagIds as string[];
    logger.info('Updating account tags', { accountId: id, tagIds });
    await getDb().delete(accountTags).where(eq(accountTags.accountId, id));
    if (tagIds.length > 0) {
      await getDb().insert(accountTags).values(
        tagIds.map((tagId) => ({ accountId: id, tagId }))
      );
    }
  }

  const decrypted = await decryptRow('accounts', updated, dek);

  // Fetch updated tags to return
  const tagRows = await getDb()
    .select({ tagId: tags.id, tagName: tags.name, tagColor: tags.color })
    .from(accountTags)
    .leftJoin(tags, eq(accountTags.tagId, tags.id))
    .where(eq(accountTags.accountId, id));

  const acctTags = await Promise.all(
    tagRows.map(async (r) => ({
      id: r.tagId,
      name: r.tagName ? await decryptField(r.tagName, dek) : '',
      color: r.tagColor,
    }))
  );

  const decryptedWithTags = { ...decrypted, tags: acctTags };

  if (body.metadata !== undefined && updated) {
    const meta = typeof decrypted.metadata === 'string' ? JSON.parse(decrypted.metadata) : (decrypted.metadata || {});
    // Run historical snapshots regeneration in background
    (async () => {
      try {
        if ((MODEL_SNAPSHOT_TYPES as readonly string[]).includes(decrypted.type)) {
          const { readApiConfig } = await import('@/lib/services/manual-accounts');
          const { generateAssetHistorySnapshots } = await import('@/lib/services/asset-estimator');
          const apiConfig = await readApiConfig(userId);
          const oldDecrypted = await decryptRow('accounts', account, dek);
          const oldMeta = typeof oldDecrypted.metadata === 'string' ? JSON.parse(oldDecrypted.metadata) : (oldDecrypted.metadata || {});
          await generateAssetHistorySnapshots(
            id,
            userId,
            decrypted.type,
            meta,
            apiConfig,
            dek,
            oldMeta.purchaseDate as string | undefined,
            oldMeta.purchasePrice as number | undefined
          );
        } else {
          const { isInvestmentAccount } = await import('@/lib/utils/account-scope');
          if (isInvestmentAccount(decrypted.type)) {
            const { userSettings } = await import('@/lib/db/schema');
            const [settings] = await getDb()
              .select({ showSyntheticData: userSettings.showSyntheticData })
              .from(userSettings)
              .where(eq(userSettings.userId, userId))
              .limit(1);
            const showSynthetic = settings?.showSyntheticData as Record<string, boolean> | null;
            const investmentsEnabled = showSynthetic?.global !== false && showSynthetic?.investments !== false;

            if (investmentsEnabled) {
              const { generateHistoricalAccountSnapshots, recalculateNetWorthSnapshots, getAccountEarliestCalculationDate } = await import('@/lib/services/account-history');
              const today = new Date().toISOString().split('T')[0];
              const fromDate = await getAccountEarliestCalculationDate(
                id,
                userId,
                decrypted.metadata,
                dek
              );
              await generateHistoricalAccountSnapshots(
                id,
                userId,
                fromDate,
                today,
                dek
              );
              await recalculateNetWorthSnapshots(userId, dek);
            }
          }
        }
      } catch (err) {
        logger.error(`Failed to regenerate history snapshots on PATCH in background for account ${id}`, {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    })();
  }

  if (
    body.isHidden !== undefined ||
    body.isExcludedFromNetWorth !== undefined ||
    body.balance !== undefined ||
    body.type !== undefined
  ) {
    const today = new Date().toISOString().split('T')[0];
    const shouldRecalcHistory =
      body.isHidden !== undefined ||
      body.isExcludedFromNetWorth !== undefined ||
      body.type !== undefined;
    Promise.all([
      createAccountSnapshots(userId, dek, today),
      shouldRecalcHistory
        ? recalculateNetWorthSnapshots(userId, dek)
        : createNetWorthSnapshot(userId, dek, today, { skipNotifications: true }),
      updateMonthlyCashFlowSummaries(userId, dek),
      updateCategorySpendingSummaries(userId, dek),
      updateCategoryIncomeSummaries(userId, dek),
    ]).catch((err) => {
      logger.error('Error in background sync/recalc after account PATCH', {
        accountId: id,
        userId,
        error: err instanceof Error ? err.message : String(err),
      });
    });

    import('@/lib/services/goal-allocation').then(({ updateGoalAllocations }) => {
      return updateGoalAllocations(userId);
    }).catch(() => {});

    invalidateUserServerCache(userId);
  }

  return NextResponse.json(decryptedWithTags);
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json(
      { error: 'unauthenticated', message: 'Authentication required' },
      { status: 401 }
    );
  }

  const userId = session.user.id;
  const { id } = await params;

  const [account] = await getDb()
    .select()
    .from(accounts)
    .where(and(eq(accounts.id, id), eq(accounts.userId, userId)))
    .limit(1);

  if (!account) {
    return NextResponse.json(
      { error: 'not_found', message: 'Account not found' },
      { status: 404 }
    );
  }

  if (request.headers.get('X-Confirm-Delete') !== 'true') {
    return NextResponse.json(
      { error: 'confirmation_required', message: 'Include X-Confirm-Delete: true header' },
      { status: 400 }
    );
  }

  const dek = await getSessionDEK();

  // Delete the account and cascade cleanup of snapshots, tags, and cross-linked metadata
  const db = getDb();
  await db.transaction(async (tx) => {
    // Clean up cross-linked mortgage / property metadata (decrypting first!)
    if (account.type === 'mortgage') {
      const userAccts = await tx
        .select()
        .from(accounts)
        .where(eq(accounts.userId, userId));
      for (const a of userAccts) {
        if (!a.metadata) continue;
        let metaObj: Record<string, unknown> | null = null;
        try {
          const decryptedMeta = dek && typeof a.metadata === 'string'
            ? await decryptField(a.metadata, dek)
            : a.metadata;
          if (typeof decryptedMeta === 'string') {
            metaObj = JSON.parse(decryptedMeta) as Record<string, unknown>;
          } else if (decryptedMeta && typeof decryptedMeta === 'object') {
            metaObj = decryptedMeta as Record<string, unknown>;
          }
        } catch {
          metaObj = null;
        }
        if (metaObj && Array.isArray(metaObj.mortgageAccountIds) && metaObj.mortgageAccountIds.includes(id)) {
          metaObj.mortgageAccountIds = metaObj.mortgageAccountIds.filter((mid: unknown) => mid !== id);
          const jsonStr = JSON.stringify(metaObj);
          const updatedMeta = dek ? await encryptField(jsonStr, dek) : jsonStr;
          await tx.update(accounts).set({ metadata: updatedMeta }).where(eq(accounts.id, a.id));
        }
      }
    } else {
      const userMortgages = await tx
        .select()
        .from(accounts)
        .where(and(eq(accounts.userId, userId), eq(accounts.type, 'mortgage')));
      for (const m of userMortgages) {
        if (!m.metadata) continue;
        let mMetaObj: Record<string, unknown> | null = null;
        try {
          const decryptedMeta = dek && typeof m.metadata === 'string'
            ? await decryptField(m.metadata, dek)
            : m.metadata;
          if (typeof decryptedMeta === 'string') {
            mMetaObj = JSON.parse(decryptedMeta) as Record<string, unknown>;
          } else if (decryptedMeta && typeof decryptedMeta === 'object') {
            mMetaObj = decryptedMeta as Record<string, unknown>;
          }
        } catch {
          mMetaObj = null;
        }
        if (mMetaObj && mMetaObj.linkedPropertyId === id) {
          delete mMetaObj.linkedPropertyId;
          const jsonStr = JSON.stringify(mMetaObj);
          const updatedMeta = dek ? await encryptField(jsonStr, dek) : jsonStr;
          await tx.update(accounts).set({ metadata: updatedMeta }).where(eq(accounts.id, m.id));
        }
      }
    }

    await tx.delete(accountSnapshots).where(eq(accountSnapshots.accountId, id));
    await tx.delete(accountTags).where(eq(accountTags.accountId, id));
    await tx.delete(holdingSnapshots).where(eq(holdingSnapshots.accountId, id));
    await tx.delete(accounts).where(and(eq(accounts.id, id), eq(accounts.userId, userId)));
  });

  // Invalidate search cache
  const { invalidateUserSearchCache } = await import('@/lib/services/search-cache');
  invalidateUserSearchCache(userId);
  invalidateUserServerCache(userId);

  // Recalculate snapshots and summaries in the background
  const today = new Date().toISOString().split('T')[0];
  try {
    await Promise.all([
      createAccountSnapshots(userId, dek, today),
      recalculateNetWorthSnapshots(userId, dek),
      updateMonthlyCashFlowSummaries(userId, dek),
      updateCategorySpendingSummaries(userId, dek),
      updateCategoryIncomeSummaries(userId, dek),
    ]);
  } catch (err) {
    logger.error('Error in background sync/recalc after account DELETE', {
      accountId: id,
      userId,
      error: err instanceof Error ? err.message : String(err),
    });
  }

  import('@/lib/services/goal-allocation').then(({ updateGoalAllocations }) => {
    return updateGoalAllocations(userId);
  }).catch(() => {});

  logger.info('DELETE /api/accounts/[id]', { userId, id });
  return NextResponse.json({ success: true });
}

