import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { transactions, transactionTags, tags } from '@/lib/db/schema';
import { eq, and, inArray } from 'drizzle-orm';
import { SplitTransactionSchema } from '@/lib/validations/transaction';
import { logger } from '@/lib/logger';
import { getSessionDEK } from '@/lib/crypto-context';
import { decryptField, encryptRow } from '@/lib/crypto';
import { updateCategorySpendingSummaries, updateCategoryIncomeSummaries, updateMonthlyCashFlowSummaries } from '@/lib/services/sync';
import { invalidateUserSearchCache } from '@/lib/services/search-cache';
import { invalidateUserServerCache } from '@/lib/server-cache';

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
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

  logger.info('Splitting transaction request received', { transactionId: id });

  // 1. Fetch parent transaction
  const [parentTx] = await getDb()
    .select()
    .from(transactions)
    .where(
      and(
        eq(transactions.id, id),
        eq(transactions.userId, userId),
        eq(transactions.deleted, false)
      )
    )
    .limit(1);

  if (!parentTx) {
    logger.warn('Parent transaction not found for split', { transactionId: id });
    return NextResponse.json(
      { error: 'not_found', message: 'Transaction not found' },
      { status: 404 }
    );
  }

  // Ensure it's not already a child transaction (cannot split a split)
  if (parentTx.parentId) {
    return NextResponse.json(
      { error: 'bad_request', message: 'Cannot split a child transaction' },
      { status: 400 }
    );
  }

  // Ensure it's not a pending transaction
  if (parentTx.pending) {
    return NextResponse.json(
      { error: 'bad_request', message: 'Cannot split a pending transaction' },
      { status: 400 }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      { error: 'validation_error', message: 'Invalid request body' },
      { status: 400 }
    );
  }

  const parsed = SplitTransactionSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: 'validation_error',
        message: 'Invalid request body',
        details: parsed.error.flatten().fieldErrors,
      },
      { status: 400 }
    );
  }

  const { splits } = parsed.data;

  // 2. Validate split amounts match parent amount (supporting both standard positive entry and signed algebraic entry)
  const decryptedAmountStr = await decryptField(parentTx.amount, dek);
  const parentAmount = parseFloat(decryptedAmountStr) || 0;
  const parentCents = Math.round(parentAmount * 100);
  const parentAbsCents = Math.abs(parentCents);

  let splitsSumCents = 0;
  let allPositive = true;
  let splitsAbsSumCents = 0;

  for (const split of splits) {
    const cleanSplitAmount = parseFloat(split.amount.replace(/[^\d.-]/g, '')) || 0;
    const cents = Math.round(cleanSplitAmount * 100);
    splitsSumCents += cents;
    splitsAbsSumCents += Math.abs(cents);
    if (cleanSplitAmount < 0) {
      allPositive = false;
    }
  }

  const isExactSignedMatch = splitsSumCents === parentCents;
  const isUnsignedPositiveMatch = allPositive && splitsAbsSumCents === parentAbsCents;

  if (!isExactSignedMatch && !isUnsignedPositiveMatch) {
    const displaySum = isExactSignedMatch ? splitsSumCents / 100 : splitsAbsSumCents / 100;
    return NextResponse.json(
      {
        error: 'validation_error',
        message: `Sum of splits ($${displaySum.toFixed(2)}) must equal the transaction amount ($${Math.abs(parentAmount).toFixed(2)})`,
      },
      { status: 400 }
    );
  }
  // Ensure transaction hasn't already been split
  const existingChildren = await getDb()
    .select({ id: transactions.id })
    .from(transactions)
    .where(and(eq(transactions.parentId, id), eq(transactions.deleted, false)))
    .limit(1);

  if (existingChildren.length > 0) {
    return NextResponse.json(
      { error: 'already_split', message: 'Transaction has already been split' },
      { status: 409 }
    );
  }

  const newChildren: any[] = [];

  try {
    await getDb().transaction(async (tx) => {
      // Clean up any previously soft-deleted children for this parent to avoid externalId unique conflicts
      await tx.delete(transactions).where(eq(transactions.parentId, id));

      // 3. Mark parent as ignored
      await tx
        .update(transactions)
        .set({ ignored: true, reviewed: true, updatedAt: new Date() })
        .where(eq(transactions.id, id));

      // Pre-validate that all requested tag IDs belong to the authenticated user
      const allRequestedTagIds = Array.from(new Set(splits.flatMap((s: any) => s.tagIds || []).filter(Boolean)));
      let validTagIds = new Set<string>();
      if (allRequestedTagIds.length > 0) {
        const userTags = await tx
          .select({ id: tags.id })
          .from(tags)
          .where(and(eq(tags.userId, userId), inArray(tags.id, allRequestedTagIds)));
        validTagIds = new Set(userTags.map((t) => t.id));
      }

      // 4. Create and encrypt child transactions
      for (let i = 0; i < splits.length; i++) {
        const split = splits[i];
        const cleanAmountNum = parseFloat(split.amount.replace(/[^\d.-]/g, '')) || 0;
        // If user entered unsigned positive amounts, apply parent sign; otherwise preserve exact signed amount
        const childAmountNum = isUnsignedPositiveMatch
          ? (parentAmount >= 0 ? Math.abs(cleanAmountNum) : -Math.abs(cleanAmountNum))
          : cleanAmountNum;
        const childAmountStr = childAmountNum.toFixed(2);

        const parentDesc = parentTx.description ? await decryptField(parentTx.description, dek) : '';
        const parentPayee = parentTx.payee ? await decryptField(parentTx.payee, dek) : null;
        const parentMemo = parentTx.memo ? await decryptField(parentTx.memo, dek) : null;

        const childValues = {
          userId,
          accountId: parentTx.accountId,
          externalId: `${parentTx.externalId}_split_${i}`,
          date: parentTx.date,
          postedDate: parentTx.postedDate,
          accountingMonth: parentTx.accountingMonth,
          amount: childAmountStr,
          description: split.description?.trim() || parentDesc,
          payee: parentPayee,
          memo: parentMemo,
          pending: parentTx.pending,
          categoryId: split.categoryId || null,
          notes: split.notes?.trim() || null,
          reviewed: true,
          categorizedByAi: false,
          ignored: false,
          deleted: false,
          isImported: parentTx.isImported,
          importId: parentTx.importId,
          source: parentTx.source,
          parentId: parentTx.id,
          createdAt: new Date(),
          updatedAt: new Date(),
        };

        const encryptedChild = await encryptRow('transactions', childValues, dek);

        const [insertedChild] = await tx
          .insert(transactions)
          .values(encryptedChild)
          .returning();

        const safeTagIds = (split.tagIds || []).filter((tagId: string) => validTagIds.has(tagId));
        if (safeTagIds.length > 0) {
          await tx.insert(transactionTags).values(
            safeTagIds.map((tagId: string) => ({
              transactionId: insertedChild.id,
              tagId,
            }))
          );
        }

        newChildren.push(insertedChild);
      }
    });

    invalidateUserSearchCache(userId);
    invalidateUserServerCache(userId);

    // Rebuild summaries asynchronously
    Promise.all([
      updateCategorySpendingSummaries(userId, dek),
      updateCategoryIncomeSummaries(userId, dek),
      updateMonthlyCashFlowSummaries(userId, dek),
    ]).catch((err) => {
      logger.error('Background summaries rebuild failed after split', { userId, error: err });
    });

    logger.info('Transaction split successfully', {
      parentId: id,
      splitsCount: splits.length,
    });

    return NextResponse.json({
      success: true,
      parent: { ...parentTx, ignored: true, reviewed: true },
      children: newChildren,
    });
  } catch (err) {
    logger.error('Failed to commit transaction split', { transactionId: id, error: err });
    return NextResponse.json(
      { error: 'server_error', message: 'Failed to split transaction' },
      { status: 500 }
    );
  }
}
