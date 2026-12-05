import { logger } from '@/lib/logger';
import { computeGoalAllocations, findSharedAccounts, snapshotAllocationsToHistory } from '@/lib/services/goal-allocation';
import { withAuthAndDek } from '@/lib/utils/require-auth';
import { apiSuccess, apiInternalError } from '@/lib/api/response';

export const GET = withAuthAndDek(async (_req: Request, { userId, dek }) => {
  try {
    const [allocations, sharedAccounts] = await Promise.all([
      computeGoalAllocations(userId, dek),
      findSharedAccounts(userId),
    ]);

    return apiSuccess({
      allocations,
      sharedAccounts: Array.from(sharedAccounts.entries()).map(([accountId, goalIds]) => ({
        accountId,
        goalCount: goalIds.length,
        goalIds,
      })),
    });
  } catch (err) {
    logger.error('GET /api/goals/allocation', { error: err });
    return apiInternalError('Failed to compute allocations');
  }
});

export const POST = withAuthAndDek(async (_req: Request, { userId, dek }) => {
  try {
    await snapshotAllocationsToHistory(userId, dek);
    return apiSuccess({ success: true });
  } catch (err) {
    logger.error('POST /api/goals/allocation', { error: err });
    return apiInternalError('Failed to snapshot allocations');
  }
});
