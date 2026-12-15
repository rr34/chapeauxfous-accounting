import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { pricedInvoiceAmount } from "../../shared/invoice-pricing.mjs";
import { readProjectEstimateNotes, renderProjectEstimatePdf } from "../src/project-estimate-pdf.js";

process.env.MYSQL_HOST = "127.0.0.1";
process.env.MYSQL_USER = "test";
process.env.MYSQL_DATABASE = "accounting_test";
const { createInvoiceBillingService } = await import("../src/invoice-billing.js");
const { readInvoiceLines, postInvoiceLedger } = await import("../src/invoice-ledger.js");

const listId = randomUUID();
const billId = randomUUID();
const completed = randomUUID();
const planned = randomUUID();
const revision = randomUUID();
const date = "2026-12-14";
const anchor = { invoice_id: listId, owner_person_id: 7, receivable_account_id: 11, currency: "USD",
  ledger_transaction_id: 42, invoice_number: 21, invoice_status: "draft", description: "Workshop",
  payer_name: "Customer", payer_email: null, due_on: null, payment_methods: "ach_only", revision };
const records = [
  { line_item_id: 71, source_id: completed, description: "Labor", account_id: 13, scale: 2,
    amount_units: "-12500", work_status: "complete", invoice_quantity_millionths: "2500000", invoice_unit_price_minor: "5000" },
  { line_item_id: 72, source_id: planned, description: "Materials", account_id: 14, scale: 2, amount_units: "-2100", work_status: "planned" },
];

test("billing copies the selected work and links its original line without moving it", async () => {
  const events = [];
  const sourceLines = records.map((line) => ({ ...line }));
  const db = {
    async beginTransaction() { events.push("begin"); },
    async commit() { events.push("commit"); },
    async rollback() { events.push("rollback"); },
    release() {},
    async query(sql, params) {
      assert.match(sql, /INSERT INTO tags/);
      if (params[1] === "accounting.invoice.work_bill") assert.equal(params[2], billId);
      return [{ insertId: 111 }];
    },
    async execute(sql, params) {
      if (sql.includes("SELECT * FROM accounting_invoices")) return [[params[1] === listId ? anchor
        : { ...anchor, invoice_id: billId, ledger_transaction_id: 52 }]];
      if (sql.startsWith("SELECT transaction_id, TransactionDate")) {
        return [[{ transaction_id: 42, TransactionState: "draft", work_list_id: listId, work_role: "work" }]];
      }
      if (sql.startsWith("SELECT li.line_item_id, li.reconciliation_state")) return [[]];
      if (sql.startsWith("SELECT li.line_item_id, li.source_id")) return [sourceLines];
      assert.doesNotMatch(sql, /^(UPDATE|DELETE).*line_items /, "the original postings stay in the source invoice");
      if (sql.startsWith("INSERT INTO lineitems_tags_join")) {
        assert.deepEqual(params, [71, 111]);
        sourceLines[0].bill_id = billId;
        sourceLines[0].bill_status = "draft";
        events.push("link source line");
      }
      return [{ affectedRows: 1 }];
    },
  };
  const service = createInvoiceBillingService({ getConnection: async () => db }, {
    async saveDraftInTransaction(connection, owner, input) {
      assert.equal(connection, db);
      assert.equal(owner, 7);
      assert.equal(input.description, "Labor this month");
      assert.deepEqual(input.lines.map((line) => [line.id, line.amount_minor, line.pricing]), [
        [undefined, 12500, { quantity_millionths: 2500000, unit_price_minor: 5000 }],
      ]);
      events.push("create snapshot");
      return { id: billId };
    },
  });
  const request = { revision, posting_date: date, due_on: null, description: "Labor this month", line_ids: [completed] };
  assert.deepEqual(await service.bill(7, listId, request), { invoiceId: billId });
  assert.deepEqual(events, ["begin", "create snapshot", "link source line", "commit"]);
  assert.equal(sourceLines[1].bill_id, undefined);
  await assert.rejects(service.bill(7, listId, request), /available to bill/);
  await assert.rejects(service.bill(7, listId, { ...request, line_ids: [planned] }), /available to bill/);
  assert.deepEqual(events.slice(-4), ["begin", "rollback", "begin", "rollback"]);
});

test("the unbilled draft cannot be posted as a single invoice", async () => {
  const db = { async execute() {
    return [[{ transaction_id: 42, TransactionState: "draft", work_role: "work" }]];
  } };
  await assert.rejects(postInvoiceLedger(db, anchor, date), { code: "INVOICE_WORK_LIST_POSTING" });
});

test("the estimate download retains editable notes on original line identities", async () => {
  const original = await renderProjectEstimatePdf(listId, { project_name: "Workshop", currency: "USD" }, [
    { work_id: planned, work_description: "Materials", amount_minor: 2100 },
  ]);
  const response = await PDFDocument.load(original);
  response.getForm().getTextField(`notes_${planned}`).setText("Bring oak");
  assert.deepEqual(await readProjectEstimateNotes(original, await response.save()), [
    { workId: planned, label: "Materials", note: "Bring oak" },
  ]);
});

test("new invoice pricing preserves signed rounding and reads the historical migration schema", async () => {
  assert.equal(pricedInvoiceAmount(2500000, 101), 253n);
  assert.equal(pricedInvoiceAmount(2500000, -101), -253n);
  const db = { async execute(sql) {
    assert.doesNotMatch(sql, /invoice_(position|quantity_millionths|unit_price_minor)/);
    return [records];
  } };
  const [line] = await readInvoiceLines(db, anchor, { transaction_id: 42 }, false, { legacyOrder: true });
  assert.equal(line.position, 1);
  assert.equal(line.amount_minor, 12500);
});

test("recording an advance rolls back the charge if the receipt cannot be saved", async () => {
  const events = [];
  const advance = { ...anchor, invoice_id: billId, ledger_transaction_id: 52, amount_minor: "4000" };
  const db = {
    async beginTransaction() { events.push("begin"); },
    async commit() { events.push("commit"); },
    async rollback() { events.push("rollback"); },
    release() {},
    async execute(sql, params) {
      if (sql.includes("SELECT * FROM accounting_invoices")) return [[params[1] === listId ? anchor : advance]];
      if (sql.startsWith("SELECT transaction_id, TransactionDate")) return [[params[1] === 42
        ? { transaction_id: 42, TransactionState: "draft", work_list_id: listId, work_role: "work" }
        : { transaction_id: 52, TransactionState: "draft", work_list_id: listId, work_role: "advance" }]];
      if (sql.includes("JOIN accounting_invoices i")) return [[{ ...anchor, work_role: "work" }]];
      if (sql.startsWith("SELECT liability.account_id")) return [[{ account_id: 21 }]];
      if (sql.startsWith("SELECT li.line_item_id, li.source_id")) {
        return [[{ line_item_id: 77, account_id: 21, scale: 2, amount_units: "-4000" }]];
      }
      if (sql.startsWith("UPDATE transactions SET TransactionState")) events.push("post charge");
      return [{ affectedRows: 1 }];
    },
    async query(sql) {
      if (sql.includes("INSERT INTO tags")) return [{ insertId: 111 }];
      if (sql.includes("FROM transactions")) return [[{ valuation_currency_id: 1, TransactionState: "draft" }]];
      if (sql.includes("FROM xrates")) return [[]];
      assert.match(sql, /FROM line_items/);
      return [["4000", "-4000"].map((value) => ({ account_owner_person_id: 7, account_currency_id: 1,
        amount_units: value, value_units: value }))];
    },
  };
  const service = createInvoiceBillingService({ getConnection: async () => db }, {
    async saveDraftInTransaction(connection, owner, input) {
      assert.equal(connection, db);
      assert.equal(owner, 7);
      assert.equal(input.lines[0].account_id, 21);
      events.push("draft advance");
      return { id: billId };
    },
    async applyPaymentInTransaction(connection, owner, id, input) {
      assert.equal(connection, db);
      assert.equal(owner, 7);
      assert.equal(id, billId);
      assert.equal(input.amount_minor, 4000);
      assert.equal(input.receiving_account_id, 31);
      events.push("record payment");
      throw new Error("Receiving account is unavailable.");
    },
  });
  await assert.rejects(service.recordAdvance(7, listId, { revision, payment_date: date, amount_minor: 4000,
    account_id: 21, receiving_account_id: 31 }), /Receiving account is unavailable/);
  assert.deepEqual(events, ["begin", "draft advance", "post charge", "record payment", "rollback"]);
});
