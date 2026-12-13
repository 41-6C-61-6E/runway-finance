import { NextResponse } from 'next/server';
import { auth } from '@/lib/auth';
import { getDb } from '@/lib/db';
import { budgets, categories } from '@/lib/db/schema';
import { eq, and } from 'drizzle-orm';
import { logger } from '@/lib/logger';
import { getSessionDEK } from '@/lib/crypto-context';
import { decryptField, encryptRow } from '@/lib/crypto';
import { formatToCents } from '@/lib/services/account-history';
import { getPreviousPeriodKey, parsePeriodRange } from '@/lib/services/budgets/budget-calculator';

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

  const { id } = await params;
  const userId = session.user.id;
  const dek = await getSessionDEK();

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'invalid_body' }, { status: 400 });
  }

  const db = getDb();
  const [existing] = await db
    .select()
    .from(budgets)
    .where(and(eq(budgets.id, id), eq(budgets.userId, userId)))
    .limit(1);

  if (!existing) {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }

  const targetCategoryId = (body.categoryId as string) || existing.categoryId;
  if (typeof body.isDiscretionary === 'boolean' && targetCategoryId) {
    await db
      .update(categories)
      .set({ isDiscretionary: body.isDiscretionary })
      .where(and(eq(categories.id, targetCategoryId), eq(categories.userId, userId)));
  }

  const applyMode = (body.applyMode as string) || 'future';
  const currentPeriodKey = (body.periodKey as string) || `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`;
  const periodType = (body.periodType as string) || existing.periodType;

  if (existing.isRecurring && applyMode === 'future' && body.amount !== undefined) {
    const existingDecryptedAmt = parseFloat(await decryptField(existing.amount, dek)) || 0;
    const newAmountNum = parseFloat(String(body.amount)) || 0;
    const existingStart = existing.effectiveFrom ? parsePeriodRange(existing.effectiveFrom).start : '1970-01-01';
    const currentStart = parsePeriodRange(currentPeriodKey).start;
    if (formatToCents(newAmountNum) !== formatToCents(existingDecryptedAmt) && existingStart < currentStart) {
      const prevPeriod = getPreviousPeriodKey(periodType, currentPeriodKey);
      const existingDecryptedNotes = existing.notes
        ? await decryptField(existing.notes, dek).catch(() => null)
        : null;
      await db
        .update(budgets)
        .set({ effectiveTo: prevPeriod, updatedAt: new Date() })
        .where(eq(budgets.id, id));

      const resolvedNotes = body.notes !== undefined
        ? (body.notes ? String(body.notes) : null)
        : existingDecryptedNotes;

      const newEncryptedData = await encryptRow('budgets', {
        userId,
        categoryId: targetCategoryId,
        periodType: periodType,
        yearMonth: null,
        periodKey: null,
        effectiveFrom: currentPeriodKey,
        effectiveTo: existing.effectiveTo ?? null,
        amount: formatToCents(newAmountNum),
        isRecurring: true,
        fundingAccountId: (body.fundingAccountId as string) ?? existing.fundingAccountId,
        rollover: body.rollover !== undefined ? body.rollover === true : existing.rollover,
        notes: resolvedNotes,
      }, dek);

      const [newBudget] = await db.insert(budgets).values(newEncryptedData).returning();
      return NextResponse.json(newBudget);
    }
  }

  let updateData: Record<string, unknown> = {};
  if (body.categoryId !== undefined) updateData.categoryId = body.categoryId;
  if (body.periodType !== undefined) updateData.periodType = body.periodType;
  if (body.amount !== undefined) updateData.amount = formatToCents(parseFloat(String(body.amount)) || 0);
  if (body.isRecurring !== undefined) updateData.isRecurring = body.isRecurring;
  if (body.periodKey !== undefined) {
    updateData.yearMonth = body.isRecurring ? null : body.periodKey;
    updateData.periodKey = body.isRecurring ? null : body.periodKey;
  }
  if (body.fundingAccountId !== undefined) updateData.fundingAccountId = body.fundingAccountId || null;
  if (body.rollover !== undefined) updateData.rollover = body.rollover;
  if (body.notes !== undefined) updateData.notes = body.notes || null;
  updateData.updatedAt = new Date();

  updateData = await encryptRow('budgets', updateData, dek);

  try {
    const [updated] = await db
      .update(budgets)
      .set(updateData)
      .where(eq(budgets.id, id))
      .returning();
    return NextResponse.json(updated);
  } catch (error) {
    logger.error('Error updating budget', { error });
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session?.user) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

  const { id } = await params;
  const userId = session.user.id;

  const db = getDb();
  const [existing] = await db
    .select()
    .from(budgets)
    .where(and(eq(budgets.id, id), eq(budgets.userId, userId)))
    .limit(1);

  if (!existing) {
    return NextResponse.json({ error: 'not_found' }, { status: 404 });
  }

  try {
    await db.delete(budgets).where(eq(budgets.id, id));
    return NextResponse.json({ success: true });
  } catch (error) {
    logger.error('Error deleting budget', { error });
    return NextResponse.json({ error: 'internal_error' }, { status: 500 });
  }
}
