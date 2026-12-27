import { signedFixtureUnits, storedPosting } from "./posting-fixtures.js";
import test from "node:test";
import assert from "node:assert/strict";

process.env.MYSQL_HOST = "127.0.0.1";
process.env.MYSQL_USER = "test";
process.env.MYSQL_DATABASE = "accounting_test";
const { applyPastSuspenseSplit, listPastSuspenseSplits, pinPastSuspenseSplit } = await import("../src/suspense-past-splits.js");

test("past splits copy the approved allocation while preserving the funding posting and its reconciliation", async () => {
  const owner = 7;
  const transaction = { transaction_id: 70, owner_person_id: owner, valuation_currency_id: 1,
    TransactionState: "posted", TransactionDate: "2026-12-01", description: "ACH Rent December" };
  const posting = (line_item_id, account_id, amount_units, rest = {}) => ({
    line_item_id, account_id, amount_units, value_units: amount_units, account_owner_person_id: owner,
    account_currency_id: 1, is_placeholder: 0, reconciliation_state: "unreconciled", ...rest,
  });
  const bank = posting(100, 11, "-147500", { source_id: "statement-1", reconciliation_state: "reconciled",
    reconciled_at: "2026-12-01", memo: "Bank import" });
  const suspense = posting(101, 12, "147500", { source_id: "statement-1-offset", memo: "Rent for December" });
  const historical = { transaction_id: 60, TransactionDate: "2026-11-01", description: "ACH Rent November",
    funding_amount_units: "-145000", recurrence_template: 1 };
  const candidate = [
    { line_item_id: 75, account_id: 13, amount_units: "130000", AccountName: "Rent", memo: "Rent" },
    { line_item_id: 76, account_id: 14, amount_units: "10000", AccountName: "Parking", memo: "Parking" },
    { line_item_id: 77, account_id: 15, amount_units: "5000", AccountName: "Utilities", memo: "Utilities" },
  ];
  let state = { postings: [bank, suspense], pinned: false, tags: { "accounting.question.status": "open" },
    catalog: [], writes: [] };
  let snapshot;
  let failValidation = false;
  const db = {
    getConnection: async () => db,
    async beginTransaction() { snapshot = structuredClone(state); },
    async commit() { snapshot = null; },
    async rollback() { state = snapshot; snapshot = null; },
    release() {},
    async query(sql, args) {
      if (sql.includes("SELECT li.line_item_id, li.transaction_id")) {
        assert.deepEqual(args, [101, owner]);
        const line = state.postings[1];
        return [[{ ...transaction, ...line, is_suspense: line.account_id === 12 ? 1 : 0,
          CurrencyAbbreviation: "USD", scale: 2 }]];
      }
      if (sql.startsWith("SELECT li.account_id,")) {
        assert.deepEqual(args, [70, owner, 1, -1]);
        return [[{ ...state.postings[0], AccountName: "Bank" }]];
      }
      if (sql.includes("WITH candidates AS")) {
        assert.match(sql, /t.owner_person_id = \?/);
        assert.match(sql, /AND SIGN\(.*funding\.amount_magnitude_units.*\) = \?/);
        assert.equal(args[2], 11);
        assert.equal(args[3], owner);
        if (args[9] != null && args[9] !== 60) return [[]];
        return [candidate.map((line) => ({ ...historical, ...line, value_units: line.amount_units,
          account_currency_id: 1, pinned: Number(state.pinned) }))];
      }
      if (sql.startsWith("SELECT account_id FROM accounts")) {
        assert.deepEqual(args.slice(0, 2), [owner, 1]);
        return [args.slice(2).filter((id) => [13, 14, 15].includes(id)).map((account_id) => ({ account_id }))];
      }
      if (sql.includes("SELECT tag.tag_value")) return [[{ tag_value: state.tags["accounting.question.status"] }]];
      if (sql.startsWith("SELECT transaction_id, owner_person_id")) return [[transaction]];
      if (sql.includes("FROM line_items li")) return [state.postings.map(storedPosting)];
      if (sql.includes("FROM xrates")) {
        if (failValidation) throw new Error("Ledger validation failed");
        return [[]];
      }
      assert.ok(snapshot, "All writes belong to a ledger transaction");
      state.writes.push(sql);
      if (sql.startsWith("UPDATE line_items")) {
        const [account_id, side, amount, value, memo, id, transactionId] = args;
        assert.deepEqual([id, transactionId], [101, 70]);
        Object.assign(state.postings[1], { account_id, amount_units: signedFixtureUnits(side, amount),
          value_units: signedFixtureUnits(side, value), memo });
      } else if (sql.startsWith("INSERT INTO line_items")) {
        const [transactionId, account, side, units, value, memo] = args;
        assert.equal(transactionId, 70);
        const id = 100 + state.postings.length;
        state.postings.push(posting(id, account, signedFixtureUnits(side, units),
          { value_units: signedFixtureUnits(side, value), memo }));
        return [{ insertId: id }];
      } else if (sql.startsWith("DELETE tagged")) {
        assert.deepEqual(args.slice(0, 2), [101, owner]);
        delete state.tags[args[2]];
      } else if (sql.startsWith("INSERT INTO tags")) {
        assert.equal(args[0], owner);
        state.catalog.push({ key: args[1], value: args[2] });
        return [{ insertId: state.catalog.length }];
      } else if (sql.startsWith("INSERT INTO lineitems_tags_join")) {
        assert.equal(args[0], 101);
        const { key, value } = state.catalog[args[1] - 1];
        state.tags[key] = value;
      } else if (sql.startsWith("INSERT INTO transactions_tags_join")) {
        assert.equal(args[0], 60);
        state.pinned = true;
      } else if (sql.startsWith("DELETE j FROM transactions_tags_join")) {
        assert.deepEqual(args, [60, owner, "accounting.split-template"]);
        state.pinned = false;
      } else {
        assert.match(sql, /^UPDATE transactions/);
        assert.deepEqual(args, [70, owner]);
      }
      return [[]];
    },
  };
  const preview = await listPastSuspenseSplits(db, owner, 101);
  const [source] = preview.candidates;
  assert.equal(source.id, 60);
  assert.equal(source.recurrenceTemplate, true);
  assert.equal(source.fundingAmountUnits, "-145000");
  assert.deepEqual(source.lines.map(({ amountUnits }) => amountUnits), ["130000", "10000", "5000"]);
  for (const pinned of [true, false]) {
    assert.deepEqual(await pinPastSuspenseSplit({ pool: db, personId: owner, rawLineItemId: 101,
      rawTransactionId: 60, pinned }), { transactionId: 60, pinned });
    const savedDescription = transaction.description;
    transaction.description = "Building charge";
    const { candidates } = await listPastSuspenseSplits(db, owner, 101);
    assert.deepEqual(candidates.map(({ id }) => id), pinned ? [60] : []);
    transaction.description = savedDescription;
  }
  const input = {
    targetRevision: preview.target.revision, sourceTransactionId: source.id, sourceRevision: source.revision,
    lines: source.lines.map(({ accountId, amountUnits, memo }) => ({ accountId, amountUnits, memo })),
  };
  const apply = () => applyPastSuspenseSplit({ pool: db, personId: owner, rawLineItemId: 101, input });
  await assert.rejects(apply(), { code: "PAST_SPLIT_UNBALANCED" });
  input.lines.push({ accountId: 15, amountUnits: "oops", memo: "December increase" });
  await assert.rejects(apply(), { code: "INVALID_PAST_SPLIT" });
  input.lines[3].amountUnits = "2500";
  candidate[0].memo = "Edited since preview";
  await assert.rejects(apply(), { code: "PAST_SPLIT_SOURCE_CHANGED" });
  candidate[0].memo = "Rent";
  input.lines[3].accountId = 99;
  await assert.rejects(apply(), { code: "PAST_SPLIT_ACCOUNT_UNAVAILABLE" });
  input.lines[3].accountId = 15;
  const before = structuredClone(state);
  failValidation = true;
  await assert.rejects(apply(), /Ledger validation failed/);
  assert.deepEqual(state, before);
  failValidation = false;
  const result = await apply();
  assert.deepEqual(result, { transactionId: 70, lineItemIds: [101, 102, 103, 104], sourceTransactionId: 60 });
  assert.deepEqual(state.postings[0], before.postings[0]);
  assert.equal(state.postings[1].source_id, "statement-1-offset");
  assert.deepEqual(state.postings.slice(1).map(({ account_id, amount_units }) => [account_id, amount_units]),
    [[13, "130000"], [14, "10000"], [15, "5000"], [15, "2500"]]);
  assert.equal(state.tags["accounting.question.status"], "resolved");
  assert.match(state.tags["accounting.question.resolution"], /past transaction #60/);
  assert.equal(state.tags["accounting.question.target-account-id"], undefined);
  await assert.rejects(apply(), { code: "PAST_SPLIT_TARGET_UNAVAILABLE" });
});
