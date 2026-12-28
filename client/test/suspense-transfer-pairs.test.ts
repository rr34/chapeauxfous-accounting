import assert from "node:assert/strict";
import test from "node:test";
import { findSelectedSuspenseTransferPairs, findUnambiguousSuspenseTransferPairs,
  reviewSelectedSuspenseTransfer } from "../src/suspense-transfer-pairs.ts";

const candidate = (lineItemId: number, transactionId: number, date: string,
  amountUnits: string, counterpartAccountId: number) => ({
  lineItemId, transactionId, date, amountUnits, counterpartAccountIds: [counterpartAccountId],
});

test("pairs exact opposite suspense amounts within three days across different accounts", () => {
  assert.deepEqual(findUnambiguousSuspenseTransferPairs([
    candidate(11, 101, "2026-09-28", "-9700", 31),
    candidate(12, 102, "2026-09-26", "9700", 44),
  ]), [{ firstLineItemId: 11, secondLineItemId: 12, dateGapDays: 2 }]);
});

test("does not pair a late, same-account, same-transaction, or non-opposite candidate", () => {
  assert.deepEqual(findUnambiguousSuspenseTransferPairs([
    candidate(11, 101, "2026-09-28", "-9700", 31),
    candidate(12, 102, "2026-09-24", "9700", 44),
    candidate(13, 103, "2026-09-27", "9700", 31),
    candidate(14, 101, "2026-09-27", "9700", 44),
    candidate(15, 105, "2026-09-27", "9600", 44),
  ]), []);
});

test("leaves repeated equal transfers unpaired when the match is ambiguous", () => {
  assert.deepEqual(findUnambiguousSuspenseTransferPairs([
    candidate(11, 101, "2026-09-28", "-9700", 31),
    candidate(12, 102, "2026-09-27", "9700", 44),
    candidate(13, 103, "2026-09-26", "9700", 55),
  ]), []);
});

test("matches opposite suspense lines when one transaction has multiple counterpart accounts", () => {
  const candidates = [
    { ...candidate(11, 101, "2026-09-28", "-9700", 31), counterpartAccountIds: [31, 42] },
    candidate(12, 102, "2026-09-26", "9700", 44),
  ];
  const expected = [{ firstLineItemId: 11, secondLineItemId: 12, dateGapDays: 2 }];
  assert.deepEqual(findUnambiguousSuspenseTransferPairs(candidates), expected);
  assert.deepEqual(findSelectedSuspenseTransferPairs(candidates, [[11, 12]]), expected);
  candidates[1].counterpartAccountIds = [42];
  assert.deepEqual(findUnambiguousSuspenseTransferPairs(candidates), []);
});

test("accepts the selected exact pair when automatic matching is ambiguous", () => {
  const candidates = [
    candidate(11, 101, "2026-09-28", "-9700", 31),
    candidate(12, 102, "2026-09-27", "9700", 44),
    candidate(13, 103, "2026-09-26", "9700", 55),
  ];
  assert.deepEqual(findSelectedSuspenseTransferPairs(candidates, [[11, 13]]),
    [{ firstLineItemId: 11, secondLineItemId: 13, dateGapDays: 2 }]);
});

test("drops a selected pair if a line disappears or stops matching", () => {
  const candidates = [
    candidate(11, 101, "2026-09-28", "-9700", 31),
    candidate(12, 102, "2026-09-27", "9600", 44),
    candidate(13, 103, "2026-09-24", "9700", 55),
  ];
  assert.deepEqual(findSelectedSuspenseTransferPairs(candidates, [[11, 99], [11, 12], [11, 13]]), []);
});

test("reviews an explicitly selected transfer with a difference while automatic matching stays exact", () => {
  const wallet = candidate(11, 101, "2026-07-22", "-12059991", 31);
  const coinbase = candidate(12, 102, "2026-07-20", "12060432", 44);
  assert.deepEqual(reviewSelectedSuspenseTransfer(wallet, coinbase), { residualAmountUnits: "441" });
  assert.deepEqual(findUnambiguousSuspenseTransferPairs([wallet, coinbase]), []);
  assert.ok(reviewSelectedSuspenseTransfer(wallet, { ...coinbase, amountUnits: "-12060432" }).error);
  assert.ok(reviewSelectedSuspenseTransfer(wallet, { ...coinbase, counterpartAccountIds: [31] }).error);
});
