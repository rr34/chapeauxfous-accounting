import { signedFixtureUnits, storedPosting } from "./posting-fixtures.js";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

process.env.MYSQL_HOST = "127.0.0.1";
process.env.MYSQL_USER = "test";
process.env.MYSQL_DATABASE = "accounting_test";
const { createInvoiceService } = await import("../src/invoices.js");
const { linkInvoiceDeposit, previewInvoiceDeposit } = await import("../src/invoice-payments.js");
const { invoicePdfHtml } = await import("../src/invoice-pdf.js");

test("a bank deposit can pay an invoice even if its available offset was booked as income", async () => {
  const invoice = { invoice_id: randomUUID(), invoice_number: 7, owner_person_id: 7, currency: "USD",
    amount_minor: 5000, amount_remaining_minor: 5000 };
  const ar = { account_id: 2, account_currency_id: 1, scale: 2 };
  const line = (line_item_id, account_id, amount_units, AccountName, AccountType) => ({
    line_item_id, account_id, amount_units, value_units: amount_units, AccountName, AccountType, transaction_id: 77,
    account_currency_id: 1, valuation_currency_id: 1, account_owner_person_id: 7, is_placeholder: 0, is_suspense: 0,
    reconciliation_state: line_item_id === 10 ? "reconciled" : "unreconciled",
    TransactionDate: "2026-11-20", description: "Customer deposit", memo: null,
  });
  const lines = [line(10, 1, "7500", "Checking", "asset"), line(11, 3, "-6500", "Sales", "income"),
    line(12, 2, "-1000", "Receivables", "asset")];
  const db = {
    async execute(sql, args) {
      if (sql.includes("FROM line_items deposit")) {
        assert.deepEqual(args, [10, 7]);
        return [lines];
      }
      if (sql.includes("FROM accounting_invoice_payments")) return [[{ line_item_id: 12, amount_minor: 1000 }]];
      if (sql.startsWith("UPDATE line_items")) {
        const [side, amount, value, lineId] = args;
        assert.equal(lineId, 11);
        [lines[1].amount_units, lines[1].value_units] = [signedFixtureUnits(side, amount), signedFixtureUnits(side, value)];
        return [[]];
      }
      if (sql.startsWith("INSERT INTO line_items")) {
        assert.deepEqual(args, [77, "credit", "5000", "5000", null, 2]);
        lines.push(line(13, 2, "-5000", "Receivables", "asset"));
        return [{ insertId: 13 }];
      }
      assert.match(sql, /^UPDATE transactions/);
      return [[]];
    },
    async query(sql) {
      if (sql.includes("FROM transactions")) return [[{ valuation_currency_id: 1, TransactionState: "posted" }]];
      if (sql.includes("FROM line_items")) return [lines.map(storedPosting)];
      assert.match(sql, /FROM xrates/);
      return [[]];
    },
  };
  const originalDeposit = { ...lines[0] };
  const available = await previewInvoiceDeposit(db, invoice, ar, 10);
  assert.deepEqual(available.map((option) => [option.depositLineItemId, option.lineItemId, option.accountName,
    option.offsetAccountName, option.availableMinor, option.moveOffset]), [[10, 11, "Checking", "Sales", 6500, true]]);
  const input = { line_item_id: 10, offset_line_item_id: 11, offset_account_id: 3, amount_minor: 5000 };
  await assert.rejects(linkInvoiceDeposit(db, invoice, ar, { ...input, amount_minor: 6501 }, 6501n),
    { code: "INVOICE_DEPOSIT_CHANGED" });
  assert.deepEqual(await linkInvoiceDeposit(db, invoice, ar, input, 5000n), { lineItemId: 13, transactionId: 77 });
  assert.deepEqual(lines[0], originalDeposit);
  assert.equal(lines[1].amount_units, "-1500");
  assert.deepEqual((await previewInvoiceDeposit(db, invoice, ar, 10)).map((option) => option.lineItemId), [13]);
  assert.deepEqual(await linkInvoiceDeposit(db, invoice, ar, {
    line_item_id: 10, offset_line_item_id: 13, offset_account_id: 2, amount_minor: 5000,
  }, 5000n), { lineItemId: 13, transactionId: 77 });
  assert.equal(lines.length, 4);
  lines[1].reconciliation_state = "reconciled";
  assert.deepEqual((await previewInvoiceDeposit(db, invoice, ar, 10)).map((option) => option.lineItemId), [13]);
});

test("historical invoices show ledger payment links without an app-issued posting", async () => {
  const id = randomUUID();
  const paymentId = randomUUID();
  const row = { invoice_id: id, invoice_number: 27, owner_person_id: 7, invoice_status: "paid",
    currency: "USD", ledger_transaction_id: 90, amount_minor: "49800", amount_paid_minor: "49800", amount_remaining_minor: "0",
    stripe_invoice_id: null };
  const invoices = createInvoiceService({
    async execute(sql, args) {
      if (sql.startsWith("SELECT * FROM accounting_invoices")) {
        assert.deepEqual(args, [7, id]);
        return [[row]];
      }
      if (sql.includes("FROM transactions")) return [[{ transaction_id: 90, TransactionState: "posted" }]];
      if (sql.includes("FROM line_items li") && sql.includes("invoice_receipt_ref")) return [[]];
      assert.match(sql, /FROM accounting_invoice_payments/);
      assert.match(sql, /COALESCE\(NULLIF\(TRIM\(li\.memo\)/);
      assert.match(sql, /deposit\.side = 'debit' AND deposit\.amount_magnitude_units > 0/);
      assert.deepEqual(args, [id]);
      const payment = { payment_id: paymentId, transaction_id: "16573", amount_minor: "49800",
        TransactionDate: "2025-09-09", description: "Payment memo" };
      return [[
        { ...payment, receiving_account_id: 12, receiving_account_name: "Checking" },
        { ...payment, receiving_account_id: 12, receiving_account_name: "Checking" },
        { ...payment, receiving_account_id: 13, receiving_account_name: "Savings" },
      ]];
    },
  });
  const { objects: [invoice] } = await invoices.list(7, { invoice_id: id });
  assert.equal(invoice.postingTransactionId, 90);
  assert.deepEqual(invoice.payments, [
    { id: paymentId, transactionId: 16573, amountMinor: 49800, date: "2025-09-09",
      description: "Payment memo", receivingAccountNames: ["Checking", "Savings"],
      receivingAccounts: [{ accountId: 12, accountName: "Checking" }, { accountId: 13, accountName: "Savings" }] },
  ]);
});

test("issuing a draft with an existing deposit is atomic and leaves only the balance due", async () => {
  const invoiceId = randomUUID();
  const requestId = randomUUID();
  const date = "2026-12-14";
  const owner = 7;
  const draft = { invoice_id: invoiceId, invoice_number: 21, owner_person_id: owner, ledger_transaction_id: 42,
    receivable_account_id: 2, currency: "USD", payer_name: "Customer", invoice_status: "draft",
    amount_minor: "10000", amount_paid_minor: "0", amount_remaining_minor: null, revision: randomUUID() };
  const line = (id, account, amount, type, name, transactionId) => ({
    line_item_id: id, account_id: account, amount_units: amount, value_units: amount, AccountType: type, AccountName: name,
    transaction_id: transactionId, account_currency_id: 1, account_owner_person_id: owner, scale: 2, is_placeholder: 0,
  });
  const workLines = [line(1, 2, "10000", "asset", "A/R", 42), line(2, 3, "-10000", "income", "Sales", 42)];
  const depositLines = [line(10, 1, "4000", "asset", "Checking", 77), line(11, 2, "-4000", "asset", "A/R", 77)];
  let state = { row: { ...draft }, status: "draft", payments: [] };
  let snapshot;
  const db = {
    async getConnection() { return db; },
    async beginTransaction() { snapshot = structuredClone(state); },
    async rollback() { state = snapshot; },
    async commit() {},
    release() {},
    async query(sql) {
      if (sql.includes("FROM transactions")) return [[{ valuation_currency_id: 1, TransactionState: state.status }]];
      if (sql.includes("FROM line_items")) return [workLines.map(storedPosting)];
      assert.match(sql, /FROM xrates/);
      return [[]];
    },
    async execute(sql, args) {
      if (sql.startsWith("SELECT * FROM accounting_invoices")) return [[{ ...state.row }]];
      if (sql.startsWith("SELECT transaction_id, TransactionDate")) {
        return [[{ transaction_id: 42, TransactionState: state.status, TransactionDate: date }]];
      }
      if (sql.includes("li.invoice_receipt_ref")) return [[workLines[1]]];
      if (sql.includes("FROM accounts a JOIN currencies")) return [[{ account_id: 2, account_currency_id: 1, scale: 2 }]];
      if (sql.includes("FROM line_items deposit")) return [depositLines.map((item) => ({ ...item, TransactionDate: "2026-12-01" }))];
      if (sql.startsWith("SELECT request_sha256")) return [state.payments.filter((payment) => payment.payment_id === args[1])];
      if (sql.startsWith("SELECT p.line_item_id")) return [state.payments];
      if (sql.startsWith("SELECT p.payment_id")) return [state.payments];
      if (sql.startsWith("UPDATE transactions SET TransactionState = 'posted'")) {
        state.status = "posted";
      } else if (sql.includes("SET invoice_status = 'open'")) {
        Object.assign(state.row, { invoice_status: "open", amount_remaining_minor: draft.amount_minor, revision: args[0] });
      } else if (sql.startsWith("INSERT INTO accounting_invoice_payments")) {
        assert.deepEqual(args.slice(0, 4), [requestId, invoiceId, 11, 4000]);
        state.payments.push({ payment_id: requestId, line_item_id: 11, transaction_id: 77,
          amount_minor: 4000, request_sha256: args[4], TransactionDate: "2026-12-01" });
      } else {
        assert.match(sql, /^UPDATE accounting_invoices SET amount_paid_minor/);
        [state.row.amount_paid_minor, state.row.amount_remaining_minor, state.row.invoice_status, state.row.revision] = args;
      }
      return [{ affectedRows: 1 }];
    },
  };
  const invoices = createInvoiceService(db);
  const request = { revision: draft.revision, issue_date: date, deposit: { request_id: requestId, amount_minor: 4000,
    line_item_id: 10, offset_line_item_id: 11, offset_account_id: 2 } };
  assert.equal((await invoices.paymentDeposit(owner, invoiceId, 10))[0].availableMinor, 4000);
  await assert.rejects(invoices.issue(owner, invoiceId, { ...request, deposit: { ...request.deposit, amount_minor: 4100 } }),
    { code: "INVOICE_DEPOSIT_CHANGED" });
  assert.equal(state.status, "draft");
  assert.equal(state.row.invoice_status, "draft");
  assert.deepEqual(state.payments, []);
  const issued = await invoices.issue(owner, invoiceId, request);
  assert.equal(issued.amountMinor, 10000);
  assert.equal(issued.amountPaidMinor, 4000);
  assert.equal(issued.amountRemainingMinor, 6000);
  assert.equal(issued.payments[0].transactionId, 77);
  const pdf = invoicePdfHtml(issued, "Business");
  assert.match(pdf, /Payments applied<\/strong><strong>\$40\.00/);
  assert.match(pdf, /Balance due<\/strong><strong>\$60\.00/);
  assert.equal((await invoices.issue(owner, invoiceId, request)).revision, issued.revision);
  assert.equal(state.payments.length, 1);
  assert.equal(depositLines[0].amount_units, "4000");
});

test("work invoices draw down paid deferred revenue on their posting date and can release it", async () => {
  const owner = 7;
  const sourceId = randomUUID();
  const workId = randomUUID();
  const laterId = randomUUID();
  const sourceLineId = randomUUID();
  const sourceDate = "2026-11-10";
  const workDate = "2026-12-01";
  const invoice = (invoice_id, invoice_number, amount_minor, invoice_status = "draft") => ({
    invoice_id, invoice_number, owner_person_id: owner, ledger_transaction_id: invoice_number,
    receivable_account_id: 11, payer_name: "Customer", payer_email: "payer@example.com", currency: "USD",
    amount_minor, amount_paid_minor: invoice_status === "paid" ? amount_minor : 0, advance_drawn_minor: 0,
    amount_remaining_minor: invoice_status === "paid" ? 0 : null, invoice_status, revision: randomUUID(),
  });
  const line = (line_item_id, account_id, amount, account_type, source_id = null, description = "") => ({
    line_item_id, account_id, amount_units: String(amount), value_units: String(amount), account_type, source_id, description,
    account_owner_person_id: owner, account_currency_id: 1, scale: 3, is_placeholder: 0, is_suspense: 0,
    reconciliation_state: "unreconciled", receipt_ref: null,
  });
  const receipt = { payment_id: randomUUID(), transaction_id: 9, TransactionDate: sourceDate, amount_minor: 100000 };
  let state = {
    invoices: Object.fromEntries([invoice(sourceId, 1, 100000, "paid"), invoice(workId, 2, 30000), invoice(laterId, 3, 75000)]
      .map((row) => [row.invoice_id, row])),
    postings: {
      1: { transaction_id: 1, TransactionState: "posted", TransactionDate: sourceDate, valuation_currency_id: 1 },
      2: { transaction_id: 2, TransactionState: "draft", TransactionDate: workDate, valuation_currency_id: 1 },
      3: { transaction_id: 3, TransactionState: "draft", TransactionDate: workDate, valuation_currency_id: 1 },
    },
    lines: {
      1: [line(11, 11, 1000000, "asset"), line(12, 12, -1000000, "liability", sourceLineId, "Advance")],
      2: [line(21, 11, 300000, "asset"), line(22, 13, -300000, "income", randomUUID(), "Completed work")],
      3: [line(31, 11, 750000, "asset"), line(32, 13, -750000, "income", randomUUID(), "More work")],
    },
  };
  let snapshot;
  let failPost = false;
  const db = {
    getConnection: async () => db,
    async beginTransaction() { snapshot = structuredClone(state); },
    async commit() { snapshot = null; },
    async rollback() { state = snapshot; snapshot = null; },
    release() {},
    async query(sql, [transactionId]) {
      if (sql.includes("FROM transactions")) return [[state.postings[transactionId]]];
      if (sql.includes("FROM line_items")) return [state.lines[transactionId].map(storedPosting)];
      assert.match(sql, /FROM xrates/);
      return [[]];
    },
    async execute(sql, args) {
      const { invoices, postings, lines } = state;
      if (sql.startsWith("SELECT * FROM accounting_invoices")) return [[{ ...invoices[args[1]] }]];
      if (sql.startsWith("SELECT i.*, t.transaction_id")) return [[{ ...invoices[sourceId], ...postings[1] }]];
      if (sql.startsWith("SELECT i.invoice_id, i.invoice_number")) return [[{
        ...lines[1][1], invoice_id: sourceId, invoice_number: 1, drawn_minor: invoices[sourceId].advance_drawn_minor,
      }]];
      if (sql.includes("FROM transactions")) return [[{ ...postings[args[1]] }]];
      if (sql.startsWith("SELECT li.line_item_id, li.reconciliation_state")) return [lines[args[0]]];
      if (sql.includes("li.invoice_receipt_ref")) return [lines[args[0]].filter((item) => item.account_id !== args[1])
        .map((item) => ({ ...item, advance_drawn_minor: item.line_item_id === 12 ? invoices[sourceId].advance_drawn_minor : 0 }))];
      if (sql.startsWith("SELECT p.payment_id")) return [args[0] === sourceId ? [receipt] : []];
      if (sql.startsWith("SELECT payment_id FROM")) return [args[0] === sourceId ? [receipt] : []];
      assert.ok(snapshot, "Ledger and invoice writes run in a transaction");
      if (sql.startsWith("UPDATE line_items SET side")) {
        const [side, amount, value, transactionId, account] = args;
        const ar = lines[transactionId].find((item) => item.account_id === account);
        [ar.amount_units, ar.value_units] = [signedFixtureUnits(side, amount), signedFixtureUnits(side, value)];
      } else if (sql.startsWith("INSERT INTO line_items")) {
        const [transactionId, account, side, amount, value, memo, source] = args;
        assert.equal(amount, value);
        lines[transactionId].push(line(transactionId * 10 + 3, account, signedFixtureUnits(side, amount), "liability", source, memo));
      } else if (sql.startsWith("DELETE FROM line_items")) {
        lines[args[0]] = lines[args[0]].filter((item) => item.source_id !== args[1]);
      } else if (sql.startsWith("UPDATE transactions")) {
        const posting = postings[args.at(-2)];
        if (sql.includes("'posted'")) {
          posting.TransactionDate = args[0];
          posting.TransactionState = "posted";
          if (failPost) throw new Error("Posting failed");
        } else posting.TransactionState = "draft";
      } else {
        const row = invoices[args.at(-1)];
        if (sql.includes("advance_drawn_minor = advance_drawn_minor")) {
          row.advance_drawn_minor += (sql.includes(" + ") ? 1 : -1) * Number(args[0]);
          row.revision = args[1];
        } else if (sql.includes("advance_source_line_item_id = NULL")) {
          Object.assign(row, { advance_source_line_item_id: null, advance_amount_minor: 0, amount_minor: args[0] });
        } else if (sql.includes("advance_source_line_item_id = ?")) {
          [row.invoice_status, row.amount_minor, row.amount_remaining_minor,
            row.advance_source_line_item_id, row.advance_amount_minor, row.revision] = args;
        } else {
          assert.match(sql, /SET invoice_status = 'draft'/);
          Object.assign(row, { invoice_status: "draft", amount_remaining_minor: null, revision: args[0] });
        }
      }
      return [{ affectedRows: 1 }];
    },
  };
  const invoices = createInvoiceService(db, { env: {} });
  const issue = (id, amount) => ({ revision: state.invoices[id].revision, issue_date: workDate, advance: {
    source_invoice_id: sourceId, source_invoice_line_id: sourceLineId, amount_minor: amount,
  } });
  const originalLines = structuredClone(state.lines[1]);
  assert.equal((await invoices.advanceOptions(owner, workId, 1))[0].availableMinor, 100000);
  const first = issue(workId, 30000);
  state.invoices[workId].payer_email = "other@example.com";
  await assert.rejects(invoices.issue(owner, workId, first), { code: "INVOICE_ADVANCE_UNAVAILABLE" });
  state.invoices[workId].payer_email = "payer@example.com";
  await assert.rejects(invoices.issue(owner, workId, { ...first, issue_date: "2026-11-01" }), { code: "INVOICE_ADVANCE_DATE_INVALID" });
  failPost = true;
  await assert.rejects(invoices.issue(owner, workId, first), /Posting failed/);
  assert.equal(state.lines[2].length, 2);
  assert.equal(state.invoices[sourceId].advance_drawn_minor, 0);
  failPost = false;
  const posted = await invoices.issue(owner, workId, first);
  assert.equal(posted.status, "paid");
  assert.equal(posted.amountPaidMinor, 0);
  assert.equal(posted.amountRemainingMinor, 0);
  assert.equal(posted.appliedAdvance.availableMinor, 70000);
  assert.deepEqual(state.lines[2].map((item) => [item.account_id, item.amount_units]), [[11, "0"], [13, "-300000"], [12, "300000"]]);
  assert.match(invoicePdfHtml(posted, "Accounting"), /Advance applied from invoice #1/);
  assert.match(invoicePdfHtml(posted, "Accounting"), /Balance due<\/strong><strong>\$0\.00/);
  assert.equal((await invoices.issue(owner, workId, first)).revision, posted.revision);
  await assert.rejects(invoices.unapplyPayment(owner, sourceId, receipt.payment_id,
    { revision: state.invoices[sourceId].revision }), { code: "INVOICE_ADVANCE_LOCKED" });
  await assert.rejects(invoices.issue(owner, laterId, issue(laterId, 75000)), { code: "INVOICE_ADVANCE_UNAVAILABLE" });
  const partial = await invoices.issue(owner, laterId, issue(laterId, 70000));
  assert.equal(partial.status, "open");
  assert.equal(partial.amountRemainingMinor, 5000);
  assert.equal(partial.appliedAdvance.availableMinor, 0);
  await assert.rejects(invoices.advanceOptions(owner, workId, 1), { code: "INVOICE_ADVANCE_UNAVAILABLE" });
  const restored = await invoices.returnToDraft(owner, workId, { revision: posted.revision });
  assert.equal(restored.amountMinor, 30000);
  assert.equal(restored.appliedAdvance, undefined);
  assert.equal(restored.status, "draft");
  assert.equal((await invoices.advanceOptions(owner, workId, 1))[0].availableMinor, 30000);
  assert.deepEqual(state.lines[1], originalLines);
  const original = await invoices.readSavedInvoice(owner, sourceId);
  assert.equal(original.amountPaidMinor, 100000);
  assert.equal(original.advanceDrawnMinor, 70000);
  assert.equal(original.payments[0].id, receipt.payment_id);
});

test("new and existing receipts settle a posted invoice in partial amounts", async () => {
  const id = randomUUID();
  const owner = 7;
  const date = "2026-11-26";
  const ledger = (line_item_id, transaction_id, account_id, amount_units, is_suspense = 0) => ({
    line_item_id, transaction_id, account_id, amount_units, value_units: amount_units, is_suspense,
    account_owner_person_id: owner, account_currency_id: 1, is_placeholder: 0, memo: "Deposit",
  });
  let state = {
    postingState: "posted",
    invoice: { invoice_id: id, owner_person_id: owner, invoice_number: 46, revision: randomUUID(), currency: "USD",
      invoice_status: "open", receivable_account_id: 11, ledger_transaction_id: 40, amount_minor: "60000", amount_paid_minor: "0",
      amount_remaining_minor: "60000", payer_name: "Customer", stripe_invoice_id: null },
    ledger: [ledger(100, 50, 12, "20000"), ledger(101, 50, 11, "-20000"),
      ledger(200, 60, 12, "45000"), ledger(201, 60, 13, "-45000", 1)],
    payments: [],
  };
  let snapshot;
  let inTransaction = false;
  const bank = { account_id: 12 };
  const db = {
    getConnection: async () => db,
    async beginTransaction() {
      assert.equal(inTransaction, false);
      snapshot = structuredClone(state);
      inTransaction = true;
    },
    async commit() { inTransaction = false; },
    async rollback() { state = snapshot; inTransaction = false; },
    release() {},
    async query(sql, args) {
      assert.equal(inTransaction, true);
      if (sql.includes("FROM transactions")) {
        return [[{ valuation_currency_id: args[0] === 80 ? 2 : 1,
          TransactionState: args[0] === 40 ? state.postingState : "posted" }]];
      }
      if (sql.includes("FROM line_items")) return [state.ledger.filter((line) => line.transaction_id === args[0]).map(storedPosting)];
      assert.match(sql, /FROM xrates/);
      return [[]];
    },
    async execute(sql, args) {
      const { invoice, ledger: lines, payments } = state;
      if (sql.startsWith("SELECT * FROM accounting_invoices")) {
        return [args[0] === owner && args[1] === id ? [invoice] : []];
      }
      if (sql.includes("FROM line_items deposit\n    JOIN transactions")) {
        const deposit = lines.find((line) => line.line_item_id === args[0]);
        return [lines.filter((line) => line.transaction_id === deposit?.transaction_id)];
      }
      if (sql.includes("FROM line_items li") && sql.includes("invoice_receipt_ref")) {
        return [lines.filter((line) => line.transaction_id === args[0] && line.account_id !== args[1])
          .map((line) => ({ ...line, scale: 2 }))];
      }
      if (sql.includes("FROM transactions")) {
        return [[{ transaction_id: 40, TransactionState: state.postingState, TransactionDate: date }]];
      }
      if (sql.includes("FROM accounts a JOIN currencies")) return [[{ account_id: 11, account_currency_id: 1, scale: 2 }]];
      if (sql.includes("SELECT account_id FROM accounts")) {
        assert.deepEqual(args, [12, owner, 1, 11]);
        return [[bank]];
      }
      if (sql.includes("SELECT line_item_id FROM line_items")) {
        return [lines.filter((line) => line.transaction_id === args[0] && line.source_id === args[1])];
      }
      if (sql.includes("SELECT request_sha256")) {
        const existing = payments.find((payment) => payment.invoice_id === args[0] && payment.payment_id === args[1]);
        return [existing ? [{ request_sha256: Buffer.from(existing.request_sha256) }] : []];
      }
      if (sql.includes("li.line_item_id = ? FOR UPDATE")) {
        return [lines.filter((line) => line.line_item_id === args.at(-1))];
      }
      if (sql.includes("SELECT amount_minor FROM accounting_invoice_payments")) {
        assert.match(sql, /FOR UPDATE/);
        return [payments.filter((payment) => payment.line_item_id === args[0])];
      }
      if (sql.includes("SELECT p.line_item_id, p.amount_minor")) {
        return [payments.filter((payment) => lines.some((line) => line.line_item_id === payment.line_item_id
          && line.transaction_id === args[0]))];
      }
      if (sql.includes("SUM(p.amount_minor)")) {
        assert.equal(args[0], owner);
        const exact = sql.includes("AND t.transaction_id = ?");
        if (exact) assert.doesNotMatch(sql, /LIMIT 40/);
        return [lines.filter((line) => Number(line.amount_units) < 0 && (!exact || line.transaction_id === args[6])).map((line) => ({
          ...line, TransactionDate: date, description: "Existing deposit", AccountName: line.is_suspense ? "Suspense" : "A/R",
          applied_minor: payments.filter((payment) => payment.line_item_id === line.line_item_id)
            .reduce((sum, payment) => sum + payment.amount_minor, 0),
        }))];
      }
      if (sql.startsWith("UPDATE line_items")) {
        if (sql.startsWith("UPDATE line_items SET account_id")) {
          const [accountId, lineId] = args;
          lines.find((line) => line.line_item_id === lineId).account_id = accountId;
          return [[]];
        }
        const [side, amount, value, lineId] = args;
        const line = lines.find((item) => item.line_item_id === lineId);
        [line.amount_units, line.value_units] = [signedFixtureUnits(side, amount), signedFixtureUnits(side, value)];
        return [[]];
      }
      if (sql.startsWith("INSERT INTO line_items")) {
        const [transactionId, side, amount, value, memo, accountId] = args;
        lines.push({ ...ledger(202, transactionId, accountId, signedFixtureUnits(side, amount)),
          value_units: signedFixtureUnits(side, value), memo });
        return [{ insertId: 202 }];
      }
      if (sql.startsWith("UPDATE transactions")) {
        if (sql.includes("SET TransactionState = 'posted'")) {
          assert.deepEqual(args, [date, 40, owner]);
          state.postingState = "posted";
        }
        return [[]];
      }
      if (sql.startsWith("INSERT INTO accounting_invoice_payments")) {
        assert.equal(inTransaction, true);
        const [payment_id, invoice_id, line_item_id, amount_minor, request_sha256] = args;
        payments.push({ payment_id, invoice_id, line_item_id, amount_minor, request_sha256 });
        return [[]];
      }
      if (sql.startsWith("DELETE FROM accounting_invoice_payments")) {
        assert.equal(inTransaction, true);
        const index = payments.findIndex((payment) => payment.invoice_id === args[0] && payment.payment_id === args[1]);
        if (index < 0) return [{ affectedRows: 0 }];
        payments.splice(index, 1);
        return [{ affectedRows: 1 }];
      }
      if (sql.includes("SUM(amount_minor)")) {
        assert.deepEqual(args, [id]);
        return [[{ paid: String(payments.reduce((sum, payment) => sum + payment.amount_minor, 0)) }]];
      }
      if (sql.startsWith("UPDATE accounting_invoices")) {
        assert.equal(inTransaction, true);
        if (sql.includes("SET legacy_reported_paid_minor")) invoice.legacy_reported_paid_minor = invoice.amount_paid_minor;
        else [invoice.amount_paid_minor, invoice.amount_remaining_minor, invoice.invoice_status, invoice.revision] = args;
        return [[]];
      }
      assert.match(sql, /SELECT p.payment_id/);
      return [payments.map((payment) => ({ ...payment,
        transaction_id: lines.find((line) => line.line_item_id === payment.line_item_id).transaction_id,
        TransactionDate: date,
      }))];
    },
  };
  const invoices = createInvoiceService(db, {
    postTransaction: (input, runInTransaction) => runInTransaction(async (connection) => {
      assert.equal(connection, db);
      assert.equal(inTransaction, true);
      assert.equal(input.transactionDate, date);
      assert.deepEqual(input.lineItems.map((line) => [line.accountId, line.amountUnits]), [[12, "10000"], [11, "-10000"]]);
      state.ledger.push(ledger(300, 70, 12, "10000"), { ...ledger(301, 70, 11, "-10000"), source_id: input.sourceId });
      return { transactionId: 70 };
    }),
  });
  const record = { request_id: randomUUID(), revision: state.invoice.revision, amount_minor: 10000,
    method: "record", receiving_account_id: 12, payment_date: date, memo: "Cash" };
  await assert.rejects(invoices.applyPayment(owner + 1, id, record), { code: "INVOICE_NOT_FOUND" });
  const first = await invoices.applyPayment(owner, id, record);
  assert.equal(first.invoice.status, "open");
  assert.equal(first.invoice.amountRemainingMinor, 50000);
  assert.equal(first.payment.transactionId, 70);
  assert.equal((await invoices.applyPayment(owner, id, record)).idempotentReplay, true);
  await assert.rejects(invoices.applyPayment(owner, id, { ...record, amount_minor: 20000 }),
    { code: "INVOICE_PAYMENT_REQUEST_CONFLICT" });
  assert.match(invoicePdfHtml(first.invoice, "Business"), /Balance due.*\$500\.00/);
  const credits = await invoices.paymentCredits(owner, id, "Deposit");
  assert.deepEqual(credits.map((credit) => [credit.lineItemId, credit.availableMinor, credit.fromSuspense]),
    [[101, 20000, false], [201, 45000, true]]);
  const picked = await invoices.paymentCredits(owner, id, undefined, 60);
  assert.deepEqual(picked.map((credit) => [credit.lineItemId, credit.transactionId, credit.availableMinor]),
    [[201, 60, 45000]]);
  assert.deepEqual(await invoices.paymentCredits(owner, id, undefined, 6), []);
  const applyLink = (line_item_id, amount_minor) => invoices.applyPayment(owner, id, {
    request_id: randomUUID(), revision: state.invoice.revision, method: "link", line_item_id, amount_minor,
  });
  const second = await applyLink(101, 15000);
  assert.equal(second.invoice.amountRemainingMinor, 35000);
  assert.equal(second.payment.transactionId, 50);
  await assert.rejects(applyLink(101, 5001), { code: "INVOICE_PAYMENT_EXCEEDS_CREDIT" });
  await assert.rejects(applyLink(201, 35001), { code: "INVOICE_PAYMENT_EXCEEDS_BALANCE" });
  const last = await applyLink(201, 35000);
  assert.equal(last.invoice.status, "paid");
  assert.equal(last.invoice.amountPaidMinor, 60000);
  assert.equal(last.invoice.amountRemainingMinor, 0);
  assert.equal(last.invoice.payments.length, 3);
  assert.equal(last.payment.transactionId, 60);
  assert.deepEqual(state.ledger.filter((line) => line.transaction_id === 60)
    .map((line) => [line.line_item_id, line.account_id, line.amount_units]),
  [[200, 12, "45000"], [201, 13, "-10000"], [202, 11, "-35000"]]);
  const ledgerBeforeUnapply = structuredClone(state.ledger);
  const revision = last.invoice.revision;
  await assert.rejects(invoices.unapplyPayment(owner + 1, id, last.payment.id, { revision }), { code: "INVOICE_NOT_FOUND" });
  await assert.rejects(invoices.unapplyPayment(owner, id, last.payment.id, { revision: first.invoice.revision }),
    { code: "INVOICE_REVISION_CONFLICT" });
  await assert.rejects(invoices.unapplyPayment(owner, id, randomUUID(), { revision }), { code: "INVOICE_PAYMENT_NOT_FOUND" });
  const reopened = await invoices.unapplyPayment(owner, id, last.payment.id, { revision });
  assert.equal(reopened.status, "open");
  assert.equal(reopened.amountPaidMinor, 25000);
  assert.equal(reopened.amountRemainingMinor, 35000);
  assert.deepEqual(reopened.payments.map((payment) => payment.id), [first.payment.id, second.payment.id]);
  assert.deepEqual(state.ledger, ledgerBeforeUnapply);
  const availableAgain = await invoices.paymentCredits(owner, id, undefined, 60);
  assert.ok(availableAgain.some((credit) => credit.lineItemId === 202 && credit.availableMinor === 35000 && !credit.fromSuspense));
  const partial = await invoices.unapplyPayment(owner, id, first.payment.id, { revision: reopened.revision });
  const unpaid = await invoices.unapplyPayment(owner, id, second.payment.id, { revision: partial.revision });
  assert.equal(unpaid.amountPaidMinor, 0);
  assert.equal(unpaid.amountRemainingMinor, 60000);
  assert.deepEqual(unpaid.payments, []);
  assert.deepEqual(state.ledger, ledgerBeforeUnapply);

  state.postingState = "draft";
  Object.assign(state.invoice, { invoice_status: "paid", amount_paid_minor: "60000", amount_remaining_minor: "0" });
  const receipt = { ...ledger(400, 80, 14, "700000"), AccountType: "asset", account_currency_id: 2, valuation_currency_id: 2,
    TransactionDate: date, AccountName: "Bitcoin wallet", reconciliation_state: "reconciled" };
  const credit = { ...ledger(401, 80, 15, "-60000"), AccountType: "income", valuation_currency_id: 2,
    value_units: "-700000", AccountName: "Sales", reconciliation_state: "unreconciled" };
  state.ledger.push(ledger(410, 40, 11, "60000"), ledger(411, 40, 15, "-60000"), receipt, credit);
  const reported = await invoices.readSavedInvoice(owner, id);
  assert.equal(reported.legacyReportedPaidMinor, 60000);
  assert.deepEqual(reported.payments, []);
  assert.match(invoicePdfHtml(reported, "Business"), /Reported paid, awaiting ledger match/);
  const [option] = await invoices.paymentDeposit(owner, id, receipt.line_item_id);
  assert.equal(option.wholeOffset, true);
  assert.equal(option.availableMinor, 60000);
  const match = { request_id: randomUUID(), revision: unpaid.revision, method: "deposit", amount_minor: 60000,
    line_item_id: receipt.line_item_id, offset_line_item_id: credit.line_item_id, offset_account_id: credit.account_id };
  await assert.rejects(invoices.applyPayment(owner, id, { ...match, amount_minor: 50000 }),
    { code: "INVOICE_DEPOSIT_FULL_OFFSET_REQUIRED" });
  assert.equal(state.postingState, "draft");
  assert.equal(state.invoice.legacy_reported_paid_minor, undefined);
  const matched = await invoices.applyPayment(owner, id, match);
  assert.equal(matched.invoice.postingTransactionId, 40);
  assert.equal(matched.invoice.status, "paid");
  assert.equal(matched.invoice.legacyReportedPaidMinor, 60000);
  assert.equal(matched.invoice.amountPaidMinor, 60000);
  assert.equal(matched.payment.transactionId, 80);
  assert.deepEqual(state.ledger.filter((line) => line.transaction_id === 80),
    [receipt, { ...credit, account_id: 11 }]);
  assert.equal((await invoices.applyPayment(owner, id, match)).idempotentReplay, true);
  const unmatched = await invoices.unapplyPayment(owner, id, matched.payment.id, { revision: matched.invoice.revision });
  assert.equal(unmatched.legacyReportedPaidMinor, 60000);
  assert.equal(unmatched.amountPaidMinor, 0);
  assert.equal(unmatched.amountRemainingMinor, 60000);
});
