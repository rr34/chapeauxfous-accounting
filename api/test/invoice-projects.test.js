import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { PDFDocument } from "pdf-lib";
import { pricedInvoiceAmount } from "../../shared/invoice-pricing.mjs";
import { readProjectEstimateNotes, renderProjectEstimatePdf } from "../src/project-estimate-pdf.js";

process.env.MYSQL_HOST = "127.0.0.1";
process.env.MYSQL_USER = "test";
process.env.MYSQL_DATABASE = "accounting_test";
const { createInvoiceProjectService } = await import("../src/invoice-projects.js");
const { readInvoiceLines } = await import("../src/invoice-ledger.js");
const projectId = randomUUID();
const invoiceId = randomUUID();
const workId = randomUUID();
const revision = randomUUID();
const date = "2026-12-14";
const project = {
  project_id: projectId, owner_person_id: 7, project_name: "Workshop", payer_name: "Customer",
  payer_email: null, receivable_account_id: 11, currency: "USD", revision, closed_at: null,
};

test("project billing atomically claims completed work and creates a priced invoice draft", async () => {
  const work = { work_id: workId, project_id: projectId, work_description: "Labor", amount_minor: "12500",
    account_id: 13, work_state: "complete", completed_on: date, billing_invoice_id: null,
    quantity_millionths: "2500000", unit_price_minor: "5000" };
  const operations = [];
  const db = {
    async beginTransaction() { operations.push("begin"); },
    async commit() { operations.push("commit"); },
    async rollback() { operations.push("rollback"); },
    release() { operations.push("release"); },
    async execute(sql, params) {
      if (sql.includes("SELECT * FROM accounting_invoice_projects")) {
        assert.deepEqual(params, [7, projectId]);
        assert.match(sql, /FOR UPDATE$/);
        return [[project]];
      }
      if (sql.includes("SELECT * FROM accounting_project_work")) return [[work]];
      if (sql.includes("SELECT a.account_id FROM accounts")) {
        assert.deepEqual(params, [7, 13, "income", "USD"]);
        return [[{ account_id: 13 }]];
      }
      if (sql.startsWith("UPDATE accounting_invoices SET project_id")) {
        assert.deepEqual(params, [projectId, "work", invoiceId]);
        operations.push("link invoice");
      } else if (sql.startsWith("UPDATE accounting_project_work SET billing_invoice_id")) {
        assert.deepEqual(params, [invoiceId, workId]);
        work.billing_invoice_id = invoiceId;
        operations.push("claim work");
      } else {
        assert.match(sql, /^UPDATE accounting_invoice_projects SET revision/);
      }
      return [{ affectedRows: 1 }];
    },
  };
  const service = createInvoiceProjectService({ getConnection: async () => db }, {
    async saveDraftInTransaction(connection, owner, input) {
      assert.equal(connection, db);
      assert.equal(owner, 7);
      assert.deepEqual(input.lines, [{ description: "Labor", amount_minor: 12500, account_id: 13,
        pricing: { quantity_millionths: 2500000, unit_price_minor: 5000 } }]);
      operations.push("save draft");
      return { id: invoiceId };
    },
  });
  const request = { revision, due_on: null, posting_date: date, work_ids: [workId] };
  assert.equal((await service.bill(7, projectId, request)).invoiceId, invoiceId);
  assert.deepEqual(operations, ["begin", "save draft", "link invoice", "claim work", "commit", "release"]);
  operations.length = 0;
  await assert.rejects(service.bill(7, projectId, request), /Select completed, unbilled work/);
  assert.deepEqual(operations, ["begin", "rollback", "release"]);
});

test("recipient notes retain the original estimate labels and revision identity", async () => {
  const firstId = randomUUID();
  const header = { project_name: "Workshop", currency: "USD", payer_name: "Customer" };
  const item = { work_id: workId, work_description: "Replace the original door", amount_minor: 15000 };
  const original = await renderProjectEstimatePdf(firstId, header, [item]);
  const response = await PDFDocument.load(original);
  response.getForm().getTextField(`notes_${workId}`).setText("Use the existing hardware");
  const returned = await response.save();
  assert.deepEqual(await readProjectEstimateNotes(original, returned), [
    { workId, label: "Replace the original door", note: "Use the existing hardware" },
  ]);
  const differentVersion = await renderProjectEstimatePdf(randomUUID(), header, [item]);
  await assert.rejects(readProjectEstimateNotes(differentVersion, returned), /different estimate/);
});

test("invoice pricing rounds signed half-minor-unit amounts and supports historical schema reads", async () => {
  assert.equal(pricedInvoiceAmount(2500000, 101), 253n);
  assert.equal(pricedInvoiceAmount(2500000, -101), -253n);
  const invoice = { currency: "USD", receivable_account_id: 11 };
  const posting = { transaction_id: 42 };
  const db = { async execute(sql) {
    assert.doesNotMatch(sql, /invoice_(position|quantity_millionths|unit_price_minor)/);
    return [[{ line_item_id: 55, account_id: 13, amount_units: "-253", scale: 2 }]];
  } };
  const [line] = await readInvoiceLines(db, invoice, posting, false, { legacyOrder: true });
  assert.equal(line.position, 1);
  assert.equal(line.amount_minor, 253);
});

test("a failed advance receipt rolls back its project draft and ledger posting together", async () => {
  const operations = [];
  const invoice = { invoice_id: invoiceId, ledger_transaction_id: 42, owner_person_id: 7,
    currency: "USD", receivable_account_id: 11, amount_minor: "15000", revision };
  const transaction = { transaction_id: 42, owner_person_id: 7, valuation_currency_id: 1, TransactionState: "draft" };
  const db = {
    async beginTransaction() { operations.push("begin"); },
    async commit() { operations.push("commit"); },
    async rollback() { operations.push("rollback"); },
    release() { operations.push("release"); },
    async execute(sql) {
      if (sql.includes("SELECT * FROM accounting_invoice_projects")) return [[project]];
      if (sql.includes("SELECT a.account_id FROM accounts")) return [[{ account_id: 21 }]];
      if (sql.includes("SELECT * FROM accounting_invoices")) return [[invoice]];
      if (sql.includes("SELECT transaction_id, TransactionDate, TransactionState")) return [[transaction]];
      if (sql.includes("FROM line_items li JOIN accounts")) {
        return [[{ line_item_id: 72, account_id: 21, amount_units: "-15000", scale: 2 }]];
      }
      if (sql.startsWith("UPDATE transactions SET TransactionState = 'posted'")) operations.push("post advance");
      else if (sql.startsWith("UPDATE accounting_invoices SET project_id")) operations.push("link invoice");
      else assert.match(sql, /^UPDATE accounting_invoices SET invoice_status = 'open'/);
      return [{ affectedRows: 1 }];
    },
    async query(sql) {
      if (sql.includes("FROM transactions")) return [[transaction]];
      if (sql.includes("FROM xrates")) return [[]];
      assert.match(sql, /FROM line_items/);
      return [[
        { line_item_id: 71, account_id: 11, account_currency_id: 1, account_owner_person_id: 7,
          amount_units: "15000", value_units: "15000", is_placeholder: 0 },
        { line_item_id: 72, account_id: 21, account_currency_id: 1, account_owner_person_id: 7,
          amount_units: "-15000", value_units: "-15000", is_placeholder: 0 },
      ]];
    },
  };
  const service = createInvoiceProjectService({ getConnection: async () => db }, {
    async saveDraftInTransaction(connection, owner, input) {
      assert.equal(connection, db);
      assert.equal(input.lines[0].account_id, 21);
      operations.push("save draft");
      return { id: invoiceId };
    },
    async applyPaymentInTransaction(connection, owner, id, input) {
      assert.equal(connection, db);
      assert.equal(owner, 7);
      assert.equal(id, invoiceId);
      assert.equal(input.amount_minor, 15000);
      assert.equal(input.receiving_account_id, 31);
      operations.push("record receipt");
      throw new Error("Receiving account is unavailable.");
    },
  });
  await assert.rejects(service.advance(7, projectId, { revision, posting_date: date, amount_minor: 15000,
    account_id: 21, payment: { receiving_account_id: 31 } }), /Receiving account is unavailable/);
  assert.deepEqual(operations, ["begin", "save draft", "link invoice", "post advance", "record receipt", "rollback", "release"]);
});
