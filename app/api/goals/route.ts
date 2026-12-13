import { getDb } from '@/lib/db';
import { logger } from '@/lib/logger';
import { financialGoals, categories, tags, goalTags, accounts } from '@/lib/db/schema';
import { eq, and, asc, inArray } from 'drizzle-orm';
import { decryptRow, encryptRow, decryptField } from '@/lib/crypto';
import {
  computeGoalAllocations,
  getGoalAllocation,
  updateGoalAllocations,
  type GoalAllocation,
} from '@/lib/services/goal-allocation';
import { formatToCents } from '@/lib/services/account-history';
import { getCached, setCached, invalidateUserServerCache } from '@/lib/server-cache';
import { withAuthAndDek } from '@/lib/utils/require-auth';
import { apiSuccess, apiBadRequest, apiNotFound } from '@/lib/api/response';

interface GoalCreateBody {
  name?: string;
  description?: string | null;
  type?: string;
  targetAmount?: number | string;
  currentAmount?: number | string;
  initialAmount?: number | string;
  targetDate?: string | null;
  categoryId?: string | null;
  tagIds?: string[];
  status?: string;
  linkedAccountId?: string | null;
  percentage?: number | string;
  reserve?: number | string;
  sortOrder?: number | string;
  spendOnCompletion?: boolean | null;
  expectedAnnualReturn?: number | string | null;
  monthlyContribution?: number | string | null;
}

interface GoalPatchBody extends GoalCreateBody {
  id?: string;
}

export const GET = withAuthAndDek(async (req: Request, { userId, dek }) => {
  const { searchParams } = new URL(req.url);
  const status = searchParams.get('status');
  const type = searchParams.get('type');
  const cacheKey = `user:${userId}:financial-goals:${status || ''}:${type || ''}`;
  const cached = getCached<unknown[]>(cacheKey);
  if (cached) {
    return apiSuccess(cached);
  }

  const conditions = [eq(financialGoals.userId, userId)];
  if (status) conditions.push(eq(financialGoals.status, status));
  if (type) conditions.push(eq(financialGoals.type, type));

  const goals = await getDb()
    .select({
      goal: financialGoals,
      category: {
        id: categories.id,
        name: categories.name,
        color: categories.color,
      },
    })
    .from(financialGoals)
    .leftJoin(categories, eq(financialGoals.categoryId, categories.id))
    .where(and(...conditions))
    .orderBy(asc(financialGoals.sortOrder), asc(financialGoals.id));

  const allGoalTags = await getDb()
    .select({
      goalId: goalTags.goalId,
      tagId: tags.id,
      tagName: tags.name,
      tagColor: tags.color,
    })
    .from(goalTags)
    .innerJoin(tags, eq(goalTags.tagId, tags.id))
    .where(eq(tags.userId, userId));

  const decryptedTags = await Promise.all(
    allGoalTags.map(async (t) => ({
      goalId: t.goalId,
      id: t.tagId,
      name: t.tagName ? await decryptField(t.tagName, dek) : '',
      color: t.tagColor,
    }))
  );

  const tagsByGoalId = new Map<string, Array<{ id: string; name: string; color: string }>>();
  for (const t of decryptedTags) {
    const list = tagsByGoalId.get(t.goalId) ?? [];
    list.push({ id: t.id, name: t.name, color: t.color });
    tagsByGoalId.set(t.goalId, list);
  }

  const decrypted = await Promise.all(
    goals.map(async (row) => {
      const decGoal = await decryptRow('financial_goals', row.goal, dek);
      let decCategory = null;
      if (row.category && row.category.id) {
        decCategory = {
          id: row.category.id,
          name: row.category.name ? await decryptField(row.category.name, dek) : '',
          color: row.category.color,
        };
      }
      return {
        ...decGoal,
        category: decCategory,
        tags: tagsByGoalId.get(decGoal.id) ?? [],
      };
    })
  );

  // Batch-fetch linked account metadata so non-active (completed/paused/pending)
  // linked goals still display their account name and balance.
  const linkedAccountIds = Array.from(
    new Set(decrypted.map((g) => g.linkedAccountId).filter((id): id is string => Boolean(id)))
  );
  const accountMetaMap = new Map<string, { name: string; balance: number }>();
  if (linkedAccountIds.length > 0) {
    try {
      const accountRows = await getDb()
        .select({
          id: accounts.id,
          name: accounts.name,
          balance: accounts.balance,
        })
        .from(accounts)
        .where(and(eq(accounts.userId, userId), inArray(accounts.id, linkedAccountIds)));

      for (const acc of accountRows) {
        if (!acc?.id) continue;
        const name = acc.name ? await decryptField(acc.name, dek) : '';
        const balance = acc.balance ? parseFloat(await decryptField(acc.balance, dek)) || 0 : 0;
        accountMetaMap.set(acc.id, { name, balance });
      }
    } catch (err) {
      logger.error('GET /api/goals account metadata', { error: err });
    }
  }

  const allocationMap = new Map<string, GoalAllocation>();
  try {
    const allocation = await computeGoalAllocations(userId, dek);
    for (const account of allocation.accounts) {
      for (const goal of account.goals) {
        allocationMap.set(goal.goalId, goal);
      }
    }
  } catch (err) {
    logger.error('GET /api/goals allocation', { error: err });
  }

  const enriched = decrypted.map((goal) => {
    const alloc = allocationMap.get(goal.id);
    const persistedAlloc = parseFloat(goal.allocatedAmount ?? '0') || 0;
    const currentAmt = parseFloat(goal.currentAmount ?? '0') || 0;
    const linkedMeta = goal.linkedAccountId ? accountMetaMap.get(goal.linkedAccountId) : undefined;

    const allocatedAmount = alloc
      ? alloc.allocatedAmount
      : goal.linkedAccountId
        ? goal.status === 'completed'
          ? persistedAlloc
          : goal.status === 'paused' || goal.status === 'pending'
            ? 0
            : (persistedAlloc > 0 ? persistedAlloc : currentAmt)
        : currentAmt;

    return {
      ...goal,
      allocatedAmount,
      isUnderfunded: alloc?.isUnderfunded ?? false,
      accountBalance: alloc?.accountBalance ?? linkedMeta?.balance ?? null,
      accountName: alloc?.accountName ?? linkedMeta?.name ?? null,
      remainingOnAccount: alloc?.remainingOnAccount ?? null,
    };
  });

  setCached(cacheKey, enriched, 2 * 60 * 1000);
  logger.info('GET /api/goals', { count: enriched.length, status, type });
  return apiSuccess(enriched);
});

export const POST = withAuthAndDek(async (req: Request, { userId, dek }) => {
  const body = (await req.json()) as GoalCreateBody;
  const {
    name,
    description,
    type,
    targetAmount,
    currentAmount,
    initialAmount,
    targetDate,
    categoryId,
    tagIds,
    status,
    linkedAccountId,
    percentage,
    reserve,
    sortOrder,
    spendOnCompletion,
    expectedAnnualReturn,
    monthlyContribution,
  } = body;

  const parsedTarget = targetAmount === undefined || targetAmount === null || targetAmount === ''
    ? NaN
    : Number(targetAmount);

  if (!name || !type || !Number.isFinite(parsedTarget) || parsedTarget < 0 || (type !== 'payoff' && parsedTarget <= 0)) {
    return apiBadRequest(type === 'payoff' ? 'name, type, and a non-negative targetAmount are required' : 'name, type, and a positive targetAmount are required');
  }

  let resolvedSortOrder = sortOrder != null && sortOrder !== '' ? Number(sortOrder) : NaN;
  if (!Number.isFinite(resolvedSortOrder)) {
    const existingRows = await getDb()
      .select({ sortOrder: financialGoals.sortOrder })
      .from(financialGoals)
      .where(eq(financialGoals.userId, userId));
    const maxSort = existingRows.reduce((max, r) => {
      const val = typeof r?.sortOrder === 'number' ? r.sortOrder : -1;
      return val > max ? val : max;
    }, -1);
    resolvedSortOrder = maxSort + 1;
  }

  const parsedCurrent = Math.max(0, parseFloat(String(currentAmount ?? 0)) || 0);
  let parsedInitial =
    initialAmount !== undefined && initialAmount !== null && initialAmount !== ''
      ? Math.max(0, parseFloat(String(initialAmount)) || 0)
      : parsedCurrent;

  if (type === 'payoff' && linkedAccountId && parsedInitial <= 0) {
    try {
      const [acctRow] = await getDb()
        .select({ balance: accounts.balance })
        .from(accounts)
        .where(and(eq(accounts.id, linkedAccountId), eq(accounts.userId, userId)))
        .limit(1);
      if (acctRow?.balance !== undefined) {
        const acctBal = parseFloat(await decryptField(acctRow.balance, dek));
        if (Number.isFinite(acctBal) && Math.abs(acctBal) > 0) {
          parsedInitial = Math.abs(acctBal);
        }
      }
    } catch {
      // Ignore lookup fallback errors
    }
  }

  const clampedPercentage = percentage != null && percentage !== ''
    ? Math.max(0, Math.min(100, parseFloat(String(percentage)) || 0))
    : 100;

  const encryptedValues = await encryptRow(
    'financial_goals',
    {
      userId,
      name,
      description: description || null,
      type,
      targetAmount: formatToCents(parsedTarget),
      currentAmount: formatToCents(parsedCurrent),
      initialAmount: formatToCents(parsedInitial),
      targetDate: targetDate || null,
      categoryId: categoryId || null,
      status: status || 'active',
      linkedAccountId: linkedAccountId || null,
      percentage: String(clampedPercentage),
      reserve: reserve != null && reserve !== '' ? formatToCents(Math.max(0, parseFloat(String(reserve)) || 0)) : '0.00',
      sortOrder: resolvedSortOrder,
      spendOnCompletion: typeof spendOnCompletion === 'boolean' ? spendOnCompletion : null,
      expectedAnnualReturn:
        expectedAnnualReturn !== undefined && expectedAnnualReturn !== null && expectedAnnualReturn !== ''
          ? String(Math.max(0, parseFloat(String(expectedAnnualReturn)) || 0))
          : null,
      monthlyContribution:
        monthlyContribution !== undefined && monthlyContribution !== null && monthlyContribution !== ''
          ? formatToCents(Math.max(0, parseFloat(String(monthlyContribution)) || 0))
          : null,
    },
    dek
  );

  const goal = await getDb().insert(financialGoals).values(encryptedValues).returning();

  if (tagIds && tagIds.length > 0) {
    await getDb().insert(goalTags).values(
      tagIds.map((tagId: string) => ({ goalId: goal[0].id, tagId }))
    );
  }

  if (typeof updateGoalAllocations === 'function') {
    await updateGoalAllocations(userId, dek).catch((err) => {
      logger.error('POST /api/goals updateGoalAllocations', { error: err });
    });
  }

  const decrypted = await decryptRow('financial_goals', goal[0], dek);

  invalidateUserServerCache(userId);
  logger.info('POST /api/goals', { goalId: goal[0].id });
  return apiSuccess(decrypted, 201);
});

export const PATCH = withAuthAndDek(async (req: Request, { userId, dek }) => {
  const { searchParams } = new URL(req.url);
  const body = (await req.json()) as GoalPatchBody;
  const { id, ...updates } = body;

  const goalId = id || searchParams.get('id');

  if (!goalId) {
    return apiBadRequest('id is required');
  }

  const existing = await getDb()
    .select()
    .from(financialGoals)
    .where(and(eq(financialGoals.id, goalId), eq(financialGoals.userId, userId)))
    .limit(1);

  if (!existing[0]) {
    return apiNotFound('Goal not found');
  }

  const updateData: Record<string, unknown> = {};
  if (updates.name !== undefined) updateData.name = updates.name;
  if (updates.description !== undefined) updateData.description = updates.description;
  if (updates.type !== undefined) updateData.type = updates.type;
  const effectiveType = updates.type ?? existing[0].type;
  if (updates.targetAmount !== undefined) {
    const parsedTargetPatch = parseFloat(String(updates.targetAmount));
    if (!Number.isFinite(parsedTargetPatch) || parsedTargetPatch < 0 || (effectiveType !== 'payoff' && parsedTargetPatch <= 0)) {
      return apiBadRequest(effectiveType === 'payoff' ? 'targetAmount must be non-negative' : 'targetAmount must be positive');
    }
    updateData.targetAmount = formatToCents(parsedTargetPatch);
  }
  if (updates.currentAmount !== undefined) updateData.currentAmount = formatToCents(Math.max(0, parseFloat(String(updates.currentAmount)) || 0));
  if (updates.initialAmount !== undefined) updateData.initialAmount = formatToCents(Math.max(0, parseFloat(String(updates.initialAmount)) || 0));
  if (updates.targetDate !== undefined) updateData.targetDate = updates.targetDate || null;
  if (updates.categoryId !== undefined) updateData.categoryId = updates.categoryId || null;
  if (updates.percentage !== undefined) {
    const clampedPct = Math.max(0, Math.min(100, parseFloat(String(updates.percentage)) || 0));
    updateData.percentage = String(clampedPct);
  }
  if (updates.reserve !== undefined) updateData.reserve = formatToCents(Math.max(0, parseFloat(String(updates.reserve)) || 0));
  if (updates.status !== undefined) updateData.status = updates.status;
  if (updates.sortOrder !== undefined) updateData.sortOrder = Number(updates.sortOrder);
  if (updates.linkedAccountId !== undefined) updateData.linkedAccountId = updates.linkedAccountId || null;
  if (updates.spendOnCompletion !== undefined) {
    updateData.spendOnCompletion = typeof updates.spendOnCompletion === 'boolean' ? updates.spendOnCompletion : null;
  }
  if (updates.expectedAnnualReturn !== undefined) {
    updateData.expectedAnnualReturn =
      updates.expectedAnnualReturn !== null && updates.expectedAnnualReturn !== ''
        ? String(Math.max(0, parseFloat(String(updates.expectedAnnualReturn)) || 0))
        : null;
  }
  if (updates.monthlyContribution !== undefined) {
    updateData.monthlyContribution =
      updates.monthlyContribution !== null && updates.monthlyContribution !== ''
        ? formatToCents(Math.max(0, parseFloat(String(updates.monthlyContribution)) || 0))
        : null;
  }

  const effectiveLinkedId =
    updates.linkedAccountId !== undefined ? updates.linkedAccountId : existing[0].linkedAccountId;
  if ((updates.status === 'paused' || updates.status === 'pending') && effectiveLinkedId) {
    updateData.allocatedAmount = '0.00';
  } else if (updates.status === 'completed' && effectiveLinkedId) {
    try {
      const currentAllocation = await getGoalAllocation(goalId, userId, dek);
      if (currentAllocation) {
        const allocStr = formatToCents(currentAllocation.allocatedAmount);
        updateData.allocatedAmount = allocStr;
        if (updates.currentAmount === undefined) {
          updateData.currentAmount = allocStr;
        }
      }
    } catch {
      // If allocation computation fails, continue without persisting
    }
  }

  const encrypted = await encryptRow('financial_goals', updateData, dek);
  const updated = await getDb()
    .update(financialGoals)
    .set({
      ...encrypted,
      updatedAt: new Date(),
    })
    .where(and(eq(financialGoals.id, goalId), eq(financialGoals.userId, userId)))
    .returning();

  if (updates.tagIds !== undefined) {
    await getDb().delete(goalTags).where(eq(goalTags.goalId, goalId));
    if (updates.tagIds.length > 0) {
      await getDb().insert(goalTags).values(
        updates.tagIds.map((tagId: string) => ({ goalId, tagId }))
      );
    }
  }

  if (typeof updateGoalAllocations === 'function') {
    await updateGoalAllocations(userId, dek).catch((err) => {
      logger.error('PATCH /api/goals updateGoalAllocations', { error: err });
    });
  }

  invalidateUserServerCache(userId);
  logger.info('PATCH /api/goals', { goalId });
  const decrypted = updated[0] ? await decryptRow('financial_goals', updated[0], dek) : updated[0];
  return apiSuccess(decrypted);
});

export const DELETE = withAuthAndDek(async (req: Request, { userId, dek }) => {
  const { searchParams } = new URL(req.url);
  const id = searchParams.get('id');

  if (!id) {
    return apiBadRequest('id is required');
  }

  const existing = await getDb()
    .select()
    .from(financialGoals)
    .where(and(eq(financialGoals.id, id), eq(financialGoals.userId, userId)))
    .limit(1);

  if (!existing[0]) {
    return apiNotFound('Goal not found');
  }

  await getDb()
    .delete(financialGoals)
    .where(and(eq(financialGoals.id, id), eq(financialGoals.userId, userId)));

  if (typeof updateGoalAllocations === 'function') {
    await updateGoalAllocations(userId, dek).catch((err) => {
      logger.error('DELETE /api/goals updateGoalAllocations', { error: err });
    });
  }

  invalidateUserServerCache(userId);
  logger.info('DELETE /api/goals', { goalId: id });
  return apiSuccess({ success: true });
});
