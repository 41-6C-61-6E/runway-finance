import { getDb } from '@/lib/db';
import { logger } from '@/lib/logger';
import { financialGoals } from '@/lib/db/schema';
import { eq, and, inArray } from 'drizzle-orm';
import { invalidateUserServerCache } from '@/lib/server-cache';
import { updateGoalAllocations } from '@/lib/services/goal-allocation';
import { withAuthAndDek } from '@/lib/utils/require-auth';
import { apiSuccess, apiBadRequest, apiNotFound, apiInternalError } from '@/lib/api/response';

interface ReorderUpdate {
  id: string;
  sortOrder: number;
}

export const POST = withAuthAndDek(async (req: Request, { userId, dek }) => {
  try {
    const body = (await req.json()) as { updates?: ReorderUpdate[] };
    const updates = body?.updates;

    if (!Array.isArray(updates) || updates.length === 0) {
      return apiBadRequest('Invalid request');
    }

    const normalized: ReorderUpdate[] = [];
    for (const u of updates) {
      const sortNum = Number(u?.sortOrder);
      if (typeof u?.id !== 'string' || !u.id || !Number.isInteger(sortNum) || sortNum < 0) {
        return apiBadRequest('Each update must include a valid id and non-negative integer sortOrder');
      }
      normalized.push({ id: u.id, sortOrder: sortNum });
    }

    const goalIds = normalized.map((u) => u.id);
    const existingGoals = await getDb()
      .select({ id: financialGoals.id })
      .from(financialGoals)
      .where(and(
        eq(financialGoals.userId, userId),
        inArray(financialGoals.id, goalIds)
      ));

    const existingIds = new Set(existingGoals.map((g) => g.id));
    const validUpdates = normalized.filter((u) => existingIds.has(u.id));

    if (validUpdates.length === 0) {
      return apiNotFound('No valid goals found');
    }

    for (const update of validUpdates) {
      await getDb()
        .update(financialGoals)
        .set({
          sortOrder: update.sortOrder,
          updatedAt: new Date(),
        })
        .where(and(eq(financialGoals.id, update.id), eq(financialGoals.userId, userId)));
    }

    await updateGoalAllocations(userId, dek).catch((err) => {
      logger.error('POST /api/goals/bulk-reorder updateGoalAllocations', { error: err });
    });

    invalidateUserServerCache(userId);
    return apiSuccess({ success: true, updated: validUpdates.length });
  } catch (err) {
    logger.error('POST /api/goals/bulk-reorder', { error: err });
    return apiInternalError('Failed to update goal order');
  }
});
