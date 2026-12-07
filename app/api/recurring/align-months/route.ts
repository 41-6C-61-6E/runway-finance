import { withAuthAndDek } from '@/lib/utils/require-auth';
import { apiSuccess, apiValidation, apiError } from '@/lib/api/response';
import { RecurringAlignMonthsSchema } from '@/lib/validations/recurring';
import { isValidYearMonth } from '@/lib/utils/date';
import {
  getRecurringMonthDrifts,
  applyRecurringMonthAlignment,
} from '@/lib/services/recurring-detection';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const GET = withAuthAndDek(async (req, { userId, dek }) => {
  try {
    const { searchParams } = new URL(req.url);
    const monthParam = searchParams.get('month') || undefined;
    const recurringIdParam = searchParams.get('recurringId') || undefined;

    if (monthParam && !isValidYearMonth(monthParam)) {
      return apiValidation({ month: ['Expected YYYY-MM'] }, 'Invalid month filter');
    }
    if (recurringIdParam && !UUID_RE.test(recurringIdParam)) {
      return apiValidation({ recurringId: ['Invalid UUID'] }, 'Invalid recurringId');
    }

    const result = await getRecurringMonthDrifts(userId, dek, {
      month: monthParam,
      recurringId: recurringIdParam,
    });
    return apiSuccess(result);
  } catch (err) {
    return apiError(
      err instanceof Error ? err.message : 'Failed to inspect recurring month drifts',
      500
    );
  }
});

export const POST = withAuthAndDek(async (req, { userId, dek }) => {
  try {
    let body: unknown = {};
    try {
      body = await req.json();
    } catch {
      body = {};
    }

    const parsed = RecurringAlignMonthsSchema.safeParse(body);
    if (!parsed.success) {
      return apiValidation(parsed.error.flatten().fieldErrors);
    }

    const result = await applyRecurringMonthAlignment(userId, dek, parsed.data);
    return apiSuccess(result);
  } catch (err) {
    return apiError(
      err instanceof Error ? err.message : 'Failed to align recurring months',
      500
    );
  }
});
