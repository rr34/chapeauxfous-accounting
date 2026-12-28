import { storedPosting } from "./posting-fixtures.js";
import test from "node:test";
import assert from "node:assert/strict";

process.env.MYSQL_HOST = "127.0.0.1";
process.env.MYSQL_USER = "test";
process.env.MYSQL_PASSWORD = "test";
process.env.MYSQL_DATABASE = "accounting_test";

const { createAccount, createTransaction, deleteAccount, getTransaction, listAccountLedger, listAccounts,
  listTransactionsPage, recordAccountView, updateAccount, updateTransaction,
  validateTransaction } = await import("../src/accounting.js");

test("ledger reads expose an optional UTC source instant while ordering by accounting date", async () => {
  const queries = [];
  const pool = { async query(sql) {
    queries.push(sql);
    if (sql.includes("COUNT(li.line_item_id)")) return [[{
      transaction_id: 44, TransactionDate: "2026-09-02", TransactionAtUtc: "2026-09-01 23:30:00.000",
      description: "Bitcoin sale", TransactionState: "posted", valuation_currency_id: 1,
      CurrencyAbbreviation: "USD", scale: 2, line_item_count: 2,
    }]];
    if (sql.includes("FROM transactions t WHERE")) return [[{
      transaction_id: 44, TransactionDate: "2026-09-02", TransactionAtUtc: "2026-09-01 23:30:00.000",
      description: "Bitcoin sale", TransactionState: "posted", valuation_currency_id: 1,
    }]];
    if (sql.includes("FROM line_items li JOIN accounts")) return [[{
      line_item_id: 10, source_at_utc: "2026-09-01 23:30:00.000", amount_units: "100",
      account_id: 11, AccountName: "Checking", account_currency_id: 1, CurrencyAbbreviation: "USD", scale: 2,
    }]];
    if (sql.includes("FROM lineitems_tags_join")) return [[]];
    if (sql.includes("FROM xrates")) return [[]];
    if (sql.includes("FROM accounting_transaction_merges")) return [[]];
    throw new Error(`Unexpected query: ${sql}`);
  } };
  const page = await listTransactionsPage(pool, 7);
  assert.equal(page.transactions[0].date, "2026-09-02");
  assert.equal(page.transactions[0].transactionAt, "2026-09-01T23:30:00.000Z");
  assert.match(queries[0], /ORDER BY t\.TransactionDate DESC, t\.transaction_id DESC/);
  const detail = await getTransaction(pool, 7, 44);
  assert.equal(detail.date, "2026-09-02");
  assert.equal(detail.lineItems[0].sourceAt, "2026-09-01T23:30:00.000Z");
});

test("account balances follow each account type's normal side", async () => {
  const accountTypes = [
    ["asset", "100", "100"],
    ["expense", "200", "200"],
    ["liability", "-300", "300"],
    ["income", "-400", "400"],
    ["equity", "500", "-500"],
  ];
  const pool = {
    async query(sql, params) {
      assert.deepEqual(params, [7]);
      assert.match(sql, /li\.reconciliation_state = 'reconciled'/);
      assert.match(sql, /li\.reconciled_at END\) AS latest_reconciled_date/);
      return [accountTypes.map(([type, rawBalance], index) => ({
        account_id: index + 1, AccountName: type, description: null, is_placeholder: 0,
        parent_account_id: null, AccountType: type, account_currency_id: 1,
        CurrencyAbbreviation: "USD", scale: 2, balance_units: rawBalance,
        latest_reconciled_date: index === 0 ? "2026-10-31" : null, archived_at: null,
        last_viewed_at: index === 0 ? "2026-11-21 15:04:05.123456" : null,
      }))];
    },
  };

  const accounts = await listAccounts(pool, 7);
  assert.deepEqual(accounts.map((account) => account.balanceUnits), accountTypes.map(([, , expected]) => expected));
  assert.equal(accounts[0].latestReconciledDate, "2026-10-31");
  assert.equal(accounts[1].latestReconciledDate, null);
  assert.equal(accounts[0].lastViewedAt, "2026-11-21T15:04:05.123Z");
  assert.equal(accounts[1].lastViewedAt, null);
});

test("recording an account view updates only an account owned by the authenticated person", async () => {
  const statements = [];
  const pool = { async query(sql, params) {
    statements.push({ sql, params });
    if (sql.startsWith("UPDATE accounts")) return [{ affectedRows: 1 }];
    if (sql.startsWith("SELECT last_viewed_at")) return [[{ last_viewed_at: "2026-11-21 16:17:18.654321" }]];
    throw new Error(`Unexpected query: ${sql}`);
  } };

  const result = await recordAccountView(pool, 7, 12);

  assert.deepEqual(result, { accountId: 12, lastViewedAt: "2026-11-21T16:17:18.654Z" });
  assert.deepEqual(statements.map((statement) => statement.params), [[12, 7], [12, 7]]);
  assert.match(statements[0].sql, /account_id = \? AND owner_person_id = \?/);
});

test("recording a view does not reveal an account owned by another person", async () => {
  const pool = { async query(sql, params) {
    assert.match(sql, /^UPDATE accounts/);
    assert.deepEqual(params, [12, 7]);
    return [{ affectedRows: 0 }];
  } };
  await assert.rejects(() => recordAccountView(pool, 7, 12), { status: 404, code: "ACCOUNT_NOT_FOUND" });
});

test("an account ledger groups split accounts and calculates its running balance", async () => {
  const pool = {
    async query(sql, params) {
      if (sql.includes("FROM accounts a")) {
        assert.deepEqual(params, [7, 2, 2]);
        return [[{
          account_id: 3, AccountName: "Checking", description: null, is_placeholder: 0,
          parent_account_id: 1, AccountType: "asset", account_currency_id: 1,
          CurrencyAbbreviation: "USD", scale: 2, balance_units: "200", archived_at: null,
        }]];
      }
      if (sql.includes("FROM line_items li")) {
        assert.deepEqual(params, [3, 7]);
        const split = (lineItemId, amountUnits, accountId, accountName, memo = null) => ({
          split_line_item_id: lineItemId, split_amount_units: amountUnits, split_memo: memo,
          split_account_id: accountId, split_account_name: accountName,
          split_currency_id: 1, split_currency_code: "USD", split_scale: 2,
        });
        return [[
          { line_item_id: 20, amount_units: "320", memo: null, transaction_id: 10,
            reconciliation_state: "reconciled", reconciled_at: "2026-08-31",
            TransactionDate: "2026-08-01", description: "Deposit", ...split(20, "320", 3, "Checking") },
          { line_item_id: 20, amount_units: "320", memo: null, transaction_id: 10,
            reconciliation_state: "reconciled", reconciled_at: "2026-08-31",
            TransactionDate: "2026-08-01", description: "Deposit", ...split(22, "-320", 8, "Income") },
          { line_item_id: 21, amount_units: "-120", memo: "Lunch", transaction_id: 11,
            reconciliation_state: "unreconciled", reconciled_at: null,
            TransactionDate: "2026-08-02", description: "Card purchase", ...split(21, "-120", 3, "Checking", "Lunch") },
          { line_item_id: 21, amount_units: "-120", memo: "Lunch", transaction_id: 11,
            reconciliation_state: "unreconciled", reconciled_at: null,
            TransactionDate: "2026-08-02", description: "Card purchase", ...split(23, "100", 9, "Food") },
          { line_item_id: 21, amount_units: "-120", memo: "Lunch", transaction_id: 11,
            reconciliation_state: "unreconciled", reconciled_at: null,
            TransactionDate: "2026-08-02", description: "Card purchase", ...split(24, "20", 10, "Tax") },
        ]];
      }
      if (sql.includes("FROM line_item_evidence_links")) {
        assert.deepEqual(params, [7, 20, 21]);
        return [[{ line_item_id: 21, evidence_file_id: 5, original_file_name: "Receipt breakdown.json",
          media_type: "text/plain", byte_size: 48, sha256: "a".repeat(64),
          evidence_role: "purchase_breakdown", source_record_id: "2" }]];
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  };

  const result = await listAccountLedger(pool, 7, 3);
  assert.equal(result.account.name, "Checking");
  assert.deepEqual(result.entries, [
    { lineItemId: 20, transactionId: 10, date: "2026-08-01", description: "Deposit", memo: null,
      reconciliationState: "reconciled", reconciledAt: "2026-08-31",
      splitAccountNames: ["Income"], splits: [
        { lineItemId: 20, accountId: 3, accountName: "Checking", memo: null, amountUnits: "320",
          currencyId: 1, currencyCode: "USD", scale: 2 },
        { lineItemId: 22, accountId: 8, accountName: "Income", memo: null, amountUnits: "-320",
          currencyId: 1, currencyCode: "USD", scale: 2 },
      ], evidenceFiles: [],
      debitUnits: "320", creditUnits: null, runningBalanceUnits: "320" },
    { lineItemId: 21, transactionId: 11, date: "2026-08-02", description: "Card purchase", memo: "Lunch",
      reconciliationState: "unreconciled", reconciledAt: null,
      splitAccountNames: ["Food", "Tax"], splits: [
        { lineItemId: 21, accountId: 3, accountName: "Checking", memo: "Lunch", amountUnits: "-120",
          currencyId: 1, currencyCode: "USD", scale: 2 },
        { lineItemId: 23, accountId: 9, accountName: "Food", memo: null, amountUnits: "100",
          currencyId: 1, currencyCode: "USD", scale: 2 },
        { lineItemId: 24, accountId: 10, accountName: "Tax", memo: null, amountUnits: "20",
          currencyId: 1, currencyCode: "USD", scale: 2 },
      ], evidenceFiles: [{
        id: 5, fileName: "Receipt breakdown.json", mediaType: "text/plain", byteSize: 48,
        sha256: `sha256:${"a".repeat(64)}`, role: "purchase_breakdown", sourceRecordId: "2",
        startDate: null, startAmountUnits: null, endDate: null, endAmountUnits: null,
        currencyId: null, currencyCode: null, scale: null, downloadPath: "/api/evidence-files/5/content",
      }],
      debitUnits: null, creditUnits: "120", runningBalanceUnits: "200" },
  ]);
});

test("a credit-normal account register keeps journal sides and reverses running-balance math", async () => {
  const pool = {
    async query(sql, params) {
      if (sql.includes("FROM accounts a")) {
        assert.deepEqual(params, [7, 2, 2]);
        return [[{
          account_id: 3, AccountName: "Credit card", description: null, is_placeholder: 0,
          parent_account_id: 1, AccountType: "liability", account_currency_id: 1,
          CurrencyAbbreviation: "USD", scale: 2, balance_units: "-200", archived_at: null,
        }]];
      }
      if (sql.includes("FROM line_items li")) {
        assert.deepEqual(params, [3, 7]);
        return [[
          { line_item_id: 20, amount_units: "-320", memo: null, transaction_id: 10,
            reconciliation_state: "unreconciled", reconciled_at: null,
            TransactionDate: "2026-08-01", description: "Purchase",
            split_line_item_id: 20, split_amount_units: "-320", split_memo: null,
            split_account_id: 3, split_account_name: "Credit card",
            split_currency_id: 1, split_currency_code: "USD", split_scale: 2 },
          { line_item_id: 21, amount_units: "120", memo: null, transaction_id: 11,
            reconciliation_state: "unreconciled", reconciled_at: null,
            TransactionDate: "2026-08-02", description: "Payment",
            split_line_item_id: 21, split_amount_units: "120", split_memo: null,
            split_account_id: 3, split_account_name: "Credit card",
            split_currency_id: 1, split_currency_code: "USD", split_scale: 2 },
        ]];
      }
      if (sql.includes("FROM line_item_evidence_links")) {
        assert.deepEqual(params, [7, 20, 21]);
        return [[]];
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  };

  const result = await listAccountLedger(pool, 7, 3);
  assert.equal(result.account.balanceUnits, "200");
  assert.deepEqual(result.entries.map(({ debitUnits, creditUnits, runningBalanceUnits }) => ({
    debitUnits, creditUnits, runningBalanceUnits,
  })), [
    { debitUnits: null, creditUnits: "320", runningBalanceUnits: "320" },
    { debitUnits: "120", creditUnits: null, runningBalanceUnits: "200" },
  ]);
});

test("transaction creation rejects impossible dates before opening a transaction", async () => {
  let opened = false;
  await assert.rejects(
    createTransaction({ personId: 7, transactionDate: "2026-02-30", valuationCurrencyId: 1,
      lineItems: [{}, {}] }, async () => { opened = true; }),
    (error) => error.code === "INVALID_TRANSACTION_DATE",
  );
  assert.equal(opened, false);
});

test("transaction creation rejects a non-UTC source time before opening a transaction", async () => {
  let opened = false;
  await assert.rejects(
    createTransaction({ personId: 7, transactionDate: "2026-09-02",
      transactionAt: "2026-09-01T19:30:00-04:00", valuationCurrencyId: 1,
      lineItems: [{}, {}] }, async () => { opened = true; }),
    (error) => error.code === "INVALID_TRANSACTION_AT",
  );
  assert.equal(opened, false);
});

test("transaction source identity must be complete", async () => {
  await assert.rejects(
    createTransaction({ personId: 7, transactionDate: "2026-02-28", valuationCurrencyId: 1,
      sourceSystem: "bank", lineItems: [{}, {}] }, async () => assert.fail("transaction should not open")),
    (error) => error.code === "INCOMPLETE_SOURCE_IDENTITY",
  );
});

test("an existing transaction is updated atomically without replacing retained line items", async () => {
  const statements = [];
  const runInTransaction = async (work) => work({
    async query(sql, params) {
      statements.push({ sql, params });
      if (sql.includes("SELECT transaction_id, TransactionState")) {
        return [[{ transaction_id: 44, TransactionState: "posted" }]];
      }
      if (sql.includes("FROM currencies")) {
        return [[{ currency_id: 3, owner_person_id: null, CurrencyAbbreviation: "USD",
          display_name: "US Dollar", currency_type: "iso_4217", scale: 2 }]];
      }
      if (sql.includes("SELECT line_item_id") && !sql.includes("JOIN accounts")) {
        return [[{ line_item_id: 10, account_id: 20 }, { line_item_id: 11, account_id: 21 }]];
      }
      if (sql.includes("FROM accounts") && sql.includes("owner_person_id")) {
        return [[{ account_id: params[0], account_currency_id: 3, is_placeholder: 0, archived_at: null }]];
      }
      if (sql.includes("SELECT transaction_id, owner_person_id")) {
        return [[{ transaction_id: 44, owner_person_id: 7, valuation_currency_id: 3,
          TransactionState: "posted" }]];
      }
      if (sql.includes("FROM line_items li") && sql.includes("JOIN accounts")) {
        return [[
          { line_item_id: 10, side: "debit", amount_magnitude_units: "1250", value_magnitude_units: "1250", account_id: 20,
            account_owner_person_id: 7, account_currency_id: 3, is_placeholder: 0 },
          { line_item_id: 11, side: "credit", amount_magnitude_units: "1250", value_magnitude_units: "1250", account_id: 21,
            account_owner_person_id: 7, account_currency_id: 3, is_placeholder: 0 },
        ]];
      }
      if (sql.includes("FROM xrates")) return [[]];
      if (sql.startsWith("UPDATE") || sql.startsWith("DELETE")) return [{ affectedRows: 1 }];
      throw new Error(`Unexpected query: ${sql}`);
    },
  });

  const result = await updateTransaction({
    personId: 7, transactionId: 44, description: "Corrected", transactionDate: "2026-08-12",
    valuationCurrencyId: 3, rates: [], lineItems: [
      { id: 10, accountId: 20, amountUnits: "1250", valueUnits: "1250", memo: "Debit", sourceAt: "2026-08-12T19:30:00Z" },
      { id: 11, accountId: 21, amountUnits: "-1250", valueUnits: "-1250", memo: "Credit", sourceAt: "2026-08-12T22:00:00Z" },
    ],
  }, runInTransaction);

  assert.equal(result.transactionId, 44);
  assert.equal(result.state, "posted");
  assert.equal(result.validation.valid, true);
  const lineUpdates = statements.filter(({ sql }) => sql.includes("UPDATE line_items"));
  assert.equal(lineUpdates.length, 2);
  assert.deepEqual(lineUpdates.map(({ params }) => params.slice(0, 3)),
    [["debit", "1250", "1250"], ["credit", "1250", "1250"]]);
  assert.deepEqual(lineUpdates.map(({ params }) => params.slice(-2)), [[10, 44], [11, 44]]);
  assert.equal(statements.some(({ sql }) => sql.startsWith("INSERT INTO line_items")), false);
  const headerUpdate = statements.find(({ sql }) => sql.startsWith("UPDATE transactions"));
  assert.doesNotMatch(headerUpdate.sql, /TransactionAtUtc/);
  assert.deepEqual(lineUpdates.map(({ params }) => params.at(-3)),
    ["2026-08-12 19:30:00.000", "2026-08-12 22:00:00.000"]);
});

test("a ledger edit cannot change an applied invoice payment split", async () => {
  const runInTransaction = async (work) => work({
    async query(sql) {
      if (sql.includes("SELECT transaction_id, TransactionState")) return [[{
        transaction_id: 44, TransactionState: "posted", valuation_currency_id: 3,
      }]];
      if (sql.includes("FROM currencies")) return [[{ currency_id: 3, CurrencyAbbreviation: "USD", scale: 2 }]];
      assert.match(sql, /has_invoice_payment/);
      return [[{ line_item_id: 10, account_id: 20, amount_units: "1250" },
        { line_item_id: 11, account_id: 21, amount_units: "-1250", value_units: "-1250",
          memo: "Payment", has_invoice_payment: 1 }]];
    },
  });
  await assert.rejects(updateTransaction({
    personId: 7, transactionId: 44, transactionDate: "2026-08-12", valuationCurrencyId: 3, lineItems: [
      { id: 10, accountId: 20, amountUnits: "1250" },
      { id: 11, accountId: 21, amountUnits: "-1250", memo: "Changed outside the invoice" },
    ],
  }, runInTransaction), { code: "INVOICE_PAYMENT_LINE_LOCKED" });
});

test("a reconciled account line cannot be moved or have its amount changed", async () => {
  const runInTransaction = async (work) => work({
    async query(sql) {
      if (sql.includes("SELECT transaction_id, TransactionState")) return [[{
        transaction_id: 44, TransactionState: "posted", TransactionDate: "2026-08-12",
        valuation_currency_id: 3,
      }]];
      if (sql.includes("FROM currencies")) return [[{ currency_id: 3, owner_person_id: null,
        CurrencyAbbreviation: "USD", display_name: "US Dollar", currency_type: "iso_4217", scale: 2 }]];
      if (sql.includes("SELECT line_item_id") && !sql.includes("JOIN accounts")) return [[
        { line_item_id: 10, account_id: 20, amount_units: "1250", value_units: "1250",
          reconciliation_state: "reconciled" },
        { line_item_id: 11, account_id: 21, amount_units: "-1250", value_units: "-1250",
          reconciliation_state: "unreconciled" },
      ]];
      throw new Error(`Unexpected query: ${sql}`);
    },
  });
  await assert.rejects(updateTransaction({
    personId: 7, transactionId: 44, description: "Changed", transactionDate: "2026-08-12",
    valuationCurrencyId: 3, rates: [], lineItems: [
      { id: 10, accountId: 99, amountUnits: "1250", valueUnits: "1250" },
      { id: 11, accountId: 21, amountUnits: "-1250", valueUnits: "-1250" },
    ],
  }, runInTransaction), (error) => error.code === "RECONCILED_LINE_IMMUTABLE"
    && error.details.lineItemId === 10);
});

function fakeConnection({ lines, rates }) {
  return {
    async query(sql) {
      if (sql.includes("FROM transactions")) {
        return [[{ transaction_id: 44, owner_person_id: 7, valuation_currency_id: 3, TransactionState: "draft" }]];
      }
      if (sql.includes("FROM line_items li")) return [lines.map(storedPosting)];
      if (sql.includes("FROM xrates")) return [rates];
      throw new Error(`Unexpected query: ${sql}`);
    },
  };
}

test("BTC purchased with PEN balances without USD", async () => {
  const result = await validateTransaction(fakeConnection({
    lines: [
      { line_item_id: 1, amount_units: "1000000", account_id: 10, account_owner_person_id: 7, account_currency_id: 2 },
      { line_item_id: 2, amount_units: "-150000", account_id: 11, account_owner_person_id: 7, account_currency_id: 3 },
    ],
    rates: [
      { xrate_id: 1, from_units: "1000000", from_currency_id: 2, to_units: "150000", to_currency_id: 3 },
    ],
  }), 44, 7);
  assert.equal(result.valid, true);
  assert.deepEqual(result.foreignCurrencyIds, [2]);
});

test("explicit line values allow different rates for the same foreign currency", async () => {
  const result = await validateTransaction(fakeConnection({
    lines: [
      { line_item_id: 1, amount_units: "1000", value_units: "10000", account_id: 10,
        account_owner_person_id: 7, account_currency_id: 2 },
      { line_item_id: 2, amount_units: "-500", value_units: "-6000", account_id: 10,
        account_owner_person_id: 7, account_currency_id: 2 },
      { line_item_id: 3, amount_units: "-4000", value_units: "-4000", account_id: 11,
        account_owner_person_id: 7, account_currency_id: 3 },
    ],
    rates: [],
  }), 44, 7);
  assert.equal(result.valid, true);
  assert.deepEqual(result.foreignCurrencyIds, [2]);
});

test("a foreign commodity amount may intentionally carry zero transaction value", async () => {
  const result = await validateTransaction(fakeConnection({
    lines: [
      { line_item_id: 1, amount_units: "142742", value_units: "0", account_id: 10,
        account_owner_person_id: 7, account_currency_id: 2, is_placeholder: 0 },
    ],
    rates: [],
  }), 44, 7);
  assert.equal(result.valid, true);
  assert.equal(result.lineItemCount, 1);
});

test("an ordinary one-line transaction is still rejected", async () => {
  await assert.rejects(
    validateTransaction(fakeConnection({
      lines: [
        { line_item_id: 1, amount_units: "100", value_units: "100", account_id: 10,
          account_owner_person_id: 7, account_currency_id: 2, is_placeholder: 0 },
      ],
      rates: [],
    }), 44, 7),
    (error) => error.code === "TOO_FEW_LINE_ITEMS",
  );
});

test("a foreign line cannot carry transaction value without a commodity amount", async () => {
  await assert.rejects(
    validateTransaction(fakeConnection({
      lines: [
        { line_item_id: 1, amount_units: "0", value_units: "100", account_id: 10,
          account_owner_person_id: 7, account_currency_id: 2, is_placeholder: 0 },
        { line_item_id: 2, amount_units: "-100", value_units: "-100", account_id: 11,
          account_owner_person_id: 7, account_currency_id: 3, is_placeholder: 0 },
      ],
      rates: [],
    }), 44, 7),
    (error) => error.code === "VALUE_WITHOUT_AMOUNT",
  );
});

test("posting fails when a foreign commodity has no transaction rate", async () => {
  await assert.rejects(
    validateTransaction(fakeConnection({
      lines: [
        { line_item_id: 1, amount_units: "1000000", account_id: 10, account_owner_person_id: 7, account_currency_id: 2 },
        { line_item_id: 2, amount_units: "-150000", account_id: 11, account_owner_person_id: 7, account_currency_id: 3 },
      ],
      rates: [],
    }), 44, 7),
    (error) => error.code === "MISSING_RATE",
  );
});

test("posting fails when a line item uses a placeholder account", async () => {
  await assert.rejects(
    validateTransaction(fakeConnection({
      lines: [
        { line_item_id: 1, amount_units: "100", account_id: 10, account_owner_person_id: 7, account_currency_id: 3, is_placeholder: 1 },
        { line_item_id: 2, amount_units: "-100", account_id: 11, account_owner_person_id: 7, account_currency_id: 3, is_placeholder: 0 },
      ],
      rates: [],
    }), 44, 7),
    (error) => error.code === "PLACEHOLDER_ACCOUNT",
  );
});

test("an owner can edit ordinary account fields", async () => {
  const statements = [];
  const runInTransaction = async (work) => work({
    async query(sql, params) {
      statements.push({ sql, params });
      if (sql.includes("FROM people2_people")) return [[{ person_id: 7 }]];
      if (sql.startsWith("UPDATE accounts")) return [{ affectedRows: 1 }];
      if (sql.includes("AccountName") && sql.includes("FROM accounts")) {
        return [[{
          account_id: 3, AccountName: "Equity", description: null, is_placeholder: 0,
          parent_account_id: null, AccountType: "equity", account_currency_id: 1,
        }]];
      }
      throw new Error(`Unexpected query: ${sql}`);
    },
  });
  const result = await updateAccount({
    personId: 7,
    accountId: 3,
    name: "Owner Equity",
    description: "Capital and retained earnings",
    placeholder: false,
    parentAccountId: null,
    type: "equity",
    currencyId: 1,
  }, runInTransaction);
  assert.deepEqual(result, { updated: true, accountId: 3 });
  const update = statements.at(-1);
  assert.match(update.sql, /^UPDATE accounts/);
  assert.deepEqual(update.params, ["Owner Equity", "Capital and retained earnings", false, false, null, "equity", 1, 3, 7]);
});

test("an account currency cannot change after transactions reference it", async () => {
  const runInTransaction = async (work) => work({
    async query(sql) {
      if (sql.includes("FROM accounting_invoice")) return [[]];
      if (sql.includes("FROM people2_people")) return [[{ person_id: 7 }]];
      if (sql.includes("AccountName") && sql.includes("FROM accounts")) {
        return [[{
          account_id: 3, AccountName: "Equity", description: null, is_placeholder: 0,
          parent_account_id: null, AccountType: "equity", account_currency_id: 1,
        }]];
      }
      if (sql.includes("FROM line_items")) return [[{ line_item_id: 9 }]];
      throw new Error(`Unexpected query: ${sql}`);
    },
  });
  await assert.rejects(
    updateAccount({
      personId: 7, accountId: 3, name: "Equity", description: null, placeholder: false,
      parentAccountId: null, type: "equity", currencyId: 2,
    }, runInTransaction),
    (error) => error.code === "ACCOUNT_CURRENCY_IN_USE" && error.status === 409,
  );
});

test("one postable suspense account may be designated per owner and currency", async () => {
  const statements = [];
  const runInTransaction = async (work) => work({
    async query(sql, params) {
      statements.push({ sql, params });
      if (sql.includes("FROM accounting_invoices")) return [[]];
      if (sql.includes("FROM people2_people")) return [[{ person_id: 7 }]];
      if (sql.includes("is_suspense = 1")) return [[]];
      if (sql.includes("AccountName") && sql.includes("FROM accounts")) return [[{
        account_id: 3, AccountName: "Ask Accountant", description: null, is_placeholder: 0,
        is_suspense: 0, parent_account_id: null, AccountType: "asset", account_currency_id: 1,
      }]];
      if (sql.startsWith("UPDATE accounts")) return [{ affectedRows: 1 }];
      throw new Error(`Unexpected query: ${sql}`);
    },
  });
  await updateAccount({ personId: 7, accountId: 3, name: "Ask Accountant", description: null,
    suspense: true, placeholder: false, parentAccountId: null, type: "asset", currencyId: 1 }, runInTransaction);
  assert.equal(statements.at(-1).params[3], true);
  assert.match(statements[0].sql, /FROM people2_people/);

  const conflictingTransaction = async (work) => work({
    async query(sql) {
      if (sql.includes("FROM people2_people")) return [[{ person_id: 7 }]];
      if (sql.includes("FROM accounting_invoices")) return [[]];
      if (sql.includes("is_suspense = 1")) return [[{ account_id: 8 }]];
      if (sql.includes("AccountName") && sql.includes("FROM accounts")) return [[{
        account_id: 3, AccountName: "Ask Accountant", description: null, is_placeholder: 0,
        is_suspense: 0, parent_account_id: null, AccountType: "asset", account_currency_id: 1,
      }]];
      throw new Error(`Unexpected query: ${sql}`);
    },
  });
  await assert.rejects(updateAccount({ personId: 7, accountId: 3, name: "Ask Accountant",
    suspense: true, placeholder: false, parentAccountId: null, type: "asset", currencyId: 1 },
  conflictingTransaction), (error) => error.code === "SUSPENSE_ACCOUNT_ALREADY_DESIGNATED");
});

test("a newly created suspense account is checked before insertion", async () => {
  const statements = [];
  const runInTransaction = async (work) => work({
    async query(sql, params) {
      statements.push({ sql, params });
      if (sql.includes("FROM people2_people")) return [[{ person_id: 7 }]];
      if (sql.includes("is_suspense = 1")) return [[]];
      if (sql.includes("FROM currencies")) return [[{ currency_id: 1, owner_person_id: null,
        CurrencyAbbreviation: "USD", display_name: "US Dollar", currency_type: "iso_4217", scale: 2 }]];
      if (sql.startsWith("INSERT INTO accounts")) return [{ insertId: 9 }];
      throw new Error(`Unexpected query: ${sql}`);
    },
  });
  const created = await createAccount({ personId: 7, name: "Ask Accountant", type: "asset",
    currencyId: 1, suspense: true, parentAccountId: null }, runInTransaction);
  assert.equal(created.id, 9);
  assert.match(statements.at(-1).sql, /is_suspense/);
  assert.equal(statements.at(-1).params[4], true);
});

function deletionTransaction({ account = { account_id: 3, AccountName: "Equity" }, children = [], lineItems = [], assertions = [], invoices = [] } = {}) {
  const statements = [];
  const runInTransaction = async (work) => work({
    async query(sql, params) {
      statements.push({ sql, params });
      if (sql.startsWith("DELETE FROM accounts")) return [{ affectedRows: 1 }];
      if (sql.includes("FROM accounts") && sql.includes("owner_person_id")) {
        return [account ? [account] : []];
      }
      if (sql.includes("FROM accounts") && sql.includes("parent_account_id")) return [children];
      if (sql.includes("FROM line_items")) return [lineItems];
      if (sql.includes("FROM account_balance_assertions")) return [assertions];
      if (sql.includes("FROM accounting_invoices")) return [invoices];
      throw new Error(`Unexpected query: ${sql}`);
    },
  });
  return { statements, runInTransaction };
}

test("an empty leaf account can be permanently deleted by its owner", async () => {
  const transaction = deletionTransaction();
  const result = await deleteAccount({ personId: 7, accountId: 3 }, transaction.runInTransaction);
  assert.deepEqual(result, { deleted: true, accountId: 3, name: "Equity" });
  assert.equal(transaction.statements.at(-1).sql.startsWith("DELETE FROM accounts"), true);
  assert.deepEqual(transaction.statements.at(-1).params, [3, 7]);
});

test("account deletion does not reveal or delete another user's account", async () => {
  const transaction = deletionTransaction({ account: null });
  await assert.rejects(
    deleteAccount({ personId: 7, accountId: 3 }, transaction.runInTransaction),
    (error) => error.code === "ACCOUNT_NOT_FOUND" && error.status === 404,
  );
  assert.equal(transaction.statements.some(({ sql }) => sql.startsWith("DELETE FROM accounts")), false);
});

test("account deletion reports application-level blockers before deleting", async () => {
  for (const [fixture, code] of [
    [{ children: [{ account_id: 4 }] }, "ACCOUNT_HAS_CHILDREN"],
    [{ lineItems: [{ line_item_id: 9 }] }, "ACCOUNT_HAS_TRANSACTIONS"],
    [{ assertions: [{ account_balance_assertion_id: 12 }] }, "ACCOUNT_HAS_BALANCE_ASSERTIONS"],
  ]) {
    const transaction = deletionTransaction(fixture);
    await assert.rejects(
      deleteAccount({ personId: 7, accountId: 3 }, transaction.runInTransaction),
      (error) => error.code === code && error.status === 409,
    );
    assert.equal(transaction.statements.some(({ sql }) => sql.startsWith("DELETE FROM accounts")), false);
  }
});
