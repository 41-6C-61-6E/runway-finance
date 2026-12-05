import { logger } from '@/lib/logger';
import { getGoalAllocationHistory } from '@/lib/services/goal-allocation';
import { withAuthAndDek } from '@/lib/utils/require-auth';
import { apiSuccess, apiBadRequest, apiInternalError } from '@/lib/api/response';

export const GET = withAuthAndDek(async (req: Request, { userId, dek }) => {
  const { searchParams } = new URL(req.url);
  const goalId = searchParams.get('goalId');
  const rawLimit = parseInt(searchParams.get('limit') || '30', 10);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(365, rawLimit)) : 30;

  if (!goalId) {
    return apiBadRequest('goalId is required');
  }

  try {
    const history = await getGoalAllocationHistory(goalId, userId, limit, dek);
    return apiSuccess({ history });
  } catch (err) {
    logger.error('GET /api/goals/history', { error: err });
    return apiInternalError('Failed to fetch allocation history');
  }
});
