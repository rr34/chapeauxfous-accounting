export const SUSPENSE_TRANSFER_MAX_DATE_GAP_DAYS = 3;

export type SuspenseTransferCandidate = {
  lineItemId: number;
  transactionId: number;
  date: string;
  amountUnits: string;
  counterpartAccountIds: number[];
};

export type SuspenseTransferPair = {
  firstLineItemId: number;
  secondLineItemId: number;
  dateGapDays: number;
};

export type SuspenseTransferSelection = [number, number];

function calendarDay(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value.slice(0, 10));
  if (!match) return null;
  return Math.floor(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / 86400000);
}

export function reviewSelectedSuspenseTransfer(first: SuspenseTransferCandidate, second: SuspenseTransferCandidate) {
  const firstDay = calendarDay(first.date);
  const secondDay = calendarDay(second.date);
  if (firstDay == null || secondDay == null || Math.abs(firstDay - secondDay) > SUSPENSE_TRANSFER_MAX_DATE_GAP_DAYS) {
    return { error: `Choose transactions within ${SUSPENSE_TRANSFER_MAX_DATE_GAP_DAYS} calendar days of each other.` };
  }
  const firstAmount = BigInt(first.amountUnits);
  const secondAmount = BigInt(second.amountUnits);
  if (first.transactionId === second.transactionId
    || firstAmount === 0n || secondAmount === 0n || (firstAmount < 0n) === (secondAmount < 0n)) {
    return { error: "Choose two different transactions with opposite suspense amounts." };
  }
  if (!first.counterpartAccountIds.length || !second.counterpartAccountIds.length
    || second.counterpartAccountIds.some((id) => first.counterpartAccountIds.includes(id))) {
    return { error: "Choose transactions that post to different accounts outside suspense." };
  }
  return { residualAmountUnits: (firstAmount + secondAmount).toString() };
}

export function findUnambiguousSuspenseTransferPairs(
  candidates: SuspenseTransferCandidate[],
): SuspenseTransferPair[] {
  const eligible = candidates.filter((candidate) => {
    try {
      return BigInt(candidate.amountUnits) !== 0n && calendarDay(candidate.date) != null
        && candidate.counterpartAccountIds.length > 0;
    } catch {
      return false;
    }
  });
  const matches = new Map<number, Array<{ candidate: SuspenseTransferCandidate; gap: number }>>();
  for (const candidate of eligible) {
    const accountIds = new Set(candidate.counterpartAccountIds);
    const day = calendarDay(candidate.date) as number;
    const possible = eligible.flatMap((other) => {
      if (other.lineItemId === candidate.lineItemId
        || other.transactionId === candidate.transactionId
        || other.counterpartAccountIds.some((id) => accountIds.has(id))) return [];
      const otherDay = calendarDay(other.date) as number;
      const gap = Math.abs(day - otherDay);
      try {
        return BigInt(candidate.amountUnits) === -BigInt(other.amountUnits)
          && gap <= SUSPENSE_TRANSFER_MAX_DATE_GAP_DAYS ? [{ candidate: other, gap }] : [];
      } catch {
        return [];
      }
    });
    matches.set(candidate.lineItemId, possible);
  }

  const paired = new Set<number>();
  const pairs: SuspenseTransferPair[] = [];
  for (const candidate of eligible) {
    if (paired.has(candidate.lineItemId)) continue;
    const possible = matches.get(candidate.lineItemId) ?? [];
    if (possible.length !== 1) continue;
    const other = possible[0].candidate;
    const reverse = matches.get(other.lineItemId) ?? [];
    if (reverse.length !== 1 || reverse[0].candidate.lineItemId !== candidate.lineItemId) continue;
    paired.add(candidate.lineItemId);
    paired.add(other.lineItemId);
    pairs.push({
      firstLineItemId: candidate.lineItemId,
      secondLineItemId: other.lineItemId,
      dateGapDays: possible[0].gap,
    });
  }
  return pairs;
}

export function findSelectedSuspenseTransferPairs(
  candidates: SuspenseTransferCandidate[],
  selections: SuspenseTransferSelection[],
): SuspenseTransferPair[] {
  const byLineItemId = new Map(candidates.map((candidate) => [candidate.lineItemId, candidate]));
  return selections.flatMap(([firstId, secondId]) => {
    const first = byLineItemId.get(firstId);
    const second = byLineItemId.get(secondId);
    return first && second ? findUnambiguousSuspenseTransferPairs([first, second]) : [];
  });
}
