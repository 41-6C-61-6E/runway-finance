import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { transactions, accounts, categories, transactionTags, tags } from '@/lib/db/schema';
import { eq, and, inArray } from 'drizzle-orm';
import { PatchTransactionSchema } from '@/lib/validations/transaction';
import { sanitizeText } from '@/lib/utils/sanitize';
import { logger } from '@/lib/logger';
import { getSessionDEK } from '@/lib/crypto-context';
import { decryptField, decryptRow, encryptRow, decryptRows } from '@/lib/crypto';
import { updateCategorySpendingSummaries, updateCategoryIncomeSummaries, updateMonthlyCashFlowSummaries, triggerUserSummariesRebuild } from '@/lib/services/sync';
import { invalidateUserSearchCache } from '@/lib/services/search-cache';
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

  logger.info('Fetching transaction', { transactionId: id });

  const result = await getDb()
    .select({
      transaction: transactions,
      accountName: accounts.name,
      category: {
        id: categories.id,
        name: categories.name,
        color: categories.color,
      },
    })
    .from(transactions)
    .leftJoin(accounts, eq(transactions.accountId, accounts.id))
    .leftJoin(categories, eq(transactions.categoryId, categories.id))
    .where(and(eq(transactions.id, id), eq(transactions.userId, userId), eq(transactions.deleted, false)))
    .limit(1);

  if (result.length === 0) {
    logger.warn('Transaction not found', { transactionId: id });
    return NextResponse.json(
      { error: 'not_found', message: 'Transaction not found' },
      { status: 404 }
    );
  }

  const row = result[0];

  // Decrypt transaction fields
  const decryptedTx = await decryptRow('transactions', row.transaction, dek);

  // Decrypt account name if present
  let accountName: string | null = null;
  if (row.accountName) {
    accountName = await decryptField(row.accountName, dek);
  }

  // Decrypt category name if present
  let category = row.category;
  if (category?.name) {
    category = { ...category, name: await decryptField(category.name, dek) };
  }

  // Fetch tags for this transaction
  const tagRows = await getDb()
    .select({ tagId: tags.id, tagName: tags.name, tagColor: tags.color })
    .from(transactionTags)
    .leftJoin(tags, eq(transactionTags.tagId, tags.id))
    .where(eq(transactionTags.transactionId, id));

  const txTags = await Promise.all(
    tagRows.map(async (r) => ({
      id: r.tagId,
      name: r.tagName ? await decryptField(r.tagName, dek) : '',
      color: r.tagColor,
    }))
  );

  return NextResponse.json({
    ...decryptedTx,
    accountName: accountName ?? null,
    category: category ?? null,
    tags: txTags,
  });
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
  const dek = await getSessionDEK();
  const { id } = await params;

  const body = await request.json();
  const parsed = PatchTransactionSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'invalid_data', message: 'Invalid transaction data', details: parsed.error.issues },
      { status: 400 }
    );
  }

  const {
    categoryId,
    payee,
    notes,
    memo,
    reviewed,
    ignored,
    description,
    amount,
    date,
    postedDate,
    accountingMonth,
    pending,
    tagIds,
  } = parsed.data;

  const [existing] = await getDb()
    .select()
    .from(transactions)
    .where(and(eq(transactions.id, id), eq(transactions.userId, userId)))
    .limit(1);

  if (!existing) {
    logger.warn('Transaction not found for PATCH', { transactionId: id });
    return NextResponse.json(
      { error: 'not_found', message: 'Transaction not found' },
      { status: 404 }
    );
  }

  const changedFields: string[] = [];
  if (categoryId !== undefined) changedFields.push('categoryId');
  if (payee !== undefined) changedFields.push('payee');
  if (notes !== undefined) changedFields.push('notes');
  if (memo !== undefined) changedFields.push('memo');
  if (reviewed !== undefined) changedFields.push('reviewed');
  if (ignored !== undefined) changedFields.push('ignored');
  if (description !== undefined) changedFields.push('description');
  if (amount !== undefined) changedFields.push('amount');
  if (date !== undefined) changedFields.push('date');
  if (postedDate !== undefined) changedFields.push('postedDate');
  if (accountingMonth !== undefined) changedFields.push('accountingMonth');
  if (pending !== undefined) changedFields.push('pending');
  logger.info('Updating transaction', { transactionId: id, changedFields });

  if (amount !== undefined) {
    // Check if this transaction is a split parent
    const childCheck = await getDb()
      .select({ id: transactions.id })
      .from(transactions)
      .where(and(eq(transactions.parentId, id), eq(transactions.deleted, false)))
      .limit(1);

    if (childCheck.length > 0 && categoryId === undefined) {
      return NextResponse.json(
        {
          error: 'has_splits',
          message: 'Cannot edit amount of a split transaction directly. Please edit the split or revert it first.',
        },
        { status: 400 }
      );
    }

    // Check if this transaction is a split child
    if (existing.parentId) {
      const parentRow = await getDb()
        .select()
        .from(transactions)
        .where(eq(transactions.id, existing.parentId))
        .limit(1);

      if (parentRow.length > 0) {
        const parentAmt = parseFloat(await decryptField(parentRow[0].amount, dek)) || 0;
        const siblingRows = await getDb()
          .select()
          .from(transactions)
          .where(and(eq(transactions.parentId, existing.parentId), eq(transactions.deleted, false)));

        let newSumCents = Math.round((parseFloat(amount) || 0) * 100);
        for (const sib of siblingRows) {
          if (sib.id !== id) {
            const sibAmt = parseFloat(await decryptField(sib.amount, dek)) || 0;
            newSumCents += Math.round(sibAmt * 100);
          }
        }

        const parentCents = Math.round(parentAmt * 100);
        const parentAbsCents = Math.abs(parentCents);
        if (newSumCents !== parentCents && Math.abs(newSumCents) !== parentAbsCents) {
          return NextResponse.json(
            {
              error: 'split_sum_mismatch',
              message: `Split amounts must sum to the parent transaction amount ($${Math.abs(parentAmt).toFixed(2)}).`,
            },
            { status: 400 }
          );
        }
      }
    }
  }

  // Sanitize and encrypt text fields
  const updateData: Record<string, unknown> = { updatedAt: new Date() };
  if (payee !== undefined) updateData.payee = sanitizeText(payee, 200);
  if (notes !== undefined) updateData.notes = sanitizeText(notes, 2000);
  if (memo !== undefined) updateData.memo = sanitizeText(memo, 500);
  if (reviewed !== undefined) updateData.reviewed = reviewed;
  if (ignored !== undefined) updateData.ignored = ignored;
  if (description !== undefined) updateData.description = sanitizeText(description, 500);
  if (amount !== undefined) updateData.amount = amount;
  if (date !== undefined) {
    updateData.date = date;
    if (date !== existing.date) {
      updateData.dateOverridden = true;
    }
  }
  if (postedDate !== undefined) updateData.postedDate = postedDate;
  if (accountingMonth !== undefined) updateData.accountingMonth = accountingMonth;
  if (pending !== undefined) updateData.pending = pending;

  let updated: any;
  await getDb().transaction(async (tx) => {
    if (categoryId !== undefined) {
      updateData.categoryId = categoryId;
      updateData.categorizedByAi = false;

      const childCheck = await tx
        .select({ id: transactions.id })
        .from(transactions)
        .where(and(eq(transactions.parentId, id), eq(transactions.deleted, false)))
        .limit(1);
      if (childCheck.length > 0) {
        // Soft-delete split children when re-categorizing parent
        await tx
          .update(transactions)
          .set({ deleted: true, updatedAt: new Date() })
          .where(eq(transactions.parentId, id));
        updateData.ignored = false;
      }
    }

    const encrypted = await encryptRow('transactions', updateData, dek);
    const [res] = await tx
      .update(transactions)
      .set(encrypted)
      .where(eq(transactions.id, id))
      .returning();
    updated = res;

    if (accountingMonth !== undefined) {
      await tx
        .update(transactions)
        .set({ accountingMonth, updatedAt: new Date() })
        .where(and(eq(transactions.parentId, id), eq(transactions.deleted, false)));
    }

    // Replace tags if provided (scoped to user's tags to prevent IDOR)
    if (tagIds !== undefined) {
      await tx.delete(transactionTags).where(eq(transactionTags.transactionId, id));
      if (tagIds.length > 0) {
        const userTags = await tx
          .select({ id: tags.id })
          .from(tags)
          .where(and(eq(tags.userId, userId), inArray(tags.id, tagIds)));
        const validTagIds = new Set(userTags.map((t) => t.id));
        const safeTagIds = tagIds.filter((t) => validTagIds.has(t));
        if (safeTagIds.length > 0) {
          await tx.insert(transactionTags).values(
            safeTagIds.map((tagId) => ({ transactionId: id, tagId }))
          );
        }
      }
    }
  });

  invalidateUserSearchCache(userId);
  invalidateUserServerCache(userId);

  // Rebuild summaries since categories/transactions changed (coalesced background task)
  if (dek) {
    void triggerUserSummariesRebuild(userId, dek);
  }

  return NextResponse.json(updated);
}

export async function DELETE(_request: Request, { params }: { params: Promise<{ id: string }> }) {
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

  logger.info('Soft deleting transaction', { transactionId: id });

  const [existing] = await getDb()
    .select()
    .from(transactions)
    .where(and(eq(transactions.id, id), eq(transactions.userId, userId), eq(transactions.deleted, false)))
    .limit(1);

  if (!existing) {
    logger.warn('Transaction not found for DELETE', { transactionId: id });
    return NextResponse.json(
      { error: 'not_found', message: 'Transaction not found' },
      { status: 404 }
    );
  }

  let updated: any;
  await getDb().transaction(async (tx) => {
    // Soft-delete any child split transactions as well
    await tx
      .update(transactions)
      .set({ deleted: true, updatedAt: new Date() })
      .where(eq(transactions.parentId, id));

    // If this transaction is a split child, auto-revert split by restoring parent ignored = false and deleting sibling splits
    if (existing.parentId) {
      await tx
        .update(transactions)
        .set({ ignored: false, updatedAt: new Date() })
        .where(eq(transactions.id, existing.parentId));

      await tx
        .update(transactions)
        .set({ deleted: true, updatedAt: new Date() })
        .where(eq(transactions.parentId, existing.parentId));
    }

    const [res] = await tx
      .update(transactions)
      .set({ deleted: true, updatedAt: new Date() })
      .where(eq(transactions.id, id))
      .returning();
    updated = res;
  });

  invalidateUserSearchCache(userId);
  invalidateUserServerCache(userId);

  // Rebuild summaries since categories/transactions changed (coalesced background task)
  if (dek) {
    void triggerUserSummariesRebuild(userId, dek);
  }

  return NextResponse.json(updated);
}
