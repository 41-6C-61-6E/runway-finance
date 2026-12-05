import { logger } from '@/lib/logger';
import { computeGoalProjections } from '@/lib/services/goal-projections';
import { getCached, setCached } from '@/lib/server-cache';
import { withAuthAndDek } from '@/lib/utils/require-auth';
import { apiSuccess, apiInternalError } from '@/lib/api/response';
import type { ProjectionsResult } from '@/lib/types/goal';

export const GET = withAuthAndDek(async (req: Request, { userId, dek }) => {
  const { searchParams } = new URL(req.url);
  const monthlyInflowParam = searchParams.get('monthlyInflow');
  const accountInflowsParam = searchParams.get('accountInflows');
  const lookbackMonthsParam = searchParams.get('lookbackMonths');
  const projectionMonthsParam = searchParams.get('projectionMonths');

  const cacheKey = `user:${userId}:goals-projections:${monthlyInflowParam || ''}:${accountInflowsParam || ''}:${lookbackMonthsParam || ''}:${projectionMonthsParam || ''}`;
  const cached = getCached<ProjectionsResult>(cacheKey);
  if (cached) {
    return apiSuccess(cached);
  }

  try {
    const overrides: {
      monthlyInflow?: number;
      accountInflows?: Record<string, number>;
      lookbackMonths?: number;
      projectionMonths?: number;
    } = {};

    if (monthlyInflowParam !== null) {
      const parsed = parseFloat(monthlyInflowParam);
      if (!isNaN(parsed) && parsed >= 0) {
        overrides.monthlyInflow = parsed;
      }
    }

    if (accountInflowsParam !== null) {
      try {
        const parsed = JSON.parse(accountInflowsParam) as Record<string, unknown>;
        if (typeof parsed === 'object' && parsed !== null) {
          const clean: Record<string, number> = {};
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
              clean[k] = v;
            }
          }
          overrides.accountInflows = clean;
        }
      } catch {
        // ignore parsing errors
      }
    }

    if (lookbackMonthsParam !== null) {
      const parsed = parseInt(lookbackMonthsParam, 10);
      if (!isNaN(parsed) && parsed >= 1) {
        overrides.lookbackMonths = parsed;
      }
    }

    if (projectionMonthsParam !== null) {
      const parsed = parseInt(projectionMonthsParam, 10);
      if (!isNaN(parsed) && parsed >= 1 && parsed <= 240) {
        overrides.projectionMonths = parsed;
      }
    }

    const projections = await computeGoalProjections(userId, overrides, dek);
    setCached(cacheKey, projections, 2 * 60 * 1000);
    return apiSuccess(projections);
  } catch (err) {
    logger.error('GET /api/goals/projections', { error: err });
    return apiInternalError('Failed to compute projections');
  }
});
