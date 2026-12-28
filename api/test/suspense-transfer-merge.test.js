import { storedPosting } from "./posting-fixtures.js";
import assert from "node:assert/strict";
import test from "node:test";

process.env.MYSQL_HOST = "127.0.0.1";
process.env.MYSQL_USER = "test";
process.env.MYSQL_PASSWORD = "test";
process.env.MYSQL_DATABASE = "accounting_test";

const { mergeSuspenseTransferPair } = await import("../src/suspense-transfer-merge.js");

function mergeFixture({ foreign = false, retainedId = 81, fractional = false, conflictingValue = false,
  bitcoinDifference = false, bitcoinUsd = false } = {}) {
  const selected = [
    { line_item_id: "901", transaction_id: "81", amount_units: "-9700", value_units: "-9700",
      account_id: "30", reconciliation_state: "unreconciled", account_currency_id: "1", is_suspense: 1,
      TransactionDate: "2026-09-28", description: "CAPITAL ONE ONLINE PYMT", valuation_currency_id: "1", valuation_currency_code: "USD",
      TransactionState: "posted", reversal_of_transaction_id: null, source_system: "statement",
      source_id: "capone-1", source_fingerprint: "a".repeat(64), is_open: 1 },
    { line_item_id: "903", transaction_id: "82", amount_units: "9700", value_units: "9700",
      account_id: "30", reconciliation_state: "unreconciled", account_currency_id: "1", is_suspense: 1,
      TransactionDate: "2026-09-26", description: "CAPITAL ONE PAYMENT", valuation_currency_id: "1", valuation_currency_code: "USD",
      TransactionState: "posted", reversal_of_transaction_id: null, source_system: "statement",
      source_id: "checking-1", source_fingerprint: "b".repeat(64), is_open: 1 },
  ];
  const originalLines = [
    { line_item_id: "901", transaction_id: "81", account_id: "30", amount_units: "-9700",
      value_units: "-9700", memo: null, account_currency_id: "1", AccountName: "Ask Accountant" },
    { line_item_id: "902", transaction_id: "81", account_id: "31", amount_units: "9700",
      value_units: "9700", memo: null, account_currency_id: "1", AccountName: "CC CapOne x7334" },
    { line_item_id: "903", transaction_id: "82", account_id: "30", amount_units: "9700",
      value_units: "9700", memo: null, account_currency_id: "1", AccountName: "Ask Accountant" },
    { line_item_id: "904", transaction_id: "82", account_id: "44", amount_units: "-9700",
      value_units: "-9700", memo: "Imported checking memo", account_currency_id: "1", AccountName: "Checking" },
  ];
  const mergedLines = [
    { line_item_id: "902", amount_units: "9700", value_units: "9700", account_id: "31",
      account_owner_person_id: "7", account_currency_id: "1", is_placeholder: 0 },
    { line_item_id: "904", amount_units: "-9700", value_units: "-9700", account_id: "44",
      account_owner_person_id: "7", account_currency_id: "1", is_placeholder: 0 },
  ];
  const rates = [];
  if (foreign) {
    Object.assign(selected[1], { valuation_currency_id: "2", valuation_currency_code: "CAD", value_units: null });
    Object.assign(originalLines[2], { value_units: null });
    Object.assign(originalLines[3], { account_currency_id: "2", amount_units: "-12995", value_units: "-12995" });
    originalLines.push({ line_item_id: "905", transaction_id: "82", account_id: "45", amount_units: "-100",
      value_units: "-100", memo: "Transfer fee", account_currency_id: "2", AccountName: "Bank fees" });
    rates.push({ xrate_id: 71, transaction_id: "82", xrate_type: "transaction", from_units: "9700",
      from_currency_id: "1", to_units: "13095", to_currency_id: "2" });
    mergedLines[0].value_units = "13095";
    Object.assign(mergedLines[1], { ...originalLines[3], account_owner_person_id: "7" });
    mergedLines.push({ ...originalLines[4], account_owner_person_id: "7", is_placeholder: 0 });
    if (fractional) {
      originalLines[1].amount_units = originalLines[1].value_units = "9699";
      originalLines.splice(2, 0, { line_item_id: "906", transaction_id: "81", account_id: "46", amount_units: "1",
        value_units: "1", memo: null, account_currency_id: "1", AccountName: "Adjustment" });
    }
  }
  if (conflictingValue) selected[1].value_units = originalLines[2].value_units = "9600";
  if (bitcoinDifference) {
    selected[0].amount_units = originalLines[0].amount_units = originalLines[0].value_units = "-12059991";
    selected[1].amount_units = originalLines[2].amount_units = originalLines[2].value_units = "12060432";
    originalLines[1].amount_units = originalLines[1].value_units = "12059991";
    originalLines[3].amount_units = originalLines[3].value_units = "-12060432";
    selected[0].TransactionDate = "2026-07-22";
    selected[1].TransactionDate = "2026-07-20";
    selected[0].valuation_currency_code = selected[1].valuation_currency_code = "BTC";
    Object.assign(mergedLines[0], { amount_units: "12059991", value_units: "12059991" });
    Object.assign(mergedLines[1], { amount_units: "-12060432", value_units: "-12060432" });
    mergedLines.push({ line_item_id: retainedId === 81 ? "901" : "903", amount_units: "441", value_units: "441",
      account_id: "30", account_owner_person_id: "7", account_currency_id: "1", is_placeholder: 0 });
  }
  if (bitcoinUsd) {
    Object.assign(selected[1], { valuation_currency_id: "2", valuation_currency_code: "USD" });
    originalLines[2].value_units = "781907";
    originalLines[3].value_units = "-781907";
    mergedLines[0].value_units = "781878";
    mergedLines[1].value_units = "-781907";
    mergedLines[2].value_units = "29";
  }
  const writes = [];
  const queryCalls = [];
  const responses = [
    [selected], [[]], [originalLines], [rates], [[]],
    [{ insertId: 1 }], [{ affectedRows: 0 }], [{ affectedRows: 1 }], [{ affectedRows: 1 }], [{ affectedRows: 1 }],
    [{ affectedRows: 2 }], [{ affectedRows: 1 }], [{ affectedRows: 1 }],
    [[{ transaction_id: String(retainedId), owner_person_id: "7", valuation_currency_id: foreign || bitcoinUsd ? "2" : "1", TransactionState: "posted" }]],
    [mergedLines.map(storedPosting)], [rates],
  ];
  if (foreign) {
    // One extra posting on the CAD side, plus a value rewrite and rate move when retaining the USD header.
    responses.splice(10, 0, ...Array.from({ length: retainedId === 81 ? 3 : 0 }, () => [{ affectedRows: 1 }]));
  }
  if (bitcoinDifference) responses.splice(10, 0, [{ affectedRows: 1 }]);
  if (bitcoinUsd && retainedId === 81) responses.splice(9, 0, [{ affectedRows: 1 }]);
  const connection = {
    async beginTransaction() { writes.push("BEGIN"); },
    async commit() { writes.push("COMMIT"); },
    async rollback() { writes.push("ROLLBACK"); },
    release() { writes.push("RELEASE"); },
    async query(sql, params) {
      const normalizedSql = sql.replace(/\s+/gu, " ").trim();
      writes.push(normalizedSql);
      queryCalls.push({ sql: normalizedSql, params });
      const response = responses.shift();
      assert.ok(response, `Unexpected connection query: ${sql}`);
      return response;
    },
  };
  const readResponses = [
    [[{ transaction_id: String(retainedId), TransactionDate: retainedId === 81 ? "2026-09-28" : "2026-09-26", TransactionAtUtc: null,
      description: "CAPITAL ONE ONLINE PYMT", TransactionState: "posted", valuation_currency_id: foreign ? "2" : "1" }]],
    [[
      { line_item_id: "902", amount_units: "9700", value_units: "9700", reconciliation_state: "unreconciled",
        reconciled_at: null, memo: null, account_id: "31", AccountName: "CC CapOne x7334",
        account_currency_id: "1", CurrencyAbbreviation: "USD", scale: "2" },
      { line_item_id: "904", amount_units: "-9700", value_units: "-9700", reconciliation_state: "cleared",
        reconciled_at: null, memo: "Imported checking memo\nCAPITAL ONE PAYMENT",
        account_id: "44", AccountName: "Checking",
        account_currency_id: "1", CurrencyAbbreviation: "USD", scale: "2" },
    ]],
    [[]], [[]],
    [[{ absorbed_transaction_id: "82", absorbed_transaction_date: "2026-09-26",
      absorbed_description: "CAPITAL ONE PAYMENT", absorbed_source_system: "statement",
      absorbed_source_id: "checking-1", absorbed_source_fingerprint: "b".repeat(64),
      created_at: "2026-11-17T12:00:00.000Z" }]],
  ];
  if (foreign) {
    const [readLines] = readResponses[1];
    readLines[0].value_units = "13095";
    Object.assign(readLines[1], { amount_units: "-12995", value_units: "-12995", account_currency_id: "2", CurrencyAbbreviation: "CAD" });
    readLines.push({ ...readLines[1], line_item_id: "905", account_id: "45", AccountName: "Bank fees",
      amount_units: "-100", value_units: "-100", memo: "Transfer fee" });
    readResponses[3] = [rates];
  }
  if (bitcoinDifference) {
    readResponses[0][0][0].TransactionDate = retainedId === 81 ? "2026-07-22" : "2026-07-20";
    if (bitcoinUsd) readResponses[0][0][0].valuation_currency_id = "2";
    readResponses[1][0] = mergedLines.map((line) => ({ ...line, CurrencyAbbreviation: "BTC", scale: "8" }));
  }
  const pool = {
    async getConnection() { return connection; },
    async query(sql) {
      writes.push(`READ ${sql.replace(/\s+/gu, " ").trim()}`);
      const response = readResponses.shift();
      assert.ok(response, `Unexpected pool query: ${sql}`);
      return response;
    },
  };
  return { pool, writes, queryCalls, responses, readResponses };
}

const reviewedBitcoinLines = [
  { lineItemId: 901, amountUnits: "-12059991", date: "2026-07-22" },
  { lineItemId: 903, amountUnits: "12060432", date: "2026-07-20" },
];

test("retains either selected header and its open suspense line with the exact 441-sat difference", async () => {
  for (const retainedId of [81, 82]) {
    const fixture = mergeFixture({ bitcoinDifference: true, retainedId });
    const merged = await mergeSuspenseTransferPair({
      pool: fixture.pool, personId: 7, lineItemIds: [901, 903], retainedTransactionId: retainedId,
      reviewedSuspenseLines: reviewedBitcoinLines,
    });
    const residualLineId = retainedId === 81 ? 901 : 903;
    assert.equal(merged.residualAmountUnits, "441");
    assert.equal(merged.retainedDate, retainedId === 81 ? "2026-07-22" : "2026-07-20");
    assert.deepEqual(merged.transaction.lineItems.map((line) => [line.id, line.amountUnits, line.valueUnits]),
      [[902, "12059991", "12059991"], [904, "-12060432", "-12060432"], [residualLineId, "441", "441"]]);
    assert.deepEqual(fixture.queryCalls.find((call) => call.sql.startsWith(
      "UPDATE line_items SET side = ?, amount_magnitude_units = ?"))?.params, ["debit", "441", "441", residualLineId]);
    assert.deepEqual(fixture.queryCalls.find((call) => call.sql === "DELETE FROM line_items WHERE line_item_id = ?")?.params,
      [retainedId === 81 ? 903 : 901]);
    assert.equal(fixture.responses.length, 0);
    assert.ok(fixture.writes.includes("COMMIT"));
  }
});

test("rejects an unequal pair unless both current lines were explicitly reviewed", async () => {
  for (const reviewedSuspenseLines of [undefined, [
    { ...reviewedBitcoinLines[0], amountUnits: "-12059990" }, reviewedBitcoinLines[1],
  ]]) {
    const fixture = mergeFixture({ bitcoinDifference: true });
    await assert.rejects(mergeSuspenseTransferPair({
      pool: fixture.pool, personId: 7, lineItemIds: [901, 903], retainedTransactionId: 81, reviewedSuspenseLines,
    }), { code: reviewedSuspenseLines ? "SUSPENSE_TRANSFER_REVIEW_CHANGED" : "SUSPENSE_TRANSFER_AMOUNT_MISMATCH" });
    assert.equal(fixture.queryCalls.length, 1);
    assert.ok(fixture.writes.includes("ROLLBACK"));
  }
});

test("carries the difference in an existing USD valuation without changing BTC quantities", async () => {
  const fixture = mergeFixture({ bitcoinDifference: true, bitcoinUsd: true });
  const merged = await mergeSuspenseTransferPair({
    pool: fixture.pool, personId: 7, lineItemIds: [901, 903], retainedTransactionId: 81,
    reviewedSuspenseLines: reviewedBitcoinLines,
  });
  assert.equal(merged.valuationCurrencyCode, "USD");
  assert.deepEqual(merged.transaction.lineItems.map((line) => [line.amountUnits, line.valueUnits]),
    [["12059991", "781878"], ["-12060432", "-781907"], ["441", "29"]]);
  assert.ok(fixture.writes.includes("COMMIT"));
});

test("merges exact opposite suspense imports into the user-selected transaction", async () => {
  const fixture = mergeFixture();
  const merged = await mergeSuspenseTransferPair({
    pool: fixture.pool, personId: 7, lineItemIds: [901, 903], retainedTransactionId: 81,
  });
  assert.equal(merged.retainedTransactionId, 81);
  assert.equal(merged.absorbedTransactionId, 82);
  assert.equal(merged.movedLineItemId, 904);
  assert.deepEqual(merged.transaction.lineItems.map((line) => line.id), [902, 904]);
  assert.equal(merged.transaction.lineItems[1].reconciliationState, "cleared");
  assert.equal(merged.transaction.lineItems[1].memo, "Imported checking memo\nCAPITAL ONE PAYMENT");
  assert.equal(merged.transaction.mergedTransactions[0].absorbedTransactionId, 82);
  assert.equal(fixture.responses.length, 0);
  assert.equal(fixture.readResponses.length, 0);
  assert.ok(fixture.writes.some((sql) => sql.includes("UPDATE accounting_transaction_import_items")));
  const copyTags = fixture.queryCalls.find((call) => call.sql.startsWith("INSERT INTO transactions_tags_join"));
  assert.deepEqual(copyTags?.params, [81, 82, 7]);
  assert.match(copyTags.sql, /ON DUPLICATE KEY UPDATE/);
  assert.deepEqual(fixture.queryCalls.find((call) =>
    call.sql.startsWith("UPDATE line_items SET transaction_id = ?, memo = ?"))?.params,
  [81, "Imported checking memo\nCAPITAL ONE PAYMENT", "credit", "9700", 904]);
  assert.ok(fixture.writes.some((sql) => sql.includes("DELETE FROM transactions")));
  assert.deepEqual(fixture.writes.filter((entry) => ["BEGIN", "COMMIT", "ROLLBACK", "RELEASE"].includes(entry)),
    ["BEGIN", "COMMIT", "RELEASE"]);
});

test("retains either header while merging a USD suspense match into CAD with a fee and a legacy rate", async () => {
  for (const retainedId of [81, 82]) {
    const fixture = mergeFixture({ foreign: true, retainedId });
    const merged = await mergeSuspenseTransferPair({
      pool: fixture.pool, personId: 7, lineItemIds: [901, 903], retainedTransactionId: retainedId,
    });
    assert.equal(merged.retainedTransactionId, retainedId);
    assert.equal(merged.transaction.valuationCurrencyId, 2);
    assert.equal(merged.valuationCurrencyCode, "CAD");
    assert.deepEqual(merged.movedLineItemIds, retainedId === 81 ? [904, 905] : [902]);
    assert.deepEqual(merged.transaction.lineItems.map((line) => [line.amountUnits, line.valueUnits]),
      [["9700", "13095"], ["-12995", "-12995"], ["-100", "-100"]]);
    const findParams = (prefix) => fixture.queryCalls.filter((call) => call.sql.startsWith(prefix)).map((call) => call.params);
    assert.deepEqual(findParams("UPDATE transactions SET valuation_currency_id"), [[2, retainedId, 7]]);
    assert.deepEqual(findParams("UPDATE xrates SET transaction_id"), retainedId === 81 ? [[81, 7, [71]]] : []);
    assert.deepEqual(findParams("UPDATE line_items SET side"), retainedId === 81 ? [["debit", "13095", 902]] : []);
    assert.deepEqual(findParams("UPDATE line_items SET transaction_id"), retainedId === 81
      ? [[81, "Imported checking memo\nCAPITAL ONE PAYMENT", "credit", "12995", 904], [81, "Transfer fee", "credit", "100", 905]]
      : [[82, "CAPITAL ONE ONLINE PYMT", "debit", "13095", 902]]);
    assert.equal(fixture.responses.length, 0);
    assert.equal(fixture.readResponses.length, 0);
    assert.ok(fixture.writes.includes("COMMIT"));
  }
});

test("rolls back when merging the matched suspense lines would require rounding or lose value", async () => {
  for (const options of [{ foreign: true, fractional: true }, { conflictingValue: true }]) {
    const fixture = mergeFixture(options);
    await assert.rejects(mergeSuspenseTransferPair({
      pool: fixture.pool, personId: 7, lineItemIds: [901, 903], retainedTransactionId: 81,
    }), { code: "SUSPENSE_TRANSFER_VALUE_MISMATCH" });
    assert.ok(fixture.writes.includes("ROLLBACK"));
    assert.ok(fixture.queryCalls.every((call) => call.sql.startsWith("SELECT")));
  }
});
