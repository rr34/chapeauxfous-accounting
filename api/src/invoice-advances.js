import { z } from "zod";
import { invoiceWorkTagSql, workListTag, workRoleTag } from "./invoice-work-tags.js";
import { invoiceLineId, readInvoiceLines } from "./invoice-ledger.js";
import { ledgerUnitsToInvoiceMinor } from "./invoice-payments.js";

export const invoiceAdvanceInput = z.object({
  source_invoice_id: z.uuid(),
  source_invoice_line_id: z.uuid(),
  amount_minor: z.number().int().positive(),
});

export function isPaidAdvanceSource(row) {
  return row.invoice_status === "paid" && !row.advance_source_line_item_id
    && Number(row.amount_minor) > 0 && Number(row.amount_paid_minor) >= Number(row.amount_minor);
}

export function availableInvoiceAdvance(line) {
  if (line.account_type !== "liability" || line.archived_at || Number(line.is_suspense)
    || Number(line.is_placeholder) || Number(line.amount_minor) <= 0) return 0;
  return Math.max(0, Number(line.amount_minor) - Number(line.advance_drawn_minor ?? 0));
}

export function hasAdvanceSourceLines(row, lines) {
  return lines.every((line) => BigInt(line.amount_minor) >= 0n)
    && lines.reduce((total, line) => total + BigInt(line.amount_minor), 0n) === BigInt(row.amount_minor);
}

export async function findInvoiceAdvances(db, row, invoiceNumber) {
  const [sources] = await db.execute(`SELECT i.*, t.transaction_id, t.TransactionDate
    FROM accounting_invoices i JOIN transactions t ON t.transaction_id = i.ledger_transaction_id
    WHERE i.owner_person_id = ? AND i.currency = ? AND i.invoice_id <> ? AND i.invoice_status = 'paid'
      AND i.amount_minor > 0 AND i.amount_paid_minor >= i.amount_minor AND i.advance_source_line_item_id IS NULL
      AND t.TransactionState = 'posted' AND t.owner_person_id = i.owner_person_id
      AND (CASE WHEN NULLIF(TRIM(i.payer_email), '') IS NOT NULL AND ? IS NOT NULL
        THEN LOWER(TRIM(i.payer_email)) = ?
        ELSE LOWER(TRIM(i.payer_name)) = ? END)
      AND (? IS NULL OR i.invoice_number = ?)
      AND (COALESCE(${invoiceWorkTagSql(workRoleTag, "t")}, '') <> 'advance'
        OR ${invoiceWorkTagSql(workListTag, "t")} = (
          SELECT ${invoiceWorkTagSql(workListTag, "target")} FROM transactions target
          WHERE target.transaction_id = ? AND target.owner_person_id = ?))
      AND EXISTS (SELECT 1 FROM line_items li JOIN accounts a USING (account_id)
        WHERE li.transaction_id = t.transaction_id AND a.AccountType = 'liability'
          AND a.archived_at IS NULL AND a.is_placeholder = 0 AND a.is_suspense = 0 AND li.amount_units < 0)
    ORDER BY i.invoice_number DESC LIMIT 50`, [row.owner_person_id, row.currency, row.invoice_id,
    normalizedPayer(row.payer_email), normalizedPayer(row.payer_email), normalizedPayer(row.payer_name),
    invoiceNumber ?? null, invoiceNumber ?? null, row.ledger_transaction_id ?? null, row.owner_person_id]);
  const options = await Promise.all(sources.map(async (source) => {
    if (!sameInvoicePayer(source, row)) return [];
    const lines = await readInvoiceLines(db, source, source);
    if (!hasAdvanceSourceLines(source, lines)) return [];
    return lines.flatMap((line) => {
      const availableMinor = availableInvoiceAdvance(line);
      return availableMinor > 0 ? [{
        sourceInvoiceId: source.invoice_id, sourceInvoiceNumber: Number(source.invoice_number),
        sourceInvoiceLineId: line.invoice_line_id, description: line.description, date: source.TransactionDate,
        accountId: Number(line.account_id), availableMinor,
      }] : [];
    });
  }));
  return options.flat();
}

const normalizedPayer = (value) => value?.trim().toLowerCase() || null;

export function sameInvoicePayer(source, target) {
  const sourceEmail = normalizedPayer(source.payer_email);
  const targetEmail = normalizedPayer(target.payer_email);
  if (sourceEmail && targetEmail) return sourceEmail === targetEmail;
  const sourceName = normalizedPayer(source.payer_name);
  return Boolean(sourceName && sourceName === normalizedPayer(target.payer_name));
}

export async function readAppliedAdvance(db, row) {
  if (!row.advance_source_line_item_id) return null;
  const [[source]] = await db.execute(`SELECT i.invoice_id, i.invoice_number, li.line_item_id, li.source_id, li.amount_units,
      c.scale, (SELECT SUM(target.advance_amount_minor) FROM accounting_invoices target
        WHERE target.advance_source_line_item_id = li.line_item_id) AS drawn_minor
    FROM line_items li JOIN accounting_invoices i ON i.ledger_transaction_id = li.transaction_id
    JOIN accounts a USING (account_id) JOIN currencies c ON c.currency_id = a.account_currency_id
    WHERE li.line_item_id = ? AND i.owner_person_id = ?`, [row.advance_source_line_item_id, row.owner_person_id]);
  if (!source) throw new Error("Invoice advance source is missing.");
  const amount = ledgerUnitsToInvoiceMinor(-BigInt(source.amount_units), row.currency, Number(source.scale));
  return {
    sourceInvoiceId: source.invoice_id, sourceInvoiceNumber: Number(source.invoice_number),
    sourceInvoiceLineId: invoiceLineId(source), amountMinor: Number(row.advance_amount_minor),
    availableMinor: Math.max(0, Number(amount) - Number(source.drawn_minor)),
  };
}

export function assertAdvanceInvoiceEditable(row) {
  if (row.advance_source_line_item_id || Number(row.advance_drawn_minor) > 0) {
    throw Object.assign(new Error(row.advance_source_line_item_id
      ? "Return this invoice to draft to change its advance or billing details."
      : "Release the advances applied to work invoices before editing this advance invoice."),
    { code: "INVOICE_ADVANCE_LOCKED", status: 409 });
  }
}
