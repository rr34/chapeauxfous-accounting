import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

process.env.MYSQL_HOST = "127.0.0.1";
process.env.MYSQL_USER = "test";
process.env.MYSQL_DATABASE = "accounting_test";
const { createInvoiceService, invoiceTableQuery } = await import("../src/invoices.js");
const { readLedgerInvoiceLinks, readInvoiceLines } = await import("../src/invoice-ledger.js");
const { createAccountingMcpServer } = await import("../src/mcp.js");
const { extractDeferredActionReference } = await import("../../../agent-chapeaux-fous/src/deferred-actions.mjs");

const id = "4fe90874-623c-4a4e-9ceb-4ac43f89a610";
const revision = "c7b93470-acde-4c4f-83f2-ef4b3b24aaab";
const accountId = "acct_test";
const env = {
  STRIPE_SECRET_KEY: "sk_test_fixture",
  STRIPE_CONNECT_WEBHOOK_SECRET: "whsec_fixture",
  ACCOUNTING_STRIPE_STATE_SECRET: "fixture-state-secret-at-least-32-characters",
};
const accounts = [
  { account_id: 11, type: "asset", name: "Accounts Receivable", is_suspense: 0, account_currency_id: 1, scale: 2 },
  { account_id: 12, type: "expense", name: "Suspense", is_suspense: 1, account_currency_id: 1, scale: 2 },
  { account_id: 13, type: "income", name: "Revenue", is_suspense: 0, account_currency_id: 1, scale: 2 },
];

test("payer suggestions reuse recent name and email pairs from the owner's invoices", async () => {
  const service = createInvoiceService({ async execute(sql, values) {
    assert.match(sql, /WHERE owner_person_id = \? AND \(\? IS NULL OR invoice_id <> \?\)/);
    assert.match(sql, /LOCATE\(LOWER\(\?\), LOWER\(COALESCE\(payer_email, ''\)\)\)/);
    assert.match(sql, /GROUP BY LOWER\(TRIM\(COALESCE\(payer_name, ''\)\)\), LOWER\(TRIM\(COALESCE\(payer_email, ''\)\)\)/);
    assert.match(sql, /ORDER BY latest_invoice_number DESC LIMIT 12/);
    assert.match(sql, /WHERE i.owner_person_id = \?/);
    assert.deepEqual(values, [7, id, id, "acme", "acme", "acme", 7]);
    return [[
      { payer_name: "Acme", payer_email: "billing@acme.example" },
      { payer_name: "Acme", payer_email: "ap@acme.example" },
      { payer_name: "Acme East", payer_email: null },
    ]];
  } });
  assert.deepEqual(await service.pastPayers(7, { text: "acme", excludeInvoiceId: id }), [
    { name: "Acme", email: "billing@acme.example" },
    { name: "Acme", email: "ap@acme.example" },
    { name: "Acme East", email: "" },
  ]);
});

test("invoice table filters before paginating and totals ledger splits by account on the returned page", async () => {
  const row = { invoice_id: id, invoice_number: "27", posting_date: "2026-11-15",
    payer_name: "Acme", payer_email: null, invoice_status: "paid", amount_minor: "500", outstanding_minor: "0",
    receivable_account_id: "11", currency: "USD" };
  const invoiceIds = [id, ...Array.from({ length: 25 }, (_, index) => `${id.slice(0, -2)}${String(index).padStart(2, "0")}`)];
  const service = createInvoiceService({ async execute(sql, params) {
    if (sql.includes("SUM(li.amount_units)")) {
      assert.match(sql, /li.transaction_id = t.transaction_id AND li.account_id <> i.receivable_account_id/);
      assert.match(sql, /WHERE i.owner_person_id = \? AND i.invoice_id IN/);
      assert.match(sql, /GROUP BY i.invoice_id, i.currency, a.account_id/);
      assert.deepEqual(params, [7, ...invoiceIds.slice(0, 25)]);
      return [[
        { invoice_id: id, currency: "USD", account_id: "14", account_name: "Advance", amount_units: "500", scale: 3 },
        { invoice_id: id, currency: "USD", account_id: "13", account_name: "Labor", amount_units: "-3000", scale: 3 },
        { invoice_id: id, currency: "USD", account_id: "12", account_name: "Materials", amount_units: "-2500", scale: 3 },
      ]];
    }
    assert.match(sql, /LEFT JOIN transactions t ON t.transaction_id = i.ledger_transaction_id/);
    assert.match(sql, /t.owner_person_id = i.owner_person_id AND t.TransactionState = 'posted'/);
    assert.match(sql, /WHERE i.owner_person_id = \? AND t.TransactionDate >= \? AND t.TransactionDate <= \?/);
    assert.match(sql, /i.invoice_number = \?.*LOCATE.*i.invoice_status = \?/);
    assert.match(sql, /ORDER BY \(t.TransactionDate\) IS NULL, t.TransactionDate ASC, i.invoice_number DESC LIMIT \? OFFSET \?/);
    assert.deepEqual(params, [7, "2026-11-01", "2026-11-30", 27, "Acme", "paid", 26, 25]);
    return [invoiceIds.map((invoice_id, index) => ({ ...row, invoice_id, invoice_number: String(27 + index) }))];
  } });
  const result = await service.listTable(7, invoiceTableQuery.parse({
    sort: "postingDate", direction: "asc", offset: "25", postedFrom: "2026-11-01",
    postedThrough: "2026-11-30", invoiceNumber: "27", customer: " Acme ", status: "paid",
  }));
  assert.equal(result.nextOffset, 50);
  assert.equal(result.objects.length, 25);
  assert.deepEqual(result.objects[0], { id, invoiceNumber: 27, postingDate: "2026-11-15",
    payerName: "Acme", payerEmail: null, status: "paid", amountMinor: 500, currency: "USD",
    outstandingMinor: 0, receivableAccountId: 11, splitAccounts: [
      { accountId: 14, accountName: "Advance", amountMinor: -50 },
      { accountId: 13, accountName: "Labor", amountMinor: 300 },
      { accountId: 12, accountName: "Materials", amountMinor: 250 },
    ] });
  assert.deepEqual(result.objects[1].splitAccounts, []);
  assert.equal(invoiceTableQuery.safeParse({ sort: "unknown" }).success, false);
  assert.equal(invoiceTableQuery.safeParse({ postedFrom: "2026-11-30", postedThrough: "2026-11-01" }).success, false);
});

test("project logs and invoices are filtered before pagination", async () => {
  const queries = [];
  const service = createInvoiceService({ async getConnection() {
    return { async beginTransaction() {}, async commit() {}, release() {}, async execute(sql, params) {
      queries.push(sql);
      assert.deepEqual(params, [7, 26, 25]);
      return [[]];
    } };
  } });
  for (const view of ["project-logs", "invoices"]) {
    await service.listTable(7, invoiceTableQuery.parse({ view, offset: "25" }));
  }
  assert.match(queries[0], /WHERE i.owner_person_id = \? AND \(COALESCE\(/);
  assert.match(queries[1], /WHERE i.owner_person_id = \? AND NOT \(COALESCE\(/);
  for (const query of queries) {
    assert.match(query, /tag.tag_key = 'accounting.invoice.work_role'/);
    assert.match(query, /i.invoice_status = 'draft' AND i.stripe_invoice_id IS NULL\)\).*ORDER BY.*LIMIT \? OFFSET \?/s);
  }
});

test("the mixed list returns the unbilled queue separately from invoice balances", async () => {
  const common = { currency: "USD", receivable_account_id: "11", work_list_id: id };
  const rows = [
    { ...common, invoice_id: id, invoice_number: 27, invoice_status: "draft", amount_minor: "9400",
      work_role: "work", is_project_log: 1 },
    { ...common, invoice_id: revision, invoice_number: 28, invoice_status: "open", amount_minor: "6000",
      outstanding_minor: "3500", work_role: "snapshot", is_project_log: 0 },
  ];
  const service = createInvoiceService({ async getConnection() {
    return { async beginTransaction() {}, async commit() {}, release() {}, async execute(sql, params) {
      if (sql.includes("GROUP BY t.project_id")) {
        assert.deepEqual(params, [7, id]);
        assert.match(sql, /t.TransactionState = 'draft' AND i.invoice_status = 'draft' AND bill.invoice_id IS NULL/);
        assert.match(sql, /tag.tag_key = 'accounting.invoice.work_moved'/);
        assert.match(sql, /tag.tag_key = 'accounting.invoice.work_bill'/);
        assert.doesNotMatch(sql, /li.work_status/);
        return [[{ project_id: id, currency: "USD", scale: 2, amount_units: "-7400" }]];
      }
      if (sql.includes("GROUP BY i.invoice_id")) return [[]];
      assert.deepEqual(params, [7, 26, 0]);
      return [rows];
    } };
  } });
  const result = await service.listTable(7, invoiceTableQuery.parse({ view: "mixed" }));
  assert.deepEqual(result.objects.map((row) => [row.unbilledMinor, row.outstandingMinor]), [[7400, null], [null, 3500]]);
});

test("ledger invoice links identify exact billing and allocation rows without claiming the bank line", async () => {
  const base = { invoice_id: id, invoice_number: "27", currency: "USD", receivable_account_id: "11" };
  const charge = { ...base, line_item_id: "90", account_id: "11", payment_id: null };
  const billing = { ...base, line_item_id: "91", account_id: "13", payment_id: null, amount_units: "-500", scale: 2 };
  const credit = { ...base, line_item_id: "92", account_id: "11", payment_id: revision, amount_minor: "500" };
  const db = { async execute(sql, args) {
    if (sql.includes("UNION ALL")) {
      assert.deepEqual(args, [7, 42, 7, 42]);
      assert.match(sql, /JOIN line_items li ON li.line_item_id = p.line_item_id/);
      return [[charge, billing, credit]];
    }
    return [[billing]];
  } };
  const [invoiceLine] = await readInvoiceLines(db, base, { transaction_id: 42 });
  const links = await readLedgerInvoiceLinks(db, 7, 42);
  assert.deepEqual(links, [
    { invoiceId: id, invoiceNumber: 27, lineItemId: 90, kind: "posting", invoiceLineId: null },
    { invoiceId: id, invoiceNumber: 27, lineItemId: 91, kind: "posting", invoiceLineId: invoiceLine.invoice_line_id },
    { invoiceId: id, invoiceNumber: 27, lineItemId: 92, kind: "payment", paymentId: revision, amountMinor: 500, currency: "USD" },
  ]);
});

test("drafts can change recipient and append a line, while local paid invoices can correct recipient and due date", async () => {
  const row = {
    invoice_id: id, owner_person_id: 7, revision, payer_name: "Old name", payer_email: "old@example.com",
    currency: "USD", amount_minor: 2500, amount_paid_minor: 0, amount_remaining_minor: 2500,
    payment_methods: "ach_only", invoice_number: 16, invoice_status: "draft", stripe_invoice_id: null, receivable_account_id: 11, ledger_transaction_id: 42,
  };
  const lines = [{ line_item_id: 1, source_id: null, account_id: 11, amount_units: "2500" },
    { line_item_id: 2, source_id: id, description: "Work", amount_units: "-2500", account_id: 12, receipt_ref: null }];
  const db = {
    getConnection: async () => db,
    beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {},
    async execute(sql, values) {
      if (sql.startsWith("SELECT * FROM accounting_invoices")) {
        assert.deepEqual(values, [7, id]);
        return [[{ ...row }]];
      }
      if (sql.includes("FROM accounting_invoice_payments")) return [[]];
      if (sql.includes("FROM transactions")) return [[{ transaction_id: 42, TransactionState: "draft" }]];
      if (sql.includes("FROM line_items")) return [lines.filter((line) => line.account_id !== values[1])
        .map((line) => ({ ...line, scale: 2 }))];
      if (sql.includes("FROM accounts a JOIN currencies")) return [accounts];
      if (sql.startsWith("UPDATE line_items")) {
        const line = sql.includes("source_id IS NULL") ? lines[0] : lines.find((item) => item.line_item_id === values.at(-1));
        [line.account_id, line.amount_units, , line.description, line.receipt_ref] = values;
        line.receipt_ref = sql.includes("source_id IS NULL") ? null : line.receipt_ref;
        return [{ affectedRows: 1 }];
      }
      if (sql.startsWith("INSERT INTO line_items")) {
        const [, account_id, amount_units, , description, source_id, receipt_ref] = values;
        lines.push({ line_item_id: lines.length + 1, account_id, amount_units, description, source_id, receipt_ref });
        return [[]];
      }
      if (sql.startsWith("UPDATE transactions")) return [[]];
      if (sql.startsWith("UPDATE accounting_invoices SET receivable_account_id")) {
        [row.receivable_account_id, row.revision, row.due_on] = values; return;
      }
      if (sql.includes("amount_remaining_minor = NULL")) {
        row.amount_remaining_minor = null;
        row.amount_minor = values[6];
        row.revision = values[7];
      } else {
        assert.match(sql, /SET payer_name = \?, payer_email = \?, revision = \?/);
        [row.revision, row.due_on] = values.slice(2);
      }
      [row.payer_name, row.payer_email] = values;
    },
    async query(sql) {
      if (sql.includes("FROM transactions")) return [[{ valuation_currency_id: 1 }]];
      if (sql.includes("FROM line_items")) return [lines.map((line) => ({
        ...line, account_owner_person_id: 7, account_currency_id: 1, is_placeholder: 0,
      }))];
      assert.match(sql, /FROM xrates/);
      return [[]];
    },
  };
  const invoices = createInvoiceService(db, { env });
  const input = { payer_name: "New name", payer_email: "new@example.com", currency: "USD",
    lines: [{ description: "Work edited", amount_minor: 2500 }, { description: "More work", amount_minor: 500 }] };
  const saved = await invoices.saveDraft(7, input, { id, revision });
  assert.equal(saved.payerName, "New name");
  assert.equal(saved.invoiceNumber, 16);
  assert.match(saved.displayName, /^#16 /);
  assert.equal(saved.amountRemainingMinor, 3000);
  assert.equal(saved.lines[0].id, id);
  assert.equal(saved.lines[1].description, "More work");
  assert.equal(saved.receivableAccountId, 11);
  assert.deepEqual(saved.lines.map((line) => line.accountId), [12, 12]);
  await assert.rejects(invoices.saveDraft(7, { ...input, currency: "EUR" }, { id, revision: saved.revision }),
    { code: "INVOICE_CURRENCY_LOCKED" });
  row.send_review_required = 1;
  await assert.rejects(invoices.prepareSend(7, id), { code: "INVOICE_SEND_REVIEW_REQUIRED" });
  await assert.rejects(invoices.saveDraft(7, input, { id, revision: saved.revision }), { code: "INVOICE_REVISION_CONFLICT" });
  row.send_review_required = 0;
  row.invoice_status = "paid";
  row.amount_paid_minor = 3000;
  row.amount_remaining_minor = 0;
  await assert.rejects(invoices.saveDraft(7, input, { id, revision: saved.revision }), { code: "INVOICE_REVISION_CONFLICT" });
  await assert.rejects(invoices.correctPaidPayer(7, id, revision,
    { payer_name: "Corrected", payer_email: null }), { code: "INVOICE_REVISION_CONFLICT" });
  const corrected = await invoices.correctPaidPayer(7, id, saved.revision,
    { payer_name: "Corrected", payer_email: null, due_on: "2026-12-10" });
  assert.equal(corrected.payerName, "Corrected");
  assert.equal(corrected.dueOn, "2026-12-10");
  assert.equal(corrected.status, "paid");
  assert.equal(corrected.amountPaidMinor, 3000);
  assert.deepEqual(corrected.lines, saved.lines);
  await assert.rejects(invoices.assignAccounts(7, id, { revision: corrected.revision,
    lines: [{ invoice_line_id: id, account_id: 999 }] }), { code: "INVOICE_LINE_ACCOUNT_REQUIRED" });
  const reassigned = await invoices.assignAccounts(7, id, { revision: corrected.revision,
    lines: [{ invoice_line_id: id, account_id: 13 }] });
  assert.equal(reassigned.status, "paid");
  assert.equal(reassigned.amountMinor, 3000);
  assert.deepEqual(reassigned.lines.map((line) => line.accountId), [13, 12]);
  row.stripe_invoice_id = "in_existing";
  await assert.rejects(invoices.correctPaidPayer(7, id, reassigned.revision,
    { payer_name: "Another name", payer_email: null }), { code: "INVOICE_PAYER_LOCKED" });
});

test("issuing a draft posts its assigned accounts once and rolls back a failed ledger write", async () => {
  const row = {
    invoice_id: id, owner_person_id: 7, revision, payer_name: "Alice", payer_email: null,
    currency: "USD", amount_minor: "2500", amount_paid_minor: "0", payment_methods: "ach_only",
    invoice_number: 16, invoice_status: "draft", receivable_account_id: 11, ledger_transaction_id: 42,
  };
  let posting = { transaction_id: 42, TransactionState: "draft" };
  let ledgerLines = [[11, "25000"], [13, "-21000"], [12, "-4000"]].map(([account_id, amount_units], index) => ({
    line_item_id: index + 1, account_id, amount_units, value_units: amount_units, account_owner_person_id: 7,
    account_currency_id: 1, is_placeholder: 0, source_id: [null, revision, id][index],
    memo: [null, "Labor", "Parts"][index], reconciliation_state: index === 2 ? "reconciled" : "unreconciled",
  }));
  const payment = { line_item_id: 9, transaction_id: 43, account_id: 11, amount_units: "-10000",
    reconciliation_state: "unreconciled", TransactionState: "posted" };
  const paymentLines = [{ ...payment, value_units: "-10000", account_owner_person_id: 7, account_currency_id: 1 },
    { line_item_id: 10, account_id: 15, amount_units: "10000", value_units: "10000", account_owner_person_id: 7, account_currency_id: 1 }];
  const shared = { invoice_id: id, amount_minor: 1000 };
  let before;
  let failPosting = true;
  let linkedPayment = false;
  let transactionOpen = false;
  let writes = 0;
  const db = {
    getConnection: async () => db,
    async beginTransaction() {
      assert.equal(transactionOpen, false);
      transactionOpen = true;
      before = structuredClone({ posting, ledgerLines });
    },
    async commit() { transactionOpen = false; },
    async rollback() { ({ posting, ledgerLines } = before); transactionOpen = false; },
    release() {},
    async execute(sql, args) {
      if (sql.includes("GET_LOCK")) return [[{ acquired: 1 }]];
      if (sql.includes("RELEASE_LOCK")) return [[]];
      if (sql.startsWith("SELECT * FROM accounting_invoices")) {
        assert.deepEqual(args, [7, id]);
        return [[{ ...row }]];
      }
      if (sql.startsWith("SELECT p.payment_id, p.amount_minor")) return [[{
        payment_id: id, amount_minor: 1000, transaction_id: 43, TransactionDate: "2026-11-23",
      }]];
      if (sql.startsWith("SELECT payment_id FROM accounting_invoice_payments")) {
        assert.deepEqual(args, [id]);
        return [linkedPayment ? [{ payment_id: id }] : []];
      }
      if (sql.includes("FROM transactions")) {
        assert.deepEqual(args, [7, 42]);
        return [[{ ...posting, has_reconciled_lines: ledgerLines.some((line) => line.reconciliation_state === "reconciled") }]];
      }
      if (sql.includes("FROM accounts a JOIN currencies")) return [[
        ...accounts.map((account) => ({ ...account, scale: 3 })),
        { account_id: 14, type: "asset", name: "Other receivables", is_suspense: 0, account_currency_id: 1, scale: 3 },
      ]];
      if (sql.startsWith("SELECT line_item_id, amount_units")) {
        assert.deepEqual(args, [42, 11]);
        return [[ledgerLines[0]]];
      }
      if (sql.startsWith("SELECT li.line_item_id, li.reconciliation_state")) {
        assert.equal(transactionOpen, true);
        assert.deepEqual(args, [42]);
        return [ledgerLines];
      }
      if (sql.includes("AS target_is_receiving_account")) {
        assert.deepEqual(args, [14, 7, id]);
        return [[payment]];
      }
      if (sql.startsWith("SELECT invoice_id, amount_minor")) return [[shared]];
      if (sql.includes("FROM line_items li")) {
        assert.deepEqual(args, [42, row.receivable_account_id]);
        return [ledgerLines.filter((line) => line.account_id !== args[1]).map((line) => ({
          ...line, description: line.memo, scale: 3, receipt_ref: line.receipt_ref ?? null,
        }))];
      }
      if (sql.startsWith("UPDATE line_items")) {
        assert.equal(transactionOpen, true);
        if (sql.includes("amount_units = ?")) {
          const line = sql.includes("AND account_id = ?")
            ? ledgerLines.find((item) => item.account_id === args[5])
            : ledgerLines.find((item) => item.line_item_id === args[6]);
          [line.account_id, line.amount_units, line.value_units, line.memo] = args;
          if (args.length === 7) line.receipt_ref = args[4];
          return [{ affectedRows: 1 }];
        }
        const line = (args[2] === 42 ? ledgerLines : paymentLines).find((line) => line.line_item_id === args[1]);
        if (sql.includes("SET memo = ?")) line.memo = args[0];
        else line.account_id = args[0];
        return [[]];
      }
      if (sql.startsWith("DELETE FROM line_items")) {
        assert.equal(transactionOpen, true);
        assert.equal(args[1], 42);
        ledgerLines = ledgerLines.filter((line) => line.line_item_id !== args[0]);
        return [[]];
      }
      if (sql.startsWith("INSERT INTO line_items")) {
        const [transactionId, account_id, amount_units, value_units, memo, source_id, receipt_ref] = args;
        assert.equal(transactionId, 42);
        ledgerLines.push({ line_item_id: 4, account_id, amount_units, value_units, memo, source_id, receipt_ref,
          account_owner_person_id: 7, account_currency_id: 1 });
        return [[]];
      }
      if (sql.startsWith("UPDATE transactions")) {
        if (sql.includes("TransactionState = 'draft'")) {
          assert.equal(transactionOpen, true);
          assert.deepEqual(args, [42, 7]);
          posting.TransactionState = "draft";
          return [[]];
        }
        if (sql.includes("TransactionState = 'posted'")) {
          assert.deepEqual(args, ["2026-11-26", 42, 7]);
          writes++;
          posting = { ...posting, TransactionState: "posted", TransactionDate: args[0] };
          if (failPosting) throw new Error("Ledger write failed");
          return [[]];
        }
        if (sql.includes("SET TransactionDate = ?")) {
          assert.equal(transactionOpen, true);
          assert.deepEqual(args.slice(1), [42, 7]);
          posting = { ...posting, TransactionDate: args[0] };
          return [[]];
        }
        if (sql.includes("valuation_currency_id = ?")) {
          assert.equal(args.at(-2), 42);
          assert.equal(args.at(-1), 7);
          posting.valuation_currency_id = args[1];
          if (sql.includes("TransactionDate = ?")) posting.TransactionDate = args[2];
          return [[]];
        }
        assert.ok([42, 43].includes(args[0]));
        assert.equal(args[1], 7);
        return [[]];
      }
      if (sql.includes("SET receivable_account_id")) {
        [row.receivable_account_id, row.revision, row.due_on] = args;
        return [[]];
      }
      if (sql.includes("SET revision = ?")) {
        [row.revision, row.due_on] = args;
        return [[]];
      }
      if (sql.includes("SET payer_name = ?")) {
        assert.deepEqual(args.slice(-2), [7, id]);
        [row.payer_name, row.payer_email, row.description, row.currency, row.due_on, row.payment_methods,
          row.amount_minor, row.revision, row.amount_remaining_minor, row.receivable_account_id, row.invoice_status] = args;
        return [[]];
      }
      if (sql.includes("SET invoice_status = 'draft'")) {
        assert.equal(transactionOpen, true);
        row.invoice_status = "draft";
        row.amount_remaining_minor = null;
        row.revision = args[0];
        return [[]];
      }
      assert.match(sql, /SET invoice_status = 'open'/);
      assert.equal(transactionOpen, true);
      row.invoice_status = "open";
      row.amount_remaining_minor = row.amount_minor;
      row.revision = args[0];
      return [[]];
    },
    async query(sql, args) {
      assert.equal(transactionOpen, true);
      assert.match(sql, /FOR UPDATE/);
      if (sql.includes("FROM transactions")) {
        assert.ok([42, 43].includes(args[0]));
        assert.equal(args[1], 7);
        return [[{ ...posting, transaction_id: args[0], valuation_currency_id: posting.valuation_currency_id ?? 1 }]];
      }
      if (sql.includes("FROM line_items")) return [args[0] === 42 ? ledgerLines : paymentLines];
      assert.match(sql, /FROM xrates/);
      return [[]];
    },
  };
  const invoices = createInvoiceService(db, { env });
  const input = { revision, issue_date: "2026-11-26" };
  await assert.rejects(invoices.issue(7, id, input), /Ledger write failed/);
  assert.equal(row.invoice_status, "draft");
  assert.equal(posting.TransactionState, "draft");
  failPosting = false;
  let issued = await invoices.issue(7, id, input);
  assert.equal(issued.status, "open");
  assert.equal(issued.amountRemainingMinor, 2500);
  assert.equal(issued.postingTransactionId, 42);
  assert.equal(issued.postingDate, "2026-11-26");
  assert.equal((await invoices.issue(7, id, input)).postingTransactionId, 42);
  assert.equal(writes, 2);
  await assert.rejects(invoices.returnToDraft(7, id, { revision }), { code: "INVOICE_REVISION_CONFLICT" });
  await assert.rejects(invoices.returnToDraft(7, id, { revision: issued.revision }), { code: "RECONCILED_LINE_IMMUTABLE" });
  ledgerLines[2].reconciliation_state = "unreconciled";
  linkedPayment = true;
  await assert.rejects(invoices.returnToDraft(7, id, { revision: issued.revision }), { code: "INVOICE_RETURN_TO_DRAFT_PAID" });
  linkedPayment = false;
  const returned = await invoices.returnToDraft(7, id, { revision: issued.revision });
  assert.equal(returned.status, "draft");
  assert.equal(returned.invoiceNumber, issued.invoiceNumber);
  assert.equal(returned.postingTransactionId, null);
  assert.equal(returned.postingDate, issued.postingDate);
  assert.deepEqual(returned.lines, issued.lines);
  assert.equal(posting.TransactionState, "draft");
  assert.equal(posting.transaction_id, 42);
  issued = await invoices.issue(7, id, { ...input, revision: returned.revision });
  assert.equal(issued.postingTransactionId, 42);
  ledgerLines[2].reconciliation_state = "reconciled";
  await assert.rejects(invoices.assignAccounts(7, id, { revision: issued.revision, receivable_account_id: 13 }),
    { code: "INVOICE_LINE_ACCOUNT_REQUIRED" });
  const labor = { invoice_line_id: revision, account_id: 12, description: "  Installation labor  " };
  const parts = { invoice_line_id: id, account_id: 13 };
  await assert.rejects(invoices.assignAccounts(7, id, { revision: issued.revision, lines: [labor, parts] }),
    { code: "RECONCILED_LINE_IMMUTABLE" });
  assert.deepEqual(ledgerLines.map((line) => line.account_id), [11, 13, 12]);
  const reassigned = await invoices.assignAccounts(7, id, { revision: issued.revision, lines: [labor] });
  assert.deepEqual(reassigned.lines.map((line) => line.accountId), [12, 12]);
  assert.equal(reassigned.postingTransactionId, 42);
  assert.equal(reassigned.amountRemainingMinor, 2500);
  assert.deepEqual(ledgerLines.map((line) => [line.line_item_id, line.account_id, line.amount_units]),
    [[1, 11, "25000"], [2, 12, "-21000"], [3, 12, "-4000"]]);
  const descriptionEdit = { lines: [{ invoice_line_id: id, description: "Replacement parts" }] };
  await assert.rejects(invoices.assignAccounts(7, id, { ...descriptionEdit, revision: issued.revision }),
    { code: "INVOICE_REVISION_CONFLICT" });
  const described = await invoices.assignAccounts(7, id, { ...descriptionEdit, revision: reassigned.revision });
  assert.equal(described.lines[1].description, "Replacement parts");
  assert.equal(ledgerLines[2].reconciliation_state, "reconciled");
  ledgerLines[1].receipt_ref = "agent-slayer://files/8";
  const { objects: [reread] } = await invoices.list(7, { invoice_id: id });
  assert.deepEqual(reread.lines.map(({ description, amountMinor, accountId, receiptRef }) =>
    [description, amountMinor, accountId, receiptRef]),
  [["Installation labor", 2100, 12, "agent-slayer://files/8"], ["Replacement parts", 400, 12, null]]);
  const move = { revision: described.revision, receivable_account_id: 14 };
  shared.invoice_id = revision;
  await assert.rejects(invoices.assignAccounts(7, id, move), { code: "INVOICE_RECEIVABLE_PAYMENT_CONFLICT" });
  shared.invoice_id = id;
  payment.reconciliation_state = "reconciled";
  await assert.rejects(invoices.assignAccounts(7, id, move), { code: "RECONCILED_LINE_IMMUTABLE" });
  assert.equal(ledgerLines[0].account_id, 11);
  payment.reconciliation_state = "unreconciled";
  const moved = await invoices.assignAccounts(7, id, move);
  assert.equal(moved.receivableAccountId, 14);
  assert.equal(moved.postingTransactionId, 42);
  assert.deepEqual(ledgerLines.map((line) => line.account_id), [14, 12, 12]);
  assert.deepEqual(paymentLines.map((line) => line.account_id), [14, 15]);
  const dueEdited = await invoices.changeDates(7, id, { revision: moved.revision, due_on: "2026-12-15" });
  assert.equal(dueEdited.dueOn, "2026-12-15");
  assert.equal(dueEdited.postingDate, "2026-11-26");
  const dateEdit = { revision: dueEdited.revision, posting_date: "2026-11-20" };
  await assert.rejects(invoices.changeDates(7, id, dateEdit), { code: "RECONCILED_LINE_IMMUTABLE" });
  assert.equal(posting.TransactionDate, "2026-11-26");
  ledgerLines[2].reconciliation_state = "unreconciled";
  const redated = await invoices.changeDates(7, id, dateEdit);
  assert.equal(redated.postingDate, "2026-11-20");
  assert.equal(redated.postingTransactionId, 42);
  assert.equal(redated.amountRemainingMinor, 2500);
  assert.equal(redated.dueOn, "2026-12-15");
  await assert.rejects(invoices.changeDates(7, id, dateEdit), { code: "INVOICE_REVISION_CONFLICT" });
  const combined = await invoices.assignAccounts(7, id, { revision: redated.revision,
    posting_date: "2026-11-21", due_on: null, lines: [{ invoice_line_id: id, description: "Replacement parts and supplies" }] });
  assert.equal(combined.postingDate, "2026-11-21");
  assert.equal(combined.dueOn, null);
  assert.equal(combined.lines[1].description, "Replacement parts and supplies");
  assert.equal(issued.hasReconciledLines, false);
  const fullEdit = { revision: combined.revision, payer_name: "Updated payer", payer_email: "updated@example.com",
    description: "Updated invoice", currency: "USD", due_on: "2026-12-01", payment_methods: "card_only",
    posting_date: "2026-11-22", lines: [{ id: revision, description: "Labor revised", amount_minor: 3400, account_id: 13 },
      { description: "Credit", amount_minor: -400, account_id: 12 }] };
  ledgerLines[0].reconciliation_state = "reconciled";
  await assert.rejects(invoices.saveEdits(7, id, fullEdit), { code: "RECONCILED_LINE_IMMUTABLE" });
  assert.equal(row.amount_minor, "2500");
  ledgerLines[0].reconciliation_state = "unreconciled";
  const edited = await invoices.saveEdits(7, id, fullEdit);
  assert.equal(edited.postingTransactionId, 42);
  assert.equal(edited.status, "open");
  assert.equal(edited.amountMinor, 3000);
  assert.equal(edited.amountRemainingMinor, 3000);
  assert.equal(edited.postingDate, "2026-11-22");
  assert.equal(edited.dueOn, "2026-12-01");
  assert.equal(edited.payerName, "Updated payer");
  assert.equal(edited.paymentMethods, "card_only");
  assert.deepEqual(ledgerLines.map((line) => [line.line_item_id, line.amount_units]),
    [[1, "30000"], [2, "-34000"], [4, "4000"]]);
  assert.deepEqual(edited.lines.map((line) => [line.description, line.amountMinor]),
    [["Labor revised", 3400], ["Credit", -400]]);
  await assert.rejects(invoices.saveEdits(7, id, fullEdit), { code: "INVOICE_REVISION_CONFLICT" });
  row.amount_paid_minor = 1000;
  row.amount_remaining_minor = 2000;
  const paidEdit = { ...fullEdit, revision: edited.revision, lines: [{
    id: revision, description: "Paid and revised", amount_minor: 800, account_id: 13,
  }] };
  const overpaid = await invoices.saveEdits(7, id, paidEdit);
  assert.equal(overpaid.status, "paid");
  assert.equal(overpaid.amountRemainingMinor, 0);
  assert.equal(overpaid.payments[0].amountMinor, 1000);
  assert.equal(paymentLines[0].amount_units, "-10000");
  const reopened = await invoices.saveEdits(7, id, { ...paidEdit, revision: overpaid.revision,
    lines: [{ ...paidEdit.lines[0], amount_minor: 1200 }] });
  assert.equal(reopened.status, "open");
  assert.equal(reopened.amountRemainingMinor, 200);
  assert.equal(reopened.payments[0].transactionId, 43);
  await assert.rejects(invoices.saveEdits(7, id, { ...paidEdit, revision: reopened.revision, currency: "EUR" }),
    { code: "INVOICE_CURRENCY_LOCKED" });
  Object.assign(row, { stripe_invoice_id: "in_external", stripe_status: "open",
    amount_paid_minor: 1000, amount_remaining_minor: 1500, stripe_pdf_url: "https://example.test/original.pdf" });
  await assert.rejects(invoices.saveEdits(7, id, { ...paidEdit, revision: reopened.revision, currency: "EUR" }),
    { code: "INVOICE_CURRENCY_LOCKED" });
  const localEdit = await invoices.saveEdits(7, id, { ...paidEdit, revision: reopened.revision });
  assert.equal(localEdit.currency, "USD");
  assert.equal(localEdit.amountMinor, 800);
  assert.equal(localEdit.amountRemainingMinor, 1500);
  assert.equal(localEdit.stripePdfUrl, "https://example.test/original.pdf");
  assert.equal(posting.valuation_currency_id, 1);
});

test("Stripe setup returns to the initiating Accounting owner and browser", async () => {
  const browserKey = "9a029d16-737b-451c-8707-53d161b0d38f";
  const accounts = new Map();
  const db = {
    getConnection: async () => db,
    beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {},
    async execute(sql, [owner, account]) {
      if (sql.includes("FROM people2_people")) return [[{ person_id: owner }]];
      if (sql.includes("FROM accounting_stripe_accounts")) {
        return [accounts.has(owner) ? [{ stripe_account_id: accounts.get(owner) }] : []];
      }
      assert.match(sql, /INSERT INTO accounting_stripe_accounts/);
      accounts.set(owner, account);
      return [[]];
    },
  };
  const invoices = createInvoiceService(db, {
    env: { ...env, STRIPE_CONNECT_CLIENT_ID: "ca_fixture",
      ACCOUNTING_STRIPE_CALLBACK_URL: "https://accounting.example.test/api/payments/stripe/oauth/callback" },
    stripeFactory: () => ({ oauth: { token: async ({ code }) => {
      assert.equal(code, "provider-code");
      return { stripe_user_id: accountId };
    } } }),
  });
  const { url } = await invoices.beginConnect(7, browserKey);
  const state = new URL(url).searchParams.get("state");
  const completion = await invoices.finishConnect({ state, code: "provider-code" });
  assert.equal((await invoices.connectionStatus(7)).stripeAccountId, null);
  await assert.rejects(invoices.completeConnect(8, completion, browserKey), { code: "STRIPE_OWNER_MISMATCH" });
  await assert.rejects(invoices.completeConnect(7, completion, id), { code: "STRIPE_BROWSER_MISMATCH" });
  await invoices.completeConnect(7, completion, browserKey);
  assert.equal((await invoices.connectionStatus(7)).stripeAccountId, accountId);
});

test("a confirmed invoice sends once, with an owner- and revision-bound handoff", async () => {
  const row = {
    invoice_id: id, owner_person_id: 7, revision, payer_name: "Alice", payer_email: "alice@example.com",
    currency: "USD", amount_minor: "2500", amount_paid_minor: "0", due_on: "2099-01-15",
    payment_methods: "card_only", description: null, stripe_invoice_id: null, stripe_status: null,
    invoice_number: 16, invoice_status: "draft", receivable_account_id: 11, ledger_transaction_id: 42,
    stripe_hosted_url: null, stripe_pdf_url: null, sent_at: null, adopted_at: null, send_started_at: null,
  };
  const calls = [];
  const posting = { transaction_id: 42, TransactionState: "draft", TransactionDate: "2026-11-24" };
  let finalized = false;
  let failSend = true;
  const db = {
    getConnection: async () => db,
    beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {},
    async query(sql) {
      if (sql.includes("FROM transactions")) return [[{ ...posting, valuation_currency_id: 1 }]];
      if (sql.includes("FROM line_items")) return [[
        { amount_units: "2500", account_owner_person_id: 7, account_currency_id: 1 },
        { amount_units: "-2500", account_owner_person_id: 7, account_currency_id: 1 },
      ]];
      assert.match(sql, /FROM xrates/);
      return [[]];
    },
    async execute(sql, args) {
      if (sql.includes("GET_LOCK")) return [[{ acquired: 1 }]];
      if (sql.includes("RELEASE_LOCK")) return [[]];
      if (sql.startsWith("SELECT * FROM accounting_invoices")) return [[{ ...row }]];
      if (sql.includes("FROM accounting_stripe_accounts")) return [[{ stripe_account_id: accountId }]];
      if (sql.includes("FROM accounts a JOIN currencies")) return [accounts];
      if (sql.includes("FROM transactions")) return [[posting].filter(Boolean)];
      if (sql.includes("FROM line_items li")) return [[{
        source_id: id, description: "Work", amount_units: "-2500", scale: 2, receipt_ref: null, account_id: 12,
      }]];
      if (sql.startsWith("UPDATE transactions")) {
        assert.deepEqual(args, ["2026-11-24", 42, 7]);
        assert.equal(posting.TransactionState, "draft");
        posting.TransactionDate = args[0];
        posting.TransactionState = "posted";
        calls.push("post");
      } else if (sql.includes("SET stripe_account_id")) {
        row.send_started_at ??= "2099-01-01 00:00:00";
      }
      else if (sql.includes("SET stripe_invoice_id")) row.stripe_invoice_id = args[0];
      else if (sql.includes("SET stripe_status")) {
        [row.stripe_status, row.amount_paid_minor, row.amount_remaining_minor, row.stripe_hosted_url, row.stripe_pdf_url] = args;
        if (args[5]) row.sent_at = "2099-01-01 00:00:00";
        if (args[6]) row.invoice_status = args[6];
      } else assert.fail(sql);
      return [[]];
    },
  };
  const status = { id: "in_real", customer: "cus_real", status: "open", amount_paid: 0, amount_remaining: 2500,
    currency: "usd", total: 2500, status_transitions: { finalized_at: Date.UTC(2026, 10, 26) / 1000 },
    metadata: {},
    hosted_invoice_url: "https://invoice.stripe.com/i/existing" };
  const step = (name, value) => async (...args) => {
    assert.equal(args.at(-1).stripeAccount, accountId);
    assert.ok(args.at(-1).idempotencyKey.includes(id));
    calls.push(name);
    return value;
  };
  const stripe = {
    accounts: { retrieve: async () => ({ charges_enabled: true }) },
    customers: { create: step("customer", { id: "cus_real" }) },
    invoiceItems: { create: step("line", {}) },
    invoices: {
      create: step("create", { id: "in_real" }),
      retrieve: async () => finalized ? status : { ...status, status: "draft", status_transitions: {} },
      update: async (remoteId, { metadata }, options) => {
        assert.equal(remoteId, status.id);
        await step("mark", null)(options);
        status.metadata = metadata;
      },
      finalizeInvoice: async (...args) => {
        finalized = true;
        return step("finalize", status)(...args);
      },
      sendInvoice: async (...args) => {
        assert.equal(posting.TransactionState, "posted");
        await step("send", status)(...args);
        if (failSend) throw new Error("Delivery was interrupted");
        return status;
      },
    },
  };
  const invoices = createInvoiceService(db, { env, stripeFactory: () => stripe });
  const server = createAccountingMcpServer({ personId: 7, pool: db, services: { invoices } });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const { structuredContent: prepared } = await client.callTool({
      name: "prepare_invoice_send", arguments: { invoice_id: id },
    });
    assert.equal(prepared.status, "ready");
    assert.match(prepared.nextAction.instruction, /invoice #16/);
    assert.deepEqual(calls, []);
    const handoff = prepared.nextAction.onApproval;
    assert.equal(handoff.tool, "send_invoice");
    const { tools } = await client.listTools();
    const definition = (name) => ({
      name: `remote_accounting_${name}`, source: "mcp:accounting",
      upstreamName: name, parameters: tools.find((tool) => tool.name === name).inputSchema,
    });
    const deferred = extractDeferredActionReference({
      tool: "remote_accounting_prepare_invoice_send", toolDefinition: definition("prepare_invoice_send"),
      result: prepared, requestId: "invoice-test", resolveProviderTool: definition,
    });
    assert.deepEqual(deferred.arguments, handoff.arguments);
    await assert.rejects(invoices.send(8, handoff.arguments.send_token), { code: "INVOICE_OWNER_MISMATCH" });
    row.revision = id;
    await assert.rejects(invoices.send(7, handoff.arguments.send_token), { code: "INVOICE_REVISION_CONFLICT" });
    row.revision = revision;
    await assert.rejects(invoices.send(7, handoff.arguments.send_token), { code: "STRIPE_SEND_UNCONFIRMED" });
    assert.equal(row.invoice_status, "open");
    assert.equal(row.sent_at, null);
    failSend = false;
    const result = await client.callTool({ name: handoff.tool, arguments: handoff.arguments });
    assert.equal(Boolean(result.isError), false, JSON.stringify(result.structuredContent ?? result.content));
    assert.equal(result.structuredContent.invoice.hostedInvoiceUrl, status.hosted_invoice_url);
    assert.equal(result.structuredContent.invoice.postingTransactionId, 42);
    assert.equal(result.structuredContent.invoice.postingDate, "2026-11-24");
    assert.deepEqual(calls, ["customer", "create", "mark", "line", "finalize", "post", "send", "send"]);
    assert.equal((await invoices.send(7, handoff.arguments.send_token)).idempotentReplay, true);
    assert.equal(calls.length, 8);
  } finally {
    await client.close();
    await server.close();
  }
});

test("adoption retains the original Stripe invoice and only reads Stripe", async () => {
  let row;
  const lines = [];
  const transaction = { transaction_id: 42, TransactionState: "draft", valuation_currency_id: 1 };
  const db = {
    getConnection: async () => db,
    beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {},
    async query(sql, args) {
      if (sql.includes("FROM currencies")) return [[{ currency_id: 1, CurrencyAbbreviation: "USD", scale: 2 }]];
      if (sql.startsWith("INSERT INTO transactions")) return [{ insertId: 42 }];
      if (sql.includes("FROM accounts")) return [[{ account_id: args[0], account_currency_id: 1, is_placeholder: 0 }]];
      if (sql.startsWith("INSERT INTO line_items")) {
        const [, amount_units, value_units, description, account_id, source_id] = args;
        lines.push({ line_item_id: lines.length + 1, amount_units, value_units, description, account_id, source_id,
          account_owner_person_id: 7, account_currency_id: 1, is_placeholder: 0, scale: 2, receipt_ref: null });
        return [{ insertId: lines.length }];
      }
      if (sql.includes("FROM transactions")) return [[transaction]];
      if (sql.includes("FROM line_items")) return [lines];
      assert.match(sql, /FROM xrates/);
      return [[]];
    },
    async execute(sql, args) {
      if (sql.includes("GET_LOCK")) return [[{ acquired: 1 }]];
      if (sql.includes("RELEASE_LOCK")) return [[]];
      if (sql.includes("FROM people2_people")) {
        assert.match(sql, /FOR UPDATE/);
        return [[{ person_id: 7 }]];
      }
      if (sql.startsWith("SELECT invoice_number")) return [[{ invoice_number: 16 }]];
      if (sql.includes("FROM accounts a JOIN currencies")) return [accounts];
      if (sql.includes("FROM accounting_stripe_accounts")) return [[{ stripe_account_id: accountId }]];
      if (sql.includes("FROM transactions")) return [[transaction]];
      if (sql.startsWith("SELECT * FROM accounting_invoices")) return [[row]];
      if (sql.includes("FROM line_items")) return [lines.filter((line) => line.account_id !== args[1])];
      if (sql.startsWith("SELECT invoice_id")) return [row ? [row] : []];
      if (sql.startsWith("INSERT INTO accounting_invoices")) {
        if (row) throw Object.assign(new Error("duplicate"), { code: "ER_DUP_ENTRY" });
        const fields = ["invoice_id", "owner_person_id", "payer_name", "payer_email", "description", "currency",
          "due_on", "payment_methods", "amount_minor", "revision", "stripe_account_id", "stripe_customer_id",
          "stripe_invoice_id", "invoice_number", "invoice_status", "receivable_account_id"];
        row = { ...Object.fromEntries(fields.map((field, index) => [field, args[index]])),
          adopted_at: "2099-01-01 00:00:00", created_at: "2099-01-01 00:00:00", sent_at: null };
      } else if (sql.includes("SET ledger_transaction_id")) {
        row.ledger_transaction_id = args[0];
      } else if (sql.includes("SET stripe_status")) {
        [row.stripe_status, row.amount_paid_minor, row.amount_remaining_minor, row.stripe_hosted_url, row.stripe_pdf_url] = args;
        if (args[6]) row.invoice_status = args[6];
      } else assert.fail(sql);
      return [[]];
    },
  };
  const remote = { status: "open", total: 2500, amount_paid: 500, amount_remaining: 2000, currency: "usd",
    customer: "cus_existing", customer_name: "Alice", customer_email: "alice@example.com",
    hosted_invoice_url: "https://invoice.stripe.com/i/existing" };
  const provider = { invoices: {
    retrieve: async (remoteId, _, options) => {
      assert.equal(remoteId, "in_existing");
      assert.equal(options.stripeAccount, accountId);
      return remote;
    },
    async *listLineItems(remoteId, _, options) {
      assert.equal(remoteId, "in_existing");
      assert.equal(options.stripeAccount, accountId);
      yield { description: "Work", amount: 2500 };
    },
  } };
  const invoices = createInvoiceService(db, { env, stripeFactory: () => provider });
  const adopted = await invoices.adopt(7, "in_existing");
  assert.equal(adopted.invoice.invoiceNumber, 17);
  assert.equal(adopted.invoice.invoiceStatus, "open");
  assert.equal(adopted.invoice.stripeStatus, "open");
  assert.equal(adopted.invoice.stripeInvoiceId, "in_existing");
  assert.equal(adopted.invoice.hostedInvoiceUrl, remote.hosted_invoice_url);
  assert.equal(adopted.invoice.amountRemainingMinor, 2000);
  assert.equal(adopted.invoice.postingTransactionId, null);
  assert.equal(adopted.invoice.lines[0].description, "Work");
  assert.equal((await invoices.adopt(7, "in_existing")).idempotentReplay, true);
  await assert.rejects(invoices.prepareSend(7, adopted.invoice.id), { code: "INVOICE_ALREADY_ISSUED" });
  Object.assign(remote, { status: "paid", amount_paid: 2500, amount_remaining: 0 });
  const { objects: [paid] } = await invoices.list(7, { invoice_id: adopted.invoice.id });
  assert.equal(paid.invoiceStatus, "paid");
  assert.equal(paid.stripeStatus, "paid");
});
