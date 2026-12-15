import { validateTransaction } from "./accounting.js";
import { invoiceMinorToLedgerUnits } from "./invoice-payments.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { withPoolTransaction } from "./db.js";
import { invoiceAccountId, invoiceEditorDraft, invoiceId, invoiceWorkStatus } from "./invoices.js";
import { assertInvoiceLinesUnreconciled, invoiceTransaction, postInvoiceLedger, readInvoiceLines } from "./invoice-ledger.js";
import { ensureInvoiceProject, invoiceWorkTagSql, setInvoiceWorkTag, tagWorkInvoice, workBillTag, workMovedTag, workRoleTag, workSourceTag } from "./invoice-work-tags.js";
import { renderProjectEstimatePdf } from "./project-estimate-pdf.js";

const revision = { revision: invoiceId };
const amount = z.number().int().min(0).max(99999999);
const billInput = z.object({
  ...revision, posting_date: z.iso.date(), due_on: z.iso.date().nullable(),
  description: z.string().trim().max(1000).nullable().optional(),
  line_ids: z.array(invoiceId).min(1).max(100),
});
const advanceInput = z.object({
  ...revision, payment_date: z.iso.date(), amount_minor: amount.min(1), account_id: invoiceAccountId,
  receiving_account_id: invoiceAccountId, memo: z.string().trim().max(500).optional(),
});

function fail(message, status = 409) {
  return Object.assign(new Error(message), { status, code: "INVOICE_BILLING_ERROR" });
}

async function invoiceRow(db, owner, id, lock = false) {
  const [[row]] = await db.execute(`SELECT * FROM accounting_invoices WHERE owner_person_id = ? AND invoice_id = ?
    ${lock ? "FOR UPDATE" : ""}`, [owner, id]);
  if (!row) throw fail("Invoice not found.", 404);
  return row;
}

function invoiceInput(row) {
  return { payer_name: row.payer_name, payer_email: row.payer_email, description: row.description,
    currency: row.currency, payment_methods: row.payment_methods, due_on: row.due_on, receivable_account_id: Number(row.receivable_account_id) };
}

function lineInput(line) {
  return { id: line.invoice_line_id, description: line.description, amount_minor: Number(line.amount_minor),
    account_id: Number(line.account_id), receipt_ref: line.receipt_ref,
    ...(line.invoice_quantity_millionths != null ? { pricing: {
      quantity_millionths: Number(line.invoice_quantity_millionths), unit_price_minor: Number(line.invoice_unit_price_minor),
    } } : {}),
  };
}

async function findWorkDraft(db, owner, group) {
  const [[draft]] = await db.execute(`SELECT i.invoice_id FROM transactions
    JOIN accounting_invoices i ON i.ledger_transaction_id = transactions.transaction_id AND i.owner_person_id = transactions.owner_person_id
    WHERE transactions.project_id = ? AND i.owner_person_id = ? AND i.stripe_invoice_id IS NULL
      AND COALESCE(${invoiceWorkTagSql(workRoleTag)}, IF(i.invoice_id = transactions.project_id, 'work', '')) = 'work'
      AND i.invoice_status = 'draft' LIMIT 1 FOR UPDATE`, [group, owner]);
  return draft;
}

async function requireAdvanceAccount(db, owner, row, accountId) {
  const [[account]] = await db.execute(`SELECT liability.account_id FROM accounts liability JOIN accounts ar
    ON ar.account_currency_id = liability.account_currency_id
    WHERE ar.account_id = ? AND ar.owner_person_id = ? AND liability.account_id = ? AND liability.owner_person_id = ?
      AND liability.AccountType = 'liability' AND liability.archived_at IS NULL AND liability.is_placeholder = 0
      AND liability.is_suspense = 0 FOR UPDATE`, [row.receivable_account_id, owner, accountId, owner]);
  if (!account) throw fail("Choose an active deferred revenue account in this invoice’s currency.", 400);
}

async function moveWorkLines(db, from, to, lines) {
  const [result] = await db.execute(`UPDATE line_items SET transaction_id = ? WHERE transaction_id = ?
    AND line_item_id IN (${lines.map(() => "?").join(", ")})`, [to, from, ...lines.map((line) => line.line_item_id)]);
  if (result.affectedRows !== lines.length) throw fail("The selected work changed before it could be moved.");
}

async function rebalanceWorkDraft(db, row, lines, scale) {
  const total = lines.reduce((sum, line) => sum + BigInt(line.amount_minor), 0n);
  if (total < 0n) throw fail("The work left in the draft must have a nonnegative total.");
  const units = String(invoiceMinorToLedgerUnits(total, row.currency, scale));
  const [updated] = await db.execute(`UPDATE line_items SET amount_units = ?, value_units = ?
    WHERE transaction_id = ? AND account_id = ?`, [units, units, row.ledger_transaction_id, row.receivable_account_id]);
  if (updated.affectedRows !== 1) throw fail("The project draft must have one receivable split.");
  await db.execute("UPDATE accounting_invoices SET amount_minor = ?, revision = ? WHERE invoice_id = ?",
    [String(total), randomUUID(), row.invoice_id]);
  // An empty work draft retains only its zero receivable split. It cannot be posted.
  if (lines.length) await validateTransaction(db, Number(row.ledger_transaction_id), Number(row.owner_person_id), { lock: true });
}

export function createInvoiceBillingService(pool, invoices) {
  function bill(owner, id, input) {
    const data = billInput.parse(input);
    return withPoolTransaction(pool, async (db) => {
      const source = await invoiceRow(db, owner, id, true);
      const tx = await invoiceTransaction(db, source, true);
      if (source.revision !== data.revision) throw fail("The invoice changed. Reopen it before billing.");
      if (source.invoice_status !== "draft" || tx?.TransactionState !== "draft" || source.stripe_invoice_id
        || source.send_started_at || source.send_review_required || (tx.work_role && tx.work_role !== "work")) {
        throw fail("Choose lines from an editable invoice draft.");
      }
      if (!source.payer_name) throw fail("Set a customer before preparing a bill.", 400);
      await assertInvoiceLinesUnreconciled(db, tx, true);
      const lines = await readInvoiceLines(db, source, tx, true);
      const ids = new Set(data.line_ids);
      const selected = lines.filter((line) => ids.has(line.invoice_line_id));
      const total = selected.reduce((sum, line) => sum + BigInt(line.amount_minor), 0n);
      if (selected.length !== data.line_ids.length || selected.some((line) => line.work_status !== "complete"
        || (line.bill_id && line.bill_status !== "void") || BigInt(line.amount_minor) < 0n)
        || total <= 0n || total > 99999999n) {
        throw fail("Select completed lines with a positive total that are available to bill.");
      }
      const snapshot = await invoices.saveDraftInTransaction(db, owner, {
        ...invoiceInput(source), description: data.description || null, posting_date: data.posting_date, due_on: data.due_on,
        lines: selected.map((line) => {
          const { id: _sourceLineId, ...fields } = lineInput(line);
          return fields;
        }),
      });
      const bill = await invoiceRow(db, owner, snapshot.id, true);
      const group = tx.work_list_id ?? await ensureInvoiceProject(db, source);
      if (!tx.work_role) await tagWorkInvoice(db, owner, tx.transaction_id, group, "work");
      await tagWorkInvoice(db, owner, bill.ledger_transaction_id, group, "snapshot");
      await setInvoiceWorkTag(db, owner, "transaction", bill.ledger_transaction_id, workSourceTag, id);
      await setInvoiceWorkTag(db, owner, "transaction", bill.ledger_transaction_id, workMovedTag, "1");
      // The draft builder validates the billing accounts and creates the receivable split.
      // Replace its temporary work splits with the original rows in the same transaction.
      await db.execute("DELETE FROM line_items WHERE transaction_id = ? AND account_id <> ?",
        [bill.ledger_transaction_id, bill.receivable_account_id]);
      await moveWorkLines(db, tx.transaction_id, bill.ledger_transaction_id, selected);
      await rebalanceWorkDraft(db, source, lines.filter((line) => !ids.has(line.invoice_line_id)), Number(selected[0].scale));
      await validateTransaction(db, Number(bill.ledger_transaction_id), owner, { lock: true });
      return { invoiceId: bill.invoice_id };
    });
  }

  function continueWork(owner, id, input) {
    const { revision: expected, ...fields } = invoiceEditorDraft.extend(revision).parse(input);
    return withPoolTransaction(pool, async (db) => {
      const source = await invoiceRow(db, owner, id, true);
      const tx = await invoiceTransaction(db, source, true);
      if (tx?.work_list_id) await db.execute("SELECT project_id FROM accounting_projects WHERE project_id = ? AND owner_person_id = ? FOR UPDATE",
        [tx.work_list_id, owner]);
      if (source.revision !== expected) throw fail("The invoice changed. Reopen it before adding work.");
      if (tx?.TransactionState !== "posted" || tx.work_role === "snapshot") {
        throw fail("Open an original posted invoice to add more work.");
      }
      const group = tx.work_list_id ?? await ensureInvoiceProject(db, source);
      if (await findWorkDraft(db, owner, group)) throw fail("Open the existing work draft to add more lines.");
      const saved = await invoices.saveDraftInTransaction(db, owner, {
        ...fields, currency: source.currency,
      }, { projectId: group });
      if (!tx.work_role) await tagWorkInvoice(db, owner, tx.transaction_id, group, "bill");
      await db.execute("UPDATE accounting_invoices SET revision = ? WHERE invoice_id = ?", [randomUUID(), id]);
      return { invoiceId: saved.id };
    });
  }

  function updateLineStatus(owner, id, lineId, input) {
    const data = z.object({ ...revision, state: invoiceWorkStatus.nullable() }).parse(input);
    return withPoolTransaction(pool, async (db) => {
      const row = await invoiceRow(db, owner, id, true);
      const tx = await invoiceTransaction(db, row, true);
      if (row.revision !== data.revision || !tx || tx.work_role === "snapshot") {
        throw fail("Reopen the original invoice to change its work status.");
      }
      const lines = await readInvoiceLines(db, row, tx, true);
      const line = lines.find((item) => item.invoice_line_id === lineId);
      if (!line) throw fail("Invoice line not found.", 404);
      if (data.state && !tx.work_role && tx.TransactionState === "draft" && row.invoice_status === "draft") {
        if (row.stripe_invoice_id || row.send_started_at || row.send_review_required) {
          throw fail("Resolve the pending send before updating draft work.");
        }
        await tagWorkInvoice(db, owner, tx.transaction_id, tx.work_list_id ?? await ensureInvoiceProject(db, row), "work");
      }
      await db.execute("UPDATE line_items SET work_status = ? WHERE line_item_id = ? AND transaction_id = ?",
        [data.state, line.line_item_id, tx.transaction_id]);
      await db.execute("UPDATE accounting_invoices SET revision = ? WHERE invoice_id = ?", [randomUUID(), id]);
      return {};
    });
  }

  function discardBill(owner, id, input) {
    const data = z.object(revision).parse(input);
    return withPoolTransaction(pool, async (db) => {
      const current = await invoiceRow(db, owner, id);
      const currentTx = await invoiceTransaction(db, current);
      if (currentTx?.work_role !== "snapshot" || !currentTx.work_source_id) throw fail("Choose a billing draft.");
      const source = await invoiceRow(db, owner, currentTx.work_source_id, true);
      const draft = await invoiceRow(db, owner, id, true);
      const tx = await invoiceTransaction(db, draft, true);
      if (draft.revision !== data.revision || draft.invoice_status !== "draft" || draft.stripe_invoice_id
        || draft.send_started_at || draft.send_review_required || tx?.TransactionState !== "draft") {
        throw fail("Only an unsent billing draft can be discarded.");
      }
      if (tx.moved_work === "1") {
        const sourceTx = await invoiceTransaction(db, source, true);
        if (sourceTx?.TransactionState !== "draft" || sourceTx.work_role !== "work" || sourceTx.work_list_id !== tx.work_list_id) {
          throw fail("The original project draft is unavailable.");
        }
        const restored = await readInvoiceLines(db, draft, tx, true);
        const current = await readInvoiceLines(db, source, sourceTx, true);
        if (!restored.length || restored.some((line) => Number(line.account_id) === Number(source.receivable_account_id))) {
          throw fail("The draft lines cannot be restored with the current receivable account.");
        }
        await moveWorkLines(db, tx.transaction_id, sourceTx.transaction_id, restored);
        await rebalanceWorkDraft(db, source, [...current, ...restored], Number(restored[0].scale));
      } else {
        await db.execute(`DELETE link FROM lineitems_tags_join link JOIN tags tag USING (tag_id)
          WHERE tag.owner_person_id = ? AND tag.tag_key = ? AND tag.tag_value = ?`, [owner, workBillTag, id]);
        await db.execute("UPDATE accounting_invoices SET revision = ? WHERE invoice_id = ?", [randomUUID(), source.invoice_id]);
      }
      await db.execute("DELETE FROM accounting_invoices WHERE invoice_id = ? AND owner_person_id = ?", [id, owner]);
      await db.execute("DELETE FROM line_items WHERE transaction_id = ?", [tx.transaction_id]);
      await db.execute("DELETE FROM transactions WHERE transaction_id = ? AND owner_person_id = ?", [tx.transaction_id, owner]);
      return { invoiceId: source.invoice_id };
    });
  }

  function recordAdvance(owner, id, input) {
    const data = advanceInput.parse(input);
    return withPoolTransaction(pool, async (db) => {
      const anchor = await invoiceRow(db, owner, id, true);
      const tx = await invoiceTransaction(db, anchor, true);
      if (anchor.revision !== data.revision || !tx || ["snapshot", "advance"].includes(tx.work_role)) {
        throw fail("Reopen the original invoice to record an advance.");
      }
      if (!anchor.payer_name) throw fail("Set a customer before recording an advance.");
      if (anchor.send_review_required || (anchor.send_started_at && !anchor.sent_at)) {
        throw fail("Resolve the pending Stripe send before recording a linked advance.");
      }
      const group = tx.work_list_id ?? await ensureInvoiceProject(db, anchor);
      if (!tx.work_role) await tagWorkInvoice(db, owner, tx.transaction_id, group, tx.TransactionState === "draft" ? "work" : "bill");
      await requireAdvanceAccount(db, owner, anchor, data.account_id);
      const saved = await invoices.saveDraftInTransaction(db, owner, {
        ...invoiceInput(anchor), description: `Advance for invoice #${anchor.invoice_number}`,
        due_on: null, posting_date: data.payment_date,
        lines: [{ description: "Customer advance", account_id: data.account_id, amount_minor: data.amount_minor }],
      });
      const row = await invoiceRow(db, owner, saved.id, true);
      await tagWorkInvoice(db, owner, row.ledger_transaction_id, group, "advance");
      await postInvoiceLedger(db, row, data.payment_date);
      await db.execute("UPDATE accounting_invoices SET invoice_status = 'open', amount_remaining_minor = amount_minor WHERE invoice_id = ?",
        [row.invoice_id]);
      await invoices.applyPaymentInTransaction(db, owner, row.invoice_id, {
        method: "record", request_id: randomUUID(), revision: row.revision, amount_minor: data.amount_minor,
        payment_date: data.payment_date, receiving_account_id: data.receiving_account_id, memo: data.memo ?? "",
      });
      await db.execute("UPDATE accounting_invoices SET revision = ? WHERE invoice_id = ?", [randomUUID(), id]);
      return { invoiceId: row.invoice_id };
    });
  }

  function estimate(owner, id) {
    return withPoolTransaction(pool, async (db) => {
      const invoice = await invoiceRow(db, owner, id);
      const transaction = await invoiceTransaction(db, invoice);
      const lines = await readInvoiceLines(db, invoice, transaction);
      const planned = lines.filter((line) => line.work_status === "planned");
      if (!planned.length || planned.length > 100) throw fail("Add between 1 and 100 planned lines first.", 400);
      return renderProjectEstimatePdf(randomUUID(), {
        project_name: invoice.description || `Invoice #${invoice.invoice_number}`,
        currency: invoice.currency, payer_name: invoice.payer_name,
      }, planned.map((line) => ({
        work_id: line.invoice_line_id, work_description: line.description, amount_minor: Number(line.amount_minor),
        quantity_millionths: line.invoice_quantity_millionths, unit_price_minor: line.invoice_unit_price_minor,
      })));
    });
  }

  return { bill, continueWork, updateLineStatus, discardBill, recordAdvance, estimate };
}
