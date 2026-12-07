import {
  formatYearMonthLabel,
  getDaysInYearMonth,
  getEffectiveYearMonth,
  normalizeDateStr,
  shiftYearMonth,
} from '@/lib/utils/date';

export interface DriftCandidateTx {
  id: string;
  date: string;
  accountingMonth?: string | null;
  amount: number;
  description: string;
  payee?: string | null;
}

export interface MonthBoundaryDrift {
  transactionId: string;
  transactionDate: string;
  currentMonth: string;
  suggestedMonth: string;
  direction: 'next' | 'prev';
  reason: string;
  amount: number;
  description: string;
}

/**
 * Detects monthly recurring transactions that drifted across a calendar month boundary
 * (e.g., an early end-of-month posting or late start-of-month posting causing one month
 * to have 2 postings and the adjacent month to have 0).
 */
export function detectMonthBoundaryDrifts(
  txns: DriftCandidateTx[],
  options?: { boundaryDays?: number }
): MonthBoundaryDrift[] {
  const boundaryDays = options?.boundaryDays ?? 5;
  if (txns.length < 2) return [];

  const byMonth = new Map<string, DriftCandidateTx[]>();
  for (const rawTx of txns) {
    const normalizedDate = normalizeDateStr(rawTx.date);
    if (!normalizedDate) continue;
    const tx: DriftCandidateTx = { ...rawTx, date: normalizedDate };
    const ym = getEffectiveYearMonth(tx);
    const list = byMonth.get(ym);
    if (list) {
      list.push(tx);
    } else {
      byMonth.set(ym, [tx]);
    }
  }

  const initialMonths = Array.from(byMonth.keys()).sort();
  if (initialMonths.length === 0) return [];
  const minYm = initialMonths[0];
  const maxYm = initialMonths[initialMonths.length - 1];

  const drifts: MonthBoundaryDrift[] = [];
  const recordedIds = new Set<string>();

  const tryMoveEarly = (ym: string, list: DriftCandidateTx[], allowPastMax: boolean): boolean => {
    const daysInMonth = getDaysInYearMonth(ym);
    const earlyThreshold = daysInMonth - (boundaryDays - 1);
    const latestEligible = [...list]
      .reverse()
      .find((tx) => !tx.accountingMonth && tx.date.slice(0, 7) === ym && !recordedIds.has(tx.id));
    if (!latestEligible) return false;

    const day = Number(latestEligible.date.slice(8, 10));
    if (day < earlyThreshold) return false;

    const nextYm = shiftYearMonth(ym, 1);
    if (!nextYm) return false;
    if (!allowPastMax && nextYm > maxYm) return false;
    if ((byMonth.get(nextYm)?.length ?? 0) !== 0) return false;

    drifts.push({
      transactionId: latestEligible.id,
      transactionDate: latestEligible.date,
      currentMonth: ym,
      suggestedMonth: nextYm,
      direction: 'next',
      reason: `2 postings in ${formatYearMonthLabel(ym, 'short')}, 0 in ${formatYearMonthLabel(nextYm, 'short')}`,
      amount: Math.abs(latestEligible.amount),
      description: latestEligible.payee || latestEligible.description,
    });
    recordedIds.add(latestEligible.id);
    const idx = list.findIndex((t) => t.id === latestEligible.id);
    if (idx !== -1) list.splice(idx, 1);
    const nextList = byMonth.get(nextYm) ?? [];
    nextList.push({ ...latestEligible, accountingMonth: nextYm });
    byMonth.set(nextYm, nextList);
    return true;
  };

  const tryMoveLate = (ym: string, list: DriftCandidateTx[], allowBeforeMin: boolean): boolean => {
    const earliestEligible = list.find(
      (tx) => !tx.accountingMonth && tx.date.slice(0, 7) === ym && !recordedIds.has(tx.id)
    );
    if (!earliestEligible) return false;

    const day = Number(earliestEligible.date.slice(8, 10));
    if (day < 1 || day > boundaryDays) return false;

    const prevYm = shiftYearMonth(ym, -1);
    if (!prevYm) return false;
    if (!allowBeforeMin && prevYm < minYm) return false;
    if ((byMonth.get(prevYm)?.length ?? 0) !== 0) return false;

    drifts.push({
      transactionId: earliestEligible.id,
      transactionDate: earliestEligible.date,
      currentMonth: ym,
      suggestedMonth: prevYm,
      direction: 'prev',
      reason: `2 postings in ${formatYearMonthLabel(ym, 'short')}, 0 in ${formatYearMonthLabel(prevYm, 'short')}`,
      amount: Math.abs(earliestEligible.amount),
      description: earliestEligible.payee || earliestEligible.description,
    });
    recordedIds.add(earliestEligible.id);
    const idx = list.findIndex((t) => t.id === earliestEligible.id);
    if (idx !== -1) list.splice(idx, 1);
    const prevList = byMonth.get(prevYm) ?? [];
    prevList.push({ ...earliestEligible, accountingMonth: prevYm });
    byMonth.set(prevYm, prevList);
    return true;
  };

  // Pass 1 & 2: Fill interior 0-posting gaps first so a current-month collision
  // fills an empty prior month before spilling past the latest observed month.
  for (let pass = 0; pass < 2; pass++) {
    let movedInPass = false;
    const months = Array.from(byMonth.keys()).sort();

    for (const ym of months) {
      const list = byMonth.get(ym);
      if (!list || list.length < 2) continue;
      list.sort((a, b) => a.date.localeCompare(b.date));

      if (tryMoveEarly(ym, list, false)) movedInPass = true;
      if (list.length >= 2 && tryMoveLate(ym, list, false)) movedInPass = true;
    }

    if (!movedInPass) break;
  }

  // Final pass: if a month still has >= 2 postings and an early posting at the end
  // of maxYm belongs to the upcoming month (not yet observed), allow moving to maxYm + 1.
  const monthsAfterInterior = Array.from(byMonth.keys()).sort();
  for (const ym of monthsAfterInterior) {
    const list = byMonth.get(ym);
    if (!list || list.length < 2) continue;
    list.sort((a, b) => a.date.localeCompare(b.date));
    tryMoveEarly(ym, list, true);
  }

  return drifts.sort((a, b) => b.transactionDate.localeCompare(a.transactionDate));
}
