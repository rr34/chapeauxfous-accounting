import { createHash, randomUUID } from "node:crypto";
import { createTransaction, invoicePostingSource, validateTransaction } from "./accounting.js";
import { ensureInvoiceProject, invoiceLineTagSql, invoiceWorkTagSql, tagWorkInvoice, workBillTag, workMovedTag, workRoleTag, workSourceTag } from "./invoice-work-tags.js";
import { invoiceMinorToLedgerUnits, ledgerUnitsToInvoiceMinor } from "./invoice-payments.js";

export async function invoiceTransaction(db, row, lock = false, { legacySchema = false } = {}) {
  if (row.ledger_transaction_id == null) return null;
  const [[transaction]] = await db.execute(`SELECT transaction_id, TransactionDate, TransactionState,
    EXISTS (SELECT 1 FROM line_items li WHERE li.transaction_id = transactions.transaction_id
      AND li.reconciliation_state = 'reconciled') AS has_reconciled_lines
    ${legacySchema ? "" : `, project_id AS work_list_id, ${invoiceWorkTagSql(workRoleTag)} AS work_role, ${invoiceWorkTagSql(workSourceTag)} AS work_source_id, ${invoiceWorkTagSql(workMovedTag)} AS moved_work`}
    FROM transactions
    WHERE owner_person_id = ? AND transaction_id = ?${lock ? " FOR UPDATE" : ""}`,
  [row.owner_person_id, row.ledger_transaction_id]);
  if (!transaction) throw new Error("Invoice ledger transaction is missing.");
  if (!transaction.work_role && transaction.work_list_id === row.invoice_id
    && transaction.TransactionState === "draft" && !row.stripe_invoice_id) transaction.work_role = "work";
  return transaction;
}

// Older imported ledger lines lack Accounting invoice-line UUIDs.
export function invoiceLineId(line) {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(line.source_id ?? "")) {
    return line.source_id;
  }
  const hash = createHash("sha256").update(`accounting:invoice-ledger-line:${line.line_item_id}`).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export async function readLedgerInvoiceLinks(db, owner, transactionId) {
  const [rows] = await db.execute(`SELECT i.invoice_id, i.invoice_number, i.currency, li.line_item_id, li.source_id,
      li.account_id, i.receivable_account_id, NULL AS payment_id, NULL AS amount_minor
    FROM accounting_invoices i JOIN line_items li ON li.transaction_id = i.ledger_transaction_id
    WHERE i.owner_person_id = ? AND i.ledger_transaction_id = ?
    UNION ALL
    SELECT i.invoice_id, i.invoice_number, i.currency, li.line_item_id, li.source_id,
      li.account_id, i.receivable_account_id, p.payment_id, p.amount_minor
    FROM accounting_invoice_payments p JOIN accounting_invoices i USING (invoice_id)
    JOIN line_items li ON li.line_item_id = p.line_item_id
    WHERE i.owner_person_id = ? AND li.transaction_id = ?
    ORDER BY invoice_number, line_item_id, payment_id`, [owner, transactionId, owner, transactionId]);
  return rows.map((line) => ({
    invoiceId: line.invoice_id, invoiceNumber: Number(line.invoice_number), lineItemId: Number(line.line_item_id),
    ...(line.payment_id == null ? {
      kind: "posting",
      invoiceLineId: Number(line.account_id) === Number(line.receivable_account_id) ? null : invoiceLineId(line),
    } : { kind: "payment", paymentId: line.payment_id, amountMinor: Number(line.amount_minor), currency: line.currency }),
  }));
}

export async function readInvoiceLines(db, row, transaction, lock = false, { legacyOrder = false } = {}) {
  if (!transaction) return [];
  const [lines] = await db.execute(`SELECT li.line_item_id, li.source_id, li.memo AS description,
      li.account_id, li.amount_units, li.reconciliation_state, li.invoice_receipt_ref AS receipt_ref, c.scale,
      a.AccountType AS account_type, a.archived_at, a.is_suspense, a.is_placeholder
      ${legacyOrder ? "" : `, li.invoice_quantity_millionths, li.invoice_unit_price_minor,
        li.work_status, bill.invoice_id AS bill_id,
        bill.invoice_number AS bill_number, bill.invoice_status AS bill_status`}
      ${Number(row.advance_drawn_minor) > 0 ? `, (SELECT SUM(i.advance_amount_minor) FROM accounting_invoices i
        WHERE i.advance_source_line_item_id = li.line_item_id) AS advance_drawn_minor` : ""}
    FROM line_items li JOIN accounts a USING (account_id)
    JOIN currencies c ON c.currency_id = a.account_currency_id
    ${legacyOrder ? "" : `LEFT JOIN accounting_invoices bill ON bill.owner_person_id = a.owner_person_id
      AND bill.invoice_id = ${invoiceLineTagSql(workBillTag)}`}
    WHERE li.transaction_id = ? AND li.account_id <> ?
    ORDER BY ${legacyOrder ? "" : "li.invoice_position IS NULL, li.invoice_position, "}li.line_item_id${lock ? " FOR UPDATE" : ""}`,
  [transaction.transaction_id, row.receivable_account_id]);
  return lines.map((line, index) => ({
    ...line, invoice_line_id: invoiceLineId(line), description: line.description ?? "", position: index + 1,
    amount_minor: ledgerUnitsToInvoiceMinor(-BigInt(line.amount_units), row.currency, Number(line.scale)),
  }));
}

export async function saveInvoiceLedgerDraft(db, row, accounts, lines, existing = [], postingDate, projectId) {
  return saveInvoiceLedger(db, row, accounts, lines, existing, postingDate, undefined, projectId);
}

export async function saveInvoiceLedger(db, row, accounts, lines, existing, postingDate, edit, projectId) {
  const owner = Number(row.owner_person_id);
  const units = (amount) => String(invoiceMinorToLedgerUnits(amount, row.currency, accounts.scale));
  const description = `Invoice #${row.invoice_number}${row.payer_name ? ` · ${row.payer_name}` : ""}`;
  const billingLines = lines.map((line, index) => ({
    accountId: accounts.lineIds[index], amountUnits: units(-BigInt(line.amount_minor)),
    memo: line.description, sourceId: existing[index]?.invoice_line_id ?? line.id ?? randomUUID(),
    receiptRef: line.receipt_ref ?? null,
  }));
  const arLine = { accountId: accounts.receivableId, amountUnits: units(row.amount_minor), memo: row.description };
  const reorder = existing.some((line, index) => line && index > 0
    && (!existing[index - 1] || existing[index - 1].position > line.position));
  async function savePresentation(transactionId, index) {
    const input = lines[index];
    const previous = existing[index];
    const pricing = input.pricing;
    const clearPrice = previous?.invoice_quantity_millionths != null
      && (pricing === null || (pricing === undefined && Number(previous.amount_minor) !== input.amount_minor));
    const where = previous ? "line_item_id = ?" : "source_id = ?";
    const identity = previous?.line_item_id ?? billingLines[index].sourceId;
    if (reorder) {
      await db.execute(`UPDATE line_items SET invoice_position = ? WHERE transaction_id = ? AND ${where}`,
      [index + 1, transactionId, identity]);
    }
    if (input.work_status !== undefined && input.work_status !== (previous?.work_status ?? null)) {
      await db.execute(`UPDATE line_items SET work_status = ? WHERE transaction_id = ? AND ${where}`,
        [input.work_status, transactionId, identity]);
    }
    if (pricing || clearPrice) {
      await db.execute(`UPDATE line_items SET invoice_quantity_millionths = ?, invoice_unit_price_minor = ?
        WHERE transaction_id = ? AND ${where}`,
      [pricing?.quantity_millionths ?? null, pricing?.unit_price_minor ?? null, transactionId, identity]);
    }
  }
  let transactionId = row.ledger_transaction_id;
  if (transactionId == null) {
    const result = await createTransaction({ personId: owner, transactionDate: postingDate ?? row.created_at.slice(0, 10),
      valuationCurrencyId: accounts.currencyId, description, sourceSystem: invoicePostingSource, sourceId: row.invoice_id,
      lineItems: [arLine, ...billingLines], post: false,
    }, (work) => work(db));
    transactionId = result.transactionId;
    await db.execute("UPDATE accounting_invoices SET ledger_transaction_id = ? WHERE invoice_id = ? AND owner_person_id = ?",
      [transactionId, row.invoice_id, owner]);
    for (const line of billingLines.filter((item) => item.receiptRef)) {
      await db.execute("UPDATE line_items SET invoice_receipt_ref = ? WHERE transaction_id = ? AND source_id = ?",
        [line.receiptRef, transactionId, line.sourceId]);
    }
    for (const index of lines.keys()) await savePresentation(transactionId, index);
    if (projectId || lines.some((line) => line.work_status)) {
      await tagWorkInvoice(db, owner, transactionId, projectId ?? await ensureInvoiceProject(db, row), "work");
    }
    return;
  }
  const transaction = edit?.transaction ?? await invoiceTransaction(db, row, true);
  if (!edit && transaction.TransactionState !== "draft") throw new Error("Only an invoice draft can replace its ledger lines.");
  if (!edit && postingDate != null) await updateInvoiceLedgerDate(db, row, transaction, postingDate);
  const chargeFilter = edit ? "account_id = ?" : "source_id IS NULL";
  const [updated] = await db.execute(`UPDATE line_items SET account_id = ?, amount_units = ?, value_units = ?, memo = ?
    WHERE transaction_id = ? AND ${chargeFilter}`,
  [arLine.accountId, arLine.amountUnits, arLine.amountUnits, arLine.memo, transactionId, ...(edit ? [edit.previousReceivableId] : [])]);
  if (updated.affectedRows !== 1) throw new Error("Invoice must have one receivable posting.");
  for (const line of edit?.removed ?? []) {
    await db.execute("DELETE FROM line_items WHERE line_item_id = ? AND transaction_id = ?", [line.line_item_id, transactionId]);
  }
  for (const [index, line] of billingLines.entries()) {
    if (existing[index]) {
      await db.execute(`UPDATE line_items SET account_id = ?, amount_units = ?, value_units = ?, memo = ?, invoice_receipt_ref = ?
        WHERE transaction_id = ? AND line_item_id = ?`, [line.accountId, line.amountUnits, line.amountUnits,
        line.memo, line.receiptRef, transactionId, existing[index].line_item_id]);
    } else {
      await db.execute(`INSERT INTO line_items (transaction_id, account_id, amount_units, value_units, memo, source_id, invoice_receipt_ref)
        VALUES (?, ?, ?, ?, ?, ?, ?)`, [transactionId, line.accountId, line.amountUnits, line.amountUnits,
        line.memo, line.sourceId, line.receiptRef]);
    }
    await savePresentation(transactionId, index);
  }
  if (transaction.TransactionState === "draft" && !transaction.work_role && lines.some((line) => line.work_status)) {
    await tagWorkInvoice(db, owner, transactionId, await ensureInvoiceProject(db, row), "work");
  }
  const dateUpdate = edit && postingDate != null ? ", TransactionDate = ?" : "";
  await db.execute(`UPDATE transactions SET description = ?, valuation_currency_id = ?${dateUpdate}, UpdatedAt = CURRENT_TIMESTAMP()
    WHERE transaction_id = ? AND owner_person_id = ?`,
  [description, accounts.currencyId, ...(dateUpdate ? [postingDate] : []), transactionId, owner]);
  if (lines.length) await validateTransaction(db, Number(transactionId), owner, { lock: true });
}

// The caller holds the invoice and transaction locks.
export async function updateInvoiceLedgerDate(db, row, transaction, postingDate) {
  if (!transaction || !["draft", "posted"].includes(transaction.TransactionState)) {
    throw Object.assign(new Error("This invoice has no editable ledger transaction."),
      { code: "INVOICE_POSTING_DATE_LOCKED", status: 409 });
  }
  if (transaction.TransactionDate === postingDate) return false;
  await assertInvoiceLinesUnreconciled(db, transaction);
  await db.execute(`UPDATE transactions SET TransactionDate = ?, UpdatedAt = CURRENT_TIMESTAMP()
    WHERE transaction_id = ? AND owner_person_id = ?`, [postingDate, transaction.transaction_id, row.owner_person_id]);
  return true;
}

export async function assertInvoiceLinesUnreconciled(db, transaction, editingLines = false) {
  const [lines] = await db.execute(`SELECT li.line_item_id, li.reconciliation_state${editingLines ? `,
    EXISTS (SELECT 1 FROM accounting_invoice_payments p WHERE p.line_item_id = li.line_item_id) AS allocated_payment` : ""}
    FROM line_items li WHERE li.transaction_id = ? ORDER BY li.line_item_id FOR UPDATE`, [transaction.transaction_id]);
  if (lines.some((line) => line.reconciliation_state === "reconciled")) {
    throw Object.assign(new Error("The invoice contains a reconciled ledger line. Undo its reconciliation before editing."),
      { code: "RECONCILED_LINE_IMMUTABLE", status: 409 });
  }
  if (lines.some((line) => Number(line.allocated_payment))) {
    throw Object.assign(new Error("This ledger transaction also funds another invoice payment. Resolve that allocation before editing."),
      { code: "INVOICE_PAYMENT_LINE_LOCKED", status: 409 });
  }
}

export async function setInvoiceAdvancePosting(db, row, line, amountMinor, sourceInvoiceNumber) {
  const transactionId = row.ledger_transaction_id;
  const units = invoiceMinorToLedgerUnits(amountMinor, row.currency, Number(line.scale));
  // Keep the invoice's one A/R line, including a zero line for a fully covered invoice.
  const [updated] = await db.execute(`UPDATE line_items SET amount_units = ?, value_units = ?
    WHERE transaction_id = ? AND account_id = ?`,
  [String(units), String(units), transactionId, row.receivable_account_id]);
  if (updated.affectedRows !== 1) throw new Error("Invoice must have one receivable posting.");
  if (sourceInvoiceNumber == null) {
    const [removed] = await db.execute("DELETE FROM line_items WHERE transaction_id = ? AND source_id = ?",
      [transactionId, row.invoice_id]);
    if (removed.affectedRows !== 1) throw new Error("Invoice advance posting is missing.");
  } else {
    const advance = String(invoiceMinorToLedgerUnits(row.advance_amount_minor, row.currency, Number(line.scale)));
    await db.execute(`INSERT INTO line_items (transaction_id, account_id, amount_units, value_units, memo, source_id)
      VALUES (?, ?, ?, ?, ?, ?)`, [transactionId, line.account_id, advance, advance,
      `Advance applied from invoice #${sourceInvoiceNumber}`, row.invoice_id]);
  }
}

export async function postInvoiceLedger(db, row, transactionDate, { fullyCovered = false } = {}) {
  const transaction = await invoiceTransaction(db, row, true);
  if (transaction?.work_role === "work") {
    throw Object.assign(new Error("Prepare a bill from selected completed lines in the invoice editor."), {
      code: "INVOICE_WORK_LIST_POSTING", status: 409,
    });
  }
  const total = BigInt(row.amount_minor);
  if (!transaction || transaction.TransactionState !== "draft" || total < 0n || (total === 0n && !fullyCovered)) {
    throw Object.assign(new Error("The invoice needs a balanced draft posting and a positive total."),
      { code: "INVOICE_POSTING_TOTAL_INVALID", status: 400 });
  }
  const lines = await readInvoiceLines(db, row, transaction, true);
  if (!lines.length || lines.reduce((sum, line) => sum + BigInt(line.amount_minor), 0n) !== BigInt(row.amount_minor)) {
    throw Object.assign(new Error("The invoice total differs from the draft ledger lines."),
      { code: "INVOICE_POSTING_TOTAL_INVALID", status: 400 });
  }
  await validateTransaction(db, Number(transaction.transaction_id), Number(row.owner_person_id), { lock: true });
  await db.execute(`UPDATE transactions SET TransactionState = 'posted', TransactionDate = ?, UpdatedAt = CURRENT_TIMESTAMP()
    WHERE transaction_id = ? AND owner_person_id = ?`, [transactionDate, transaction.transaction_id, row.owner_person_id]);
}
