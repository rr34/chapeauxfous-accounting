import { randomUUID } from "node:crypto";
import { z } from "zod";
import { validateTransaction } from "./accounting.js";
import { withPoolTransaction } from "./db.js";
import { isPaidAdvanceSource } from "./invoice-advances.js";
import { invoiceAccountId, invoiceId, invoiceLinePricing } from "./invoices.js";
import { assertInvoiceLinesUnreconciled, invoiceTransaction, postInvoiceLedger, readInvoiceLines } from "./invoice-ledger.js";
import { invoiceMinorToLedgerUnits, readWorkListPayments } from "./invoice-payments.js";
import { invoiceWorkTagSql, setInvoiceWorkTag, tagWorkInvoice, workListTag, workRoleTag, workStatusTag } from "./invoice-work-tags.js";
import { renderProjectEstimatePdf } from "./project-estimate-pdf.js";

const revision = { revision: invoiceId };
const amount = z.number().int().min(0).max(99999999);
const state = z.enum(["planned", "checklist", "complete"]);
const workInput = z.object({
  ...revision, line_id: invoiceId.optional(), description: z.string().trim().min(1).max(1000),
  amount_minor: amount, account_id: invoiceAccountId.nullable(), state,
  pricing: invoiceLinePricing.nullable().optional(),
});
const billInput = z.object({
  ...revision, posting_date: z.iso.date(), due_on: z.iso.date().nullable(),
  line_ids: z.array(invoiceId).min(1).max(100),
});
const advanceInput = z.object({
  ...revision, payment_date: z.iso.date(), amount_minor: amount.min(1), account_id: invoiceAccountId,
  receiving_account_id: invoiceAccountId, memo: z.string().trim().max(500).optional(),
});

function fail(message, status = 409) {
  return Object.assign(new Error(message), { status, code: "INVOICE_WORK_LIST_ERROR" });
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

async function entries(db, owner, id, lock = false) {
  const [rows] = await db.execute(`SELECT i.*, transactions.TransactionState, transactions.TransactionDate,
    ${invoiceWorkTagSql(workRoleTag)} AS work_role,
    (SELECT source.invoice_id FROM line_items line
      JOIN accounting_invoices source ON source.ledger_transaction_id = line.transaction_id
      WHERE line.line_item_id = i.advance_source_line_item_id AND source.owner_person_id = i.owner_person_id
      LIMIT 1) AS advance_invoice_id
    FROM tags tag JOIN transactions_tags_join link USING (tag_id)
    JOIN transactions ON transactions.transaction_id = link.tagged_transaction_id
    JOIN accounting_invoices i ON i.ledger_transaction_id = transactions.transaction_id AND i.owner_person_id = transactions.owner_person_id
    WHERE tag.owner_person_id = ? AND tag.tag_key = ? AND tag.tag_value = ? AND i.owner_person_id = ?
    ORDER BY i.invoice_number${lock ? " FOR UPDATE" : ""}`, [owner, workListTag, id, owner]);
  return rows;
}

async function statusTags(db, owner, listId) {
  const [rows] = await db.execute(`SELECT item.tagged_line_item_id, status.tag_value
    FROM tags list JOIN transactions_tags_join t ON t.tag_id = list.tag_id
    JOIN line_items li ON li.transaction_id = t.tagged_transaction_id
    JOIN lineitems_tags_join item ON item.tagged_line_item_id = li.line_item_id
    JOIN tags status ON status.tag_id = item.tag_id
    WHERE list.owner_person_id = ? AND list.tag_key = ? AND list.tag_value = ?
      AND status.owner_person_id = ? AND status.tag_key = ?`, [owner, workListTag, listId, owner, workStatusTag]);
  return new Map(rows.map((row) => [String(row.tagged_line_item_id), row.tag_value]));
}

function summary(row) {
  return { id: row.invoice_id, revision: row.revision, name: row.description || row.payer_name || `Invoice #${row.invoice_number}`,
    payerName: row.payer_name, currency: row.currency, receivableAccountId: Number(row.receivable_account_id) };
}

async function detail(db, owner, anchor) {
  const id = anchor.invoice_id;
  const invoices = await entries(db, owner, id);
  const tags = await statusTags(db, owner, id);
  const work = [];
  const bills = [];
  for (const row of invoices) {
    const draftWork = row.work_role === "work";
    const posted = row.TransactionState === "posted";
    if (draftWork || row.work_role === "bill") {
      const lines = await readInvoiceLines(db, row, { transaction_id: row.ledger_transaction_id });
      for (const line of lines) {
        // An applied advance is a ledger offset, not work.
        if (row.advance_source_line_item_id && line.source_id === row.invoice_id) continue;
        const fields = lineInput(line);
        work.push({
          id: fields.id, description: fields.description, accountId: fields.account_id,
          amountMinor: fields.amount_minor, quantityMillionths: fields.pricing?.quantity_millionths ?? null,
          unitPriceMinor: fields.pricing?.unit_price_minor ?? null,
          state: draftWork ? (tags.get(String(line.line_item_id)) ?? "planned") : "complete",
          billingInvoiceId: draftWork ? null : row.invoice_id,
        });
      }
    }
    if (!draftWork) bills.push({
      id: row.invoice_id, number: Number(row.invoice_number), kind: row.work_role, status: row.invoice_status,
      postingDate: posted ? row.TransactionDate : null, online: Boolean(row.stripe_invoice_id),
      amountMinor: Number(row.amount_minor) + Number(row.advance_amount_minor), paidMinor: Number(row.amount_paid_minor),
      outstandingMinor: row.invoice_status === "open" && (posted || row.stripe_invoice_id)
        ? Number(row.amount_remaining_minor ?? row.amount_minor) : 0,
    });
  }
  const invoiceIds = new Set(bills.map((bill) => bill.id));
  const payments = await readWorkListPayments(db, [...invoiceIds]);
  const externalCreditsMinor = invoices.reduce((sum, row) => sum
    + (row.advance_invoice_id && !invoiceIds.has(row.advance_invoice_id) ? Number(row.advance_amount_minor) : 0), 0);
  return { ...summary(anchor), work, bills, payments, externalCreditsMinor };
}

async function requireAdvanceAccount(db, owner, row, accountId) {
  const [[account]] = await db.execute(`SELECT liability.account_id FROM accounts liability JOIN accounts ar
    ON ar.account_currency_id = liability.account_currency_id
    WHERE ar.account_id = ? AND ar.owner_person_id = ? AND liability.account_id = ? AND liability.owner_person_id = ?
      AND liability.AccountType = 'liability' AND liability.archived_at IS NULL AND liability.is_placeholder = 0
      AND liability.is_suspense = 0 FOR UPDATE`, [row.receivable_account_id, owner, accountId, owner]);
  if (!account) throw fail("Choose an active deferred revenue account in this invoice’s currency.", 400);
}

export function createInvoiceWorkListService(pool, invoices) {
  async function list(owner) {
    const [rows] = await pool.execute(`SELECT i.* FROM tags tag JOIN transactions_tags_join link USING (tag_id)
      JOIN accounting_invoices i ON i.ledger_transaction_id = link.tagged_transaction_id AND i.invoice_id = tag.tag_value
      WHERE tag.owner_person_id = ? AND tag.tag_key = ? AND i.owner_person_id = ?
      ORDER BY i.invoice_number DESC`, [owner, workListTag, owner]);
    return rows.map(summary);
  }

  function start(owner, id) {
    return withPoolTransaction(pool, async (db) => {
      const row = await invoiceRow(db, owner, id, true);
      const tx = await invoiceTransaction(db, row, true);
      if (tx?.work_list_id) return { id: tx.work_list_id };
      if (!tx || row.send_started_at && !row.sent_at || (tx.TransactionState === "draft" && row.invoice_status !== "draft")) {
        throw fail("Choose an invoice with a verified ledger draft or posting.");
      }
      let role = tx.TransactionState === "draft" ? "work" : "bill";
      if (role === "bill" && isPaidAdvanceSource(row)) {
        const lines = await readInvoiceLines(db, row, tx, true);
        if (lines.length && lines.every((line) => line.account_type === "liability" && BigInt(line.amount_minor) > 0n)) {
          role = "advance";
        }
      }
      await tagWorkInvoice(db, owner, tx.transaction_id, id, role);
      await db.execute("UPDATE accounting_invoices SET revision = ? WHERE invoice_id = ?", [randomUUID(), id]);
      return { id };
    });
  }

  async function anchorRow(db, owner, id, lock) {
    const row = await invoiceRow(db, owner, id, lock);
    const tx = await invoiceTransaction(db, row, lock);
    if (tx?.work_list_id !== id) throw fail("Running invoice not found.", 404);
    return row;
  }

  function read(owner, id) {
    return withPoolTransaction(pool, async (db) => detail(db, owner, await anchorRow(db, owner, id)));
  }

  function mutate(owner, id, data, operation) {
    return withPoolTransaction(pool, async (db) => {
      const anchor = await anchorRow(db, owner, id, true);
      if (anchor.revision !== data.revision) throw fail("The running invoice changed. Reload it and try again.");
      const rows = await entries(db, owner, id, true);
      const draft = rows.find((row) => row.work_role === "work");
      const result = await operation(db, anchor, draft);
      await db.execute("UPDATE accounting_invoices SET revision = ? WHERE invoice_id = ?", [randomUUID(), id]);
      return result ?? {};
    });
  }

  function saveWork(owner, id, input) {
    const data = workInput.parse(input);
    return mutate(owner, id, data, async (db, anchor, draft) => {
      const newLine = { id: data.line_id, description: data.description, amount_minor: data.amount_minor,
        pricing: data.pricing ?? null, account_id: data.account_id };
      let saved;
      if (draft) {
        const current = await readInvoiceLines(db, draft, { transaction_id: draft.ledger_transaction_id }, true);
        const position = data.line_id ? current.findIndex((line) => line.invoice_line_id === data.line_id) : current.length;
        if (position < 0) throw fail("That line is no longer unbilled.");
        const lines = current.map(lineInput);
        lines[position] = { ...lines[position], ...newLine };
        saved = await invoices.saveEditsInTransaction(db, owner, draft.invoice_id, {
          ...invoiceInput(draft), revision: draft.revision, lines,
        }, { workList: true });
      } else {
        if (data.line_id) throw fail("That line is no longer unbilled.");
        saved = await invoices.saveDraftInTransaction(db, owner, {
          ...invoiceInput(anchor), due_on: null, lines: [{ ...newLine, account_id: data.account_id ?? undefined }],
        });
        const row = await invoiceRow(db, owner, saved.id, true);
        await tagWorkInvoice(db, owner, row.ledger_transaction_id, id, "work");
      }
      const draftRow = await invoiceRow(db, owner, saved.id, true);
      const current = await readInvoiceLines(db, draftRow, { transaction_id: draftRow.ledger_transaction_id }, true);
      const line = data.line_id ? current.find((item) => item.invoice_line_id === data.line_id) : current.at(-1);
      if (!line) throw fail("The saved work line could not be identified.");
      await setInvoiceWorkTag(db, owner, "line", line.line_item_id, workStatusTag, data.state);
    });
  }

  function setWorkState(owner, id, lineId, input) {
    const data = z.object({ ...revision, state }).parse(input);
    return mutate(owner, id, data, async (db, _anchor, draft) => {
      const lines = draft ? await readInvoiceLines(db, draft, { transaction_id: draft.ledger_transaction_id }, true) : [];
      const line = lines.find((item) => item.invoice_line_id === lineId);
      if (!line) throw fail("That line is no longer unbilled.");
      await setInvoiceWorkTag(db, owner, "line", line.line_item_id, workStatusTag, data.state);
    });
  }

  function removeWork(owner, id, lineId, input) {
    const data = z.object(revision).parse(input);
    return mutate(owner, id, data, async (db, anchor, draft) => {
      const lines = draft ? await readInvoiceLines(db, draft, { transaction_id: draft.ledger_transaction_id }, true) : [];
      const remaining = lines.filter((line) => line.invoice_line_id !== lineId);
      if (lines.length === remaining.length) throw fail("That line is no longer unbilled.");
      if (!remaining.length) {
        if (anchor.invoice_id === draft.invoice_id) throw fail("Add a replacement before removing the only line in this invoice.");
        await db.execute("DELETE FROM accounting_invoices WHERE invoice_id = ?", [draft.invoice_id]);
        await db.execute("DELETE FROM line_items WHERE transaction_id = ?", [draft.ledger_transaction_id]);
        await db.execute("DELETE FROM transactions WHERE transaction_id = ?", [draft.ledger_transaction_id]);
        return;
      }
      await invoices.saveEditsInTransaction(db, owner, draft.invoice_id, {
        ...invoiceInput(draft), revision: draft.revision, lines: remaining.map(lineInput),
      }, { workList: true });
    });
  }

  function setOrder(owner, id, input) {
    const data = z.object({ ...revision, line_ids: z.array(invoiceId).min(1).max(501) }).parse(input);
    return mutate(owner, id, data, async (db, _anchor, draft) => {
      const lines = draft ? await readInvoiceLines(db, draft, { transaction_id: draft.ledger_transaction_id }, true) : [];
      const current = new Map(lines.map((line) => [line.invoice_line_id, line.line_item_id]));
      if (data.line_ids.length !== current.size || new Set(data.line_ids).size !== current.size
        || data.line_ids.some((lineId) => !current.has(lineId))) throw fail("Order all of the current unbilled lines.");
      for (const [index, lineId] of data.line_ids.entries()) {
        await db.execute("UPDATE line_items SET invoice_position = ? WHERE line_item_id = ?", [index + 1, current.get(lineId)]);
      }
    });
  }

  function bill(owner, id, input) {
    const data = billInput.parse(input);
    return mutate(owner, id, data, async (db, anchor, draft) => {
      if (!draft || !anchor.payer_name) throw fail("Set a customer and add some completed work to bill.");
      const tx = await invoiceTransaction(db, draft, true);
      if (tx?.TransactionState !== "draft" || draft.invoice_status !== "draft" || draft.stripe_invoice_id || draft.send_started_at) {
        throw fail("This invoice no longer has an editable work draft.");
      }
      await assertInvoiceLinesUnreconciled(db, tx, true);
      const lines = await readInvoiceLines(db, draft, tx, true);
      const statuses = await statusTags(db, owner, id);
      const ids = new Set(data.line_ids);
      const selected = lines.filter((line) => ids.has(line.invoice_line_id));
      const total = selected.reduce((sum, line) => sum + Number(line.amount_minor), 0);
      if (selected.length !== data.line_ids.length || selected.some((line) => statuses.get(String(line.line_item_id)) !== "complete")
        || total <= 0 || total > 99999999) throw fail("Select completed, unbilled lines with a positive supported total.");
      if (selected.length === lines.length) {
        await setInvoiceWorkTag(db, owner, "transaction", tx.transaction_id, workRoleTag, "bill");
        await db.execute("UPDATE transactions SET TransactionDate = ?, UpdatedAt = CURRENT_TIMESTAMP() WHERE transaction_id = ?",
          [data.posting_date, tx.transaction_id]);
        await db.execute("UPDATE accounting_invoices SET due_on = ?, revision = ? WHERE invoice_id = ?",
          [data.due_on, randomUUID(), draft.invoice_id]);
        return { invoiceId: draft.invoice_id };
      }
      if (selected.some((line) => Number(line.amount_minor) < 0)) {
        throw fail("Select nonnegative work lines for this billing batch.");
      }
      const remaining = lines.filter((line) => !ids.has(line.invoice_line_id));
      const remainingTotal = remaining.reduce((sum, line) => sum + BigInt(line.amount_minor), 0n);
      if (remainingTotal < 0n) throw fail("The work left in the draft must have a nonnegative total.");
      const newBill = await invoices.saveDraftInTransaction(db, owner, {
        ...invoiceInput(draft), posting_date: data.posting_date, due_on: data.due_on,
        lines: selected.map(lineInput),
      });
      const target = await invoiceRow(db, owner, newBill.id, true);
      await db.execute("DELETE FROM line_items WHERE transaction_id = ? AND account_id <> ?",
        [target.ledger_transaction_id, target.receivable_account_id]);
      // Move the original postings so stable IDs, tags, and receipts move with the work.
      for (const line of selected) {
        await db.execute("UPDATE line_items SET transaction_id = ? WHERE line_item_id = ? AND transaction_id = ?",
          [target.ledger_transaction_id, line.line_item_id, tx.transaction_id]);
      }
      const units = String(invoiceMinorToLedgerUnits(remainingTotal, draft.currency, Number(lines[0].scale)));
      await db.execute("UPDATE line_items SET amount_units = ?, value_units = ? WHERE transaction_id = ? AND account_id = ?",
        [units, units, tx.transaction_id, draft.receivable_account_id]);
      await db.execute("UPDATE accounting_invoices SET amount_minor = ?, revision = ? WHERE invoice_id = ?",
        [String(remainingTotal), randomUUID(), draft.invoice_id]);
      await validateTransaction(db, Number(tx.transaction_id), owner, { lock: true });
      await validateTransaction(db, Number(target.ledger_transaction_id), owner, { lock: true });
      await tagWorkInvoice(db, owner, target.ledger_transaction_id, id, "bill");
      return { invoiceId: target.invoice_id };
    });
  }

  function recordAdvance(owner, id, input) {
    const data = advanceInput.parse(input);
    return mutate(owner, id, data, async (db, anchor) => {
      if (!anchor.payer_name) throw fail("Set a customer before recording an advance.");
      await requireAdvanceAccount(db, owner, anchor, data.account_id);
      const saved = await invoices.saveDraftInTransaction(db, owner, {
        ...invoiceInput(anchor), description: `Advance for invoice #${anchor.invoice_number}`,
        due_on: null, posting_date: data.payment_date,
        lines: [{ description: "Customer advance", account_id: data.account_id, amount_minor: data.amount_minor }],
      });
      const row = await invoiceRow(db, owner, saved.id, true);
      await tagWorkInvoice(db, owner, row.ledger_transaction_id, id, "advance");
      await postInvoiceLedger(db, row, data.payment_date);
      await db.execute("UPDATE accounting_invoices SET invoice_status = 'open', amount_remaining_minor = amount_minor WHERE invoice_id = ?",
        [row.invoice_id]);
      await invoices.applyPaymentInTransaction(db, owner, row.invoice_id, {
        method: "record", request_id: randomUUID(), revision: row.revision, amount_minor: data.amount_minor,
        payment_date: data.payment_date, receiving_account_id: data.receiving_account_id, memo: data.memo ?? "",
      });
    });
  }

  async function estimate(owner, id) {
    const view = await read(owner, id);
    const planned = view.work.filter((item) => item.state === "planned");
    if (!planned.length || planned.length > 100) throw fail("Add between 1 and 100 planned lines first.", 400);
    return renderProjectEstimatePdf(randomUUID(), {
      project_name: view.name, currency: view.currency, payer_name: view.payerName,
    }, planned.map((item) => ({
      work_id: item.id, work_description: item.description, amount_minor: item.amountMinor,
      quantity_millionths: item.quantityMillionths, unit_price_minor: item.unitPriceMinor,
    })));
  }

  return { list, start, read, saveWork, setWorkState, removeWork, setOrder, bill, recordAdvance, estimate };
}
