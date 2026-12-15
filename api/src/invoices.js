import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import Stripe from "stripe";
import { z } from "zod";
import { pricedInvoiceAmount } from "../../shared/invoice-pricing.mjs";
import { createTransaction, validateTransaction } from "./accounting.js";
import { withConnectionTransaction, withPoolTransaction } from "./db.js";
import { assertAdvanceInvoiceEditable, availableInvoiceAdvance, findInvoiceAdvances, hasAdvanceSourceLines, invoiceAdvanceInput,
  isPaidAdvanceSource, readAppliedAdvance, sameInvoicePayer } from "./invoice-advances.js";
import { assertInvoiceLinesUnreconciled, invoiceTransaction, postInvoiceLedger, readInvoiceLines, saveInvoiceLedger,
  saveInvoiceLedgerDraft, setInvoiceAdvancePosting, updateInvoiceLedgerDate } from "./invoice-ledger.js";
import { validateInvoiceReceiptRefs } from "./invoice-receipts.js";
import { findInvoicePaymentCredits, invoiceMinorToLedgerUnits, invoicePaymentInput, issueInvoiceDepositInput, linkInvoiceDeposit, linkInvoicePayment, previewInvoiceDeposit,
  ledgerUnitsToInvoiceMinor, paymentReceivable, readInvoicePayments, recordInvoicePayment } from "./invoice-payments.js";

import { invoiceLineTagSql, invoiceWorkStatuses, invoiceWorkTagSql, workBillTag, workMovedTag, workRoleTag } from "./invoice-work-tags.js";

const policies = {
  ach_only: ["us_bank_account"],
  card_only: ["card"],
  card_and_ach: ["card", "us_bank_account"],
};
export const invoiceId = z.uuid();
export const invoiceIssue = z.object({ revision: z.uuid(), issue_date: z.iso.date(), advance: invoiceAdvanceInput.optional() });
const invoiceIssueWithDeposit = invoiceIssue.extend({ deposit: issueInvoiceDepositInput.optional() }).refine(
  ({ advance, deposit }) => !(advance && deposit), { message: "Choose an advance or an existing deposit when posting." },
);
export const invoiceStatus = z.enum(["draft", "open", "paid", "void", "uncollectible"]);
export const invoiceTableQuery = z.object({
  sort: z.enum(["postingDate", "invoiceNumber", "customer", "status", "outstanding"]).default("invoiceNumber"),
  direction: z.enum(["asc", "desc"]).default("desc"),
  offset: z.coerce.number().int().nonnegative().default(0),
  view: z.enum(["project-logs", "invoices", "mixed"]).optional(),
  postedFrom: z.iso.date().optional(),
  postedThrough: z.iso.date().optional(),
  invoiceNumber: z.coerce.number().int().positive().optional(),
  customer: z.string().trim().min(1).max(500).optional(),
  status: invoiceStatus.optional(),
  needsAttention: z.literal("true").optional(),
  text: z.string().trim().min(1).max(255).optional(),
}).refine(({ postedFrom, postedThrough }) => !postedFrom || !postedThrough || postedFrom <= postedThrough, {
  path: ["postedThrough"], message: "The posting date range must end on or after its start.",
});
export const invoicePayer = z.object({
  payer_name: z.string().trim().min(1).max(500).nullable().optional(),
  payer_email: z.email().max(320).nullable().optional(),
});
export const stripeBrowserKey = z.uuid();
export const stripeInvoiceId = z.string().regex(/^in_[a-zA-Z0-9]+$/).max(255);
export const invoiceAccountId = z.number().int().positive();
const invoiceReceiptRef = z.string().max(512)
  .regex(/^(?:agent-slayer:\/\/files\/[1-9][0-9]*|accounting:\/\/evidence-files\/[1-9][0-9]{0,15})$/u);
export const invoiceReceiptAssignments = z.object({
  revision: z.uuid(),
  lines: z.array(z.object({ invoice_line_id: z.uuid(), receipt_ref: invoiceReceiptRef.nullable() })).min(1).max(500),
});
const invoiceLineDescription = z.string().trim().min(1).max(1000);
const invoiceAccountAssignment = z.object({ invoice_line_id: z.uuid(), account_id: invoiceAccountId });
export const invoiceAccountAssignments = z.object({
  revision: z.uuid(),
  receivable_account_id: invoiceAccountId.optional(),
  lines: z.array(invoiceAccountAssignment).max(500).optional(),
}).refine((input) => input.receivable_account_id != null || Boolean(input.lines?.length),
  "Choose at least one invoice account assignment.");
const invoiceDates = {
  posting_date: z.iso.date().optional(),
  due_on: z.iso.date().nullable().optional(),
};
const invoiceAccountEdits = z.object({
  ...invoiceAccountAssignments.shape,
  ...invoiceDates,
  lines: z.array(invoiceAccountAssignment.extend({
    account_id: invoiceAccountId.optional(),
    description: invoiceLineDescription.optional(),
  }).refine((line) => line.account_id != null || line.description != null,
    "Provide an account or a description for each line.")).max(500).optional(),
}).refine((input) => input.posting_date != null || input.due_on !== undefined
  || input.receivable_account_id != null || Boolean(input.lines?.length),
  "Choose a date, account, or line description to edit.");
const invoiceDateEdit = z.object({ revision: z.uuid(), ...invoiceDates })
  .refine(({ posting_date, due_on }) => posting_date != null || due_on !== undefined, "Choose a date to edit.");
export const invoiceLinePricing = z.object({
  quantity_millionths: z.number().int().positive().max(999999999999),
  unit_price_minor: z.number().int().max(99999999).min(-99999999),
});
export const invoiceDraft = z.object({
  ...invoicePayer.shape,
  description: z.string().trim().max(1000).nullable().optional(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  receivable_account_id: invoiceAccountId.optional(),
  due_on: z.iso.date().nullable().optional(),
  payment_methods: z.enum(["ach_only", "card_only", "card_and_ach"]).default("ach_only"),
  lines: z.array(z.object({
    description: invoiceLineDescription,
    amount_minor: z.number().int().min(0).max(99999999).default(0),
    account_id: invoiceAccountId.optional(),
    receipt_ref: invoiceReceiptRef.nullable().optional(),
    pricing: invoiceLinePricing.nullable().optional(),
  })).min(1).max(100),
});

function validateLinePricing(lines) {
  for (const { pricing, amount_minor } of lines) {
    if (pricing && pricedInvoiceAmount(pricing.quantity_millionths, pricing.unit_price_minor) !== BigInt(amount_minor)) {
      throw fail("The amount must equal the rounded quantity times unit price.", "INVOICE_LINE_PRICING_INVALID", 400);
    }
  }
}
export const invoiceWorkStatus = z.enum(invoiceWorkStatuses);
const invoiceEditorLine = invoiceDraft.shape.lines.element.extend({ work_status: invoiceWorkStatus.nullable().optional() });
export const invoiceEditorDraft = invoiceDraft.extend({
  posting_date: z.iso.date().optional(),
  lines: z.array(invoiceEditorLine).min(1).max(100),
});
const invoiceEdit = invoiceEditorDraft.extend({
  revision: invoiceId,
  receivable_account_id: invoiceAccountId.nullable().optional(),
  lines: z.array(invoiceEditorLine.extend({
    id: invoiceId.optional(),
    account_id: invoiceAccountId.nullable().optional(),
    description: z.string().trim().max(1000),
    amount_minor: z.number().int(),
  })).max(501),
});

function fail(message, code, status = 409) {
  return Object.assign(new Error(message), { code, status });
}

function requireInvoiceCurrency(row, currency) {
  if (row.currency !== currency) throw fail("The currency of a saved invoice cannot be changed.", "INVOICE_CURRENCY_LOCKED");
}

function sign(payload, secret) {
  const data = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${data}.${createHmac("sha256", secret).update(data).digest("base64url")}`;
}

function verify(token, secret, purpose) {
  const [data, signature, extra] = String(token ?? "").split(".");
  if (!data || !signature || extra != null) throw fail("The authorization is invalid.", "INVOICE_TOKEN_INVALID", 400);
  const expected = createHmac("sha256", secret).update(data).digest();
  const received = Buffer.from(signature, "base64url");
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) {
    throw fail("The authorization is invalid.", "INVOICE_TOKEN_INVALID", 400);
  }
  let payload;
  try { payload = JSON.parse(Buffer.from(data, "base64url").toString()); }
  catch { throw fail("The authorization is invalid.", "INVOICE_TOKEN_INVALID", 400); }
  if (payload.purpose !== purpose || payload.expires <= Date.now()) {
    throw fail("The authorization expired. Prepare it again.", "INVOICE_TOKEN_EXPIRED");
  }
  return payload;
}

async function getRow(db, owner, id, forUpdate = false) {
  const [[row]] = await db.execute(
    `SELECT * FROM accounting_invoices WHERE owner_person_id = ? AND invoice_id = ?${forUpdate ? " FOR UPDATE" : ""}`,
    [owner, id],
  );
  if (!row) throw fail("Invoice not found.", "INVOICE_NOT_FOUND", 404);
  return row;
}

async function invoiceObject(db, row, { refreshFailed = false, includeLines = true, includePdfDate = false } = {}) {
  const id = row.invoice_id;
  const status = row.invoice_status;
  const transaction = includeLines ? await invoiceTransaction(db, row) : null;
  const posting = transaction?.TransactionState === "posted" ? transaction : null;
  const lines = transaction ? await readInvoiceLines(db, row, transaction) : [];
  const canFundAdvance = posting && isPaidAdvanceSource(row) && hasAdvanceSourceLines(row, lines);
  const payments = includeLines && !row.stripe_invoice_id && Number(row.amount_paid_minor) > 0
    ? await readInvoicePayments(db, id) : [];
  const invoiceNumber = Number(row.invoice_number);
  const formatter = new Intl.NumberFormat("en", { style: "currency", currency: row.currency });
  const total = formatter.format(Number(row.amount_minor) / (10 ** formatter.resolvedOptions().maximumFractionDigits));
  const linkedInvoices = transaction?.work_list_id ? await relatedInvoices(db, row, transaction.work_list_id) : undefined;
  const invoicedWork = transaction?.work_role === "work" && transaction.work_list_id
    ? await projectInvoicedWork(db, row, transaction.work_list_id) : undefined;
  return {
    id, invoiceNumber, sourceRef: `accounting://invoices/${id}`,
    displayName: `#${invoiceNumber} · ${row.payer_name ?? "Payer not set"} · ${total}`,
    status, invoiceStatus: status, stripeStatus: row.stripe_status ?? null,
    sendPending: sendPending(row), sendReviewRequired: Boolean(row.send_review_required),
    revision: row.revision, receivableAccountId: Number(row.receivable_account_id), payerName: row.payer_name, payerEmail: row.payer_email,
    description: row.description, currency: row.currency, dueOn: row.due_on,
    paymentMethods: row.payment_methods, amountMinor: Number(row.amount_minor),
    amountPaidMinor: Number(row.amount_paid_minor),
    amountRemainingMinor: Number(row.amount_remaining_minor ?? row.amount_minor),
    stripeInvoiceId: row.stripe_invoice_id, hostedInvoiceUrl: row.stripe_hosted_url,
    stripePdfUrl: row.stripe_pdf_url, sentAt: row.sent_at, adoptedAt: row.adopted_at, refreshFailed,
    ...(includePdfDate ? { pdfDate: (posting?.TransactionDate ?? row.sent_at ?? row.created_at)?.slice(0, 10) ?? null } : {}),
    ...(includeLines ? {
      ...(transaction?.work_list_id ? { workListId: transaction.work_list_id, workListRole: transaction.work_role } : {}),
      ...(transaction?.work_source_id ? { billingSourceId: transaction.work_source_id } : {}),
      ...(linkedInvoices?.length ? { linkedInvoices } : {}),
      ...(invoicedWork?.length ? { invoicedWork } : {}),
      hasReconciledLines: Boolean(Number(transaction?.has_reconciled_lines)),
      postingDate: transaction?.TransactionDate ?? null,
      postingTransactionId: posting ? Number(posting.transaction_id) : null,
      payments,
      ...(row.advance_source_line_item_id ? { appliedAdvance: await readAppliedAdvance(db, row) } : {}),
      ...(Number(row.advance_drawn_minor) > 0 ? { advanceDrawnMinor: Number(row.advance_drawn_minor) } : {}),
      lines: lines.map((line) => invoiceLineObject(line, canFundAdvance)),
    } : {}),
  };
}

function invoiceLineObject(line, canFundAdvance = false) {
  return {
    id: line.invoice_line_id, sourceRef: `accounting://invoice-lines/${line.invoice_line_id}`,
    position: line.position, description: line.description, amountMinor: Number(line.amount_minor),
    accountId: Number(line.account_id), receiptRef: line.receipt_ref,
    ...(line.work_status ? { workStatus: line.work_status } : {}),
    ...(line.bill_id ? { billedOn: { id: line.bill_id, number: Number(line.bill_number), status: line.bill_status } } : {}),
    ...(line.invoice_quantity_millionths != null ? {
      quantityMillionths: Number(line.invoice_quantity_millionths), unitPriceMinor: Number(line.invoice_unit_price_minor),
    } : {}),
    ...(canFundAdvance && availableInvoiceAdvance(line) > 0 ? { availableAdvanceMinor: availableInvoiceAdvance(line) } : {}),
  };
}

async function projectInvoicedWork(db, row, projectId) {
  const [bills] = await db.execute(`SELECT i.* FROM accounting_invoices i
    JOIN transactions t ON t.transaction_id = i.ledger_transaction_id AND t.owner_person_id = i.owner_person_id
    WHERE t.project_id = ? AND i.owner_person_id = ?
      AND (${invoiceWorkTagSql(workMovedTag, "t")} = '1' OR ${invoiceWorkTagSql(workRoleTag, "t")} = 'bill')
    ORDER BY i.invoice_number`, [projectId, row.owner_person_id]);
  const work = [];
  for (const bill of bills) {
    const lines = await readInvoiceLines(db, bill, { transaction_id: bill.ledger_transaction_id });
    for (const line of lines) {
      if (bill.advance_source_line_item_id && line.source_id === bill.invoice_id) continue;
      work.push(invoiceLineObject({ ...line, bill_id: bill.invoice_id, bill_number: bill.invoice_number, bill_status: bill.invoice_status }));
    }
  }
  return work;
}

async function relatedInvoices(db, row, projectId) {
  const [rows] = await db.execute(`SELECT i.invoice_id, i.invoice_number, i.invoice_status, i.amount_minor,
    i.amount_paid_minor, i.amount_remaining_minor, transactions.TransactionState,
    COALESCE(${invoiceWorkTagSql(workRoleTag)}, IF(i.invoice_id = transactions.project_id AND i.invoice_status = 'draft', 'work', NULL)) AS work_role
    FROM transactions
    JOIN accounting_invoices i ON i.ledger_transaction_id = transactions.transaction_id AND i.owner_person_id = transactions.owner_person_id
    WHERE transactions.project_id = ? AND i.owner_person_id = ? AND i.invoice_id <> ? ORDER BY i.invoice_number`,
  [projectId, row.owner_person_id, row.invoice_id]);
  return rows.map((item) => ({
    id: item.invoice_id, number: Number(item.invoice_number), status: item.invoice_status, role: item.work_role,
    amountMinor: Number(item.amount_minor), paidMinor: Number(item.amount_paid_minor),
    outstandingMinor: item.invoice_status === "open" ? Number(item.amount_remaining_minor ?? item.amount_minor) : 0,
  }));
}

async function projectUnbilledAmounts(db, owner, projects) {
  if (!projects.length) return new Map();
  const [rows] = await db.execute(`SELECT t.project_id, i.currency, c.scale, SUM(li.amount_units) AS amount_units
    FROM transactions t
    JOIN accounting_invoices i ON i.ledger_transaction_id = t.transaction_id AND i.owner_person_id = t.owner_person_id
    JOIN line_items li ON li.transaction_id = t.transaction_id AND li.account_id <> i.receivable_account_id
    JOIN accounts a ON a.account_id = li.account_id AND a.owner_person_id = t.owner_person_id
    JOIN currencies c ON c.currency_id = a.account_currency_id
    LEFT JOIN accounting_invoices bill ON bill.owner_person_id = t.owner_person_id
      AND bill.invoice_id = ${invoiceLineTagSql(workBillTag)}
      AND bill.invoice_status IN ('open','paid','uncollectible')
    WHERE t.owner_person_id = ? AND t.project_id IN (${projects.map(() => "?").join(", ")})
      AND t.TransactionState = 'draft' AND i.invoice_status = 'draft' AND bill.invoice_id IS NULL
      AND (COALESCE(${invoiceWorkTagSql(workRoleTag, "t")}, IF(i.invoice_id = t.project_id, 'work', '')) IN ('work','bill')
        OR ${invoiceWorkTagSql(workMovedTag, "t")} = '1')
    GROUP BY t.project_id, i.currency, c.scale`, [owner, ...projects]);
  const totals = new Map();
  for (const row of rows) {
    const key = `${row.project_id}:${row.currency}`;
    const value = ledgerUnitsToInvoiceMinor(-BigInt(row.amount_units), row.currency, Number(row.scale));
    totals.set(key, (totals.get(key) ?? 0) + Number(value));
  }
  return totals;
}

function assertSnapshotEditable(transaction) {
  if (transaction?.work_role === "snapshot") {
    throw fail("This bill keeps the details captured from the selected lines.", "INVOICE_SNAPSHOT_LOCKED");
  }
}

function sendPending(row) {
  return Boolean(row.send_started_at && !row.sent_at && !row.adopted_at
    && ["draft", "open"].includes(row.invoice_status));
}

function editedDueDate(row, dueOn) {
  if (dueOn === undefined || dueOn === row.due_on) return row.due_on ?? null;
  if (sendPending(row)) {
    throw fail("The due date is locked while the invoice is being sent through Stripe.", "INVOICE_DUE_DATE_LOCKED");
  }
  return dueOn;
}

function assertCanSend(row) {
  if (row.send_review_required) {
    throw fail("Review the prior invoice delivery before sending.", "INVOICE_SEND_REVIEW_REQUIRED");
  }
  const freshDraft = row.invoice_status === "draft" && !row.stripe_invoice_id && !row.send_started_at;
  if (row.adopted_at || row.sent_at || (!freshDraft && !sendPending(row))) {
    throw fail("This invoice cannot be sent from its current state.", "INVOICE_ALREADY_ISSUED");
  }
  const started = row.send_started_at && Date.parse(row.send_started_at.replace(" ", "T") + "Z");
  if (started && Date.now() - started >= 23 * 3600000) {
    throw fail("Check this attempt in Stripe before sending again. Its automatic retry window expired.", "INVOICE_RETRY_EXPIRED");
  }
}

async function nextInvoiceNumber(db, owner) {
  const [[person]] = await db.execute("SELECT person_id FROM people2_people WHERE person_id = ? FOR UPDATE", [owner]);
  if (!person) throw fail("Accounting owner not found.", "INVOICE_OWNER_NOT_FOUND", 404);
  const [[last]] = await db.execute(`SELECT invoice_number FROM accounting_invoices
    WHERE owner_person_id = ? ORDER BY invoice_number DESC LIMIT 1 FOR UPDATE`, [owner]);
  const next = Number(last?.invoice_number ?? 0) + 1;
  if (!Number.isSafeInteger(next)) throw fail("The invoice number sequence is exhausted.", "INVOICE_NUMBER_LIMIT");
  return next;
}

async function resolveInvoiceAccounts(db, owner, currency, receivableId, lineAccountIds, retainedArchivedIds = []) {
  const ids = [...new Set([receivableId, ...lineAccountIds].filter((id) => id != null))];
  const [accounts] = await db.execute(`SELECT a.account_id, a.AccountType AS type, a.AccountName AS name,
    a.is_suspense, a.account_currency_id, c.scale, a.archived_at
    FROM accounts a JOIN currencies c ON c.currency_id = a.account_currency_id
    WHERE a.owner_person_id = ? AND a.is_placeholder = 0
      AND (a.archived_at IS NULL${retainedArchivedIds.length ? ` OR a.account_id IN (${retainedArchivedIds.map(() => "?").join(",")})` : ""})
      AND c.CurrencyAbbreviation = ? AND c.currency_type = 'iso_4217'
      AND (a.is_suspense = 1 OR a.AccountName = 'Accounts Receivable'${ids.length ? ` OR a.account_id IN (${ids.map(() => "?").join(",")})` : ""})
    ORDER BY a.account_id FOR UPDATE`, [owner, ...retainedArchivedIds, currency, ...ids]);
  const byId = new Map(accounts.map((account) => [Number(account.account_id), account]));
  const isReceivable = (account) => account?.type === "asset" && !Number(account.is_suspense);
  const named = accounts.filter((account) => !account.archived_at && isReceivable(account) && account.name.toLowerCase() === "accounts receivable");
  const receivable = receivableId != null ? byId.get(Number(receivableId)) : named.length === 1 ? named[0] : null;
  if (!isReceivable(receivable)) {
    throw fail(`Choose an active ${currency} asset account for Accounts Receivable, or create one named Accounts Receivable.`,
      "INVOICE_RECEIVABLE_ACCOUNT_REQUIRED", 400);
  }
  const suspense = accounts.filter((account) => !account.archived_at && Number(account.is_suspense)
    && account.account_currency_id === receivable.account_currency_id);
  const lineIds = lineAccountIds.map((id, index) => {
    const account = id != null ? byId.get(Number(id)) : suspense.length === 1 ? suspense[0] : null;
    if (!account || account.account_currency_id !== receivable.account_currency_id || account.account_id === receivable.account_id) {
      throw fail(`Choose a different active ${currency} account for invoice line ${index + 1}, or designate a suspense account.`,
        "INVOICE_LINE_ACCOUNT_REQUIRED", 400);
    }
    return Number(account.account_id);
  });
  return { receivableId: Number(receivable.account_id), lineIds,
    currencyId: Number(receivable.account_currency_id), scale: Number(receivable.scale) };
}

async function invoicePosting(db, row, lock = false) {
  const transaction = await invoiceTransaction(db, row, lock);
  return transaction?.TransactionState === "posted" ? transaction : null;
}

async function reclassifyInvoicePosting(db, owner, posting, assignments) {
  const transactionId = posting.transaction_id;
  for (const { line, accountId } of assignments) {
    if (line.reconciliation_state === "reconciled") {
      throw fail("A reconciled ledger line cannot move to another account.", "RECONCILED_LINE_IMMUTABLE");
    }
    await db.execute("UPDATE line_items SET account_id = ? WHERE line_item_id = ? AND transaction_id = ?",
      [accountId, line.line_item_id, transactionId]);
  }
  await validateTransaction(db, Number(transactionId), owner, { lock: true });
  await db.execute("UPDATE transactions SET UpdatedAt = CURRENT_TIMESTAMP() WHERE transaction_id = ? AND owner_person_id = ?",
    [transactionId, owner]);
}

async function reclassifyInvoiceReceivable(db, row, posting, accountId, scale) {
  const [charges] = await db.execute(`SELECT line_item_id, amount_units, reconciliation_state
    FROM line_items WHERE transaction_id = ? AND account_id = ? FOR UPDATE`,
  [posting.transaction_id, row.receivable_account_id]);
  const [charge] = charges;
  if (charges.length !== 1 || BigInt(charge.amount_units) !== invoiceMinorToLedgerUnits(row.amount_minor, row.currency, scale)) {
    throw fail("The posted receivable does not match the invoice total.", "INVOICE_POSTING_LINE_MISMATCH");
  }
  const [credits] = await db.execute(`SELECT li.line_item_id, li.transaction_id, li.account_id,
      li.amount_units, li.reconciliation_state, t.TransactionState,
      EXISTS (SELECT 1 FROM line_items deposit WHERE deposit.transaction_id = li.transaction_id
        AND deposit.account_id = ? AND deposit.amount_units > 0) AS target_is_receiving_account
    FROM line_items li JOIN transactions t USING (transaction_id)
    WHERE t.owner_person_id = ? AND EXISTS (
      SELECT 1 FROM accounting_invoice_payments p WHERE p.invoice_id = ? AND p.line_item_id = li.line_item_id)
    ORDER BY li.line_item_id FOR UPDATE`, [accountId, row.owner_person_id, row.invoice_id]);
  const moves = new Map([[posting.transaction_id, [{ line: charge, accountId }]]]);
  for (const credit of credits) {
    const [allocations] = await db.execute(`SELECT invoice_id, amount_minor FROM accounting_invoice_payments
      WHERE line_item_id = ? FOR UPDATE`, [credit.line_item_id]);
    const allocated = allocations.reduce((sum, payment) => sum + BigInt(payment.amount_minor), 0n);
    if (credit.TransactionState !== "posted" || Number(credit.account_id) !== Number(row.receivable_account_id)
      || allocations.some((payment) => payment.invoice_id !== row.invoice_id)
      || invoiceMinorToLedgerUnits(allocated, row.currency, scale) !== -BigInt(credit.amount_units)) {
      throw fail("This invoice uses a shared or partly allocated payment credit. Reassign the payment before changing A/R.",
        "INVOICE_RECEIVABLE_PAYMENT_CONFLICT");
    }
    if (Number(credit.target_is_receiving_account)) {
      throw fail("Choose an A/R account different from the account that received the payment.", "INVOICE_RECEIVABLE_PAYMENT_CONFLICT");
    }
    const assignments = moves.get(credit.transaction_id) ?? [];
    assignments.push({ line: credit, accountId });
    moves.set(credit.transaction_id, assignments);
  }
  return moves;
}

async function withInvoiceLock(pool, id, work) {
  const db = await pool.getConnection();
  const key = `accounting-invoice:${id}`;
  let acquired = false;
  try {
    const [[row]] = await db.execute("SELECT GET_LOCK(?, 0) AS acquired", [key]);
    acquired = Number(row.acquired) === 1;
    if (!acquired) throw fail("This invoice is being updated. Check its current status shortly.", "INVOICE_BUSY");
    return await work(db);
  } finally {
    try { if (acquired) await db.execute("SELECT RELEASE_LOCK(?)", [key]); }
    catch (error) { db.destroy(); throw error; }
    finally { db.release(); }
  }
}

function stripeDate(date, endOfDay = false) {
  return Math.floor(Date.parse(`${date}T${endOfDay ? "23:59:59" : "00:00:00"}Z`) / 1000);
}

export function createInvoiceService(pool, {
  env = process.env,
  stripeFactory = (key) => new Stripe(key, { timeout: 20000, maxNetworkRetries: 1 }),
  postTransaction = createTransaction,
} = {}) {
  const secret = env.ACCOUNTING_STRIPE_STATE_SECRET;
  const browserDigest = (key) => createHash("sha256").update(stripeBrowserKey.parse(key)).digest("hex");
  function stripe() {
    if (!env.STRIPE_SECRET_KEY || !secret || secret.length < 32) {
      throw fail("Configure Stripe and the Accounting Stripe state secret first.", "STRIPE_NOT_CONFIGURED");
    }
    return stripeFactory(env.STRIPE_SECRET_KEY);
  }

  async function account(owner, db = pool) {
    const [[row]] = await db.execute(
      "SELECT stripe_account_id FROM accounting_stripe_accounts WHERE owner_person_id = ?", [owner],
    );
    if (!row) throw fail("Connect the existing Stripe account first.", "STRIPE_NOT_CONNECTED");
    return row.stripe_account_id;
  }

  async function sync(db, owner, id, remote, { sent = false, postFinalized = false } = {}) {
    const appStatus = invoiceStatus.safeParse(remote.status);
    const finalizedAt = remote.status_transitions?.finalized_at;
    if (postFinalized && remote.metadata?.accounting_invoice_id === id && remote.metadata?.accounting_ledger_posting === "1"
      && finalizedAt && ["open", "paid", "uncollectible"].includes(remote.status)) {
      const row = await getRow(db, owner, id, true);
      const ownsPosting = row.send_started_at && !row.adopted_at && row.stripe_invoice_id === remote.id;
      const transaction = ownsPosting ? await invoiceTransaction(db, row, true) : null;
      if (ownsPosting && transaction?.TransactionState !== "posted") {
        if (remote.currency?.toUpperCase() !== row.currency || Number(remote.total) !== Number(row.amount_minor)) {
          throw fail("Stripe’s finalized currency or total differs from the saved invoice.", "INVOICE_STRIPE_POSTING_MISMATCH");
        }
        await postInvoiceLedger(db, row, transaction?.TransactionDate ?? new Date(finalizedAt * 1000).toISOString().slice(0, 10));
      }
    }
    await db.execute(`UPDATE accounting_invoices SET stripe_status = ?, amount_paid_minor = ?,
      amount_remaining_minor = ?, stripe_hosted_url = ?, stripe_pdf_url = ?,
      sent_at = IF(?, COALESCE(sent_at, UTC_TIMESTAMP(6)), sent_at),
      invoice_status = COALESCE(?, invoice_status)
      WHERE owner_person_id = ? AND invoice_id = ?`,
    [remote.status ?? null, remote.amount_paid, remote.amount_remaining, remote.hosted_invoice_url ?? null,
      remote.invoice_pdf ?? null, sent, appStatus.success ? appStatus.data : null, owner, id]);
    return getRow(db, owner, id);
  }

  async function refresh(owner, id, { postFinalized = false } = {}) {
    return withInvoiceLock(pool, id, async (db) => {
      const row = await getRow(db, owner, id);
      if (!row.stripe_invoice_id) return invoiceObject(db, row);
      const remote = await stripe().invoices.retrieve(row.stripe_invoice_id, {}, { stripeAccount: row.stripe_account_id });
      const updated = await withConnectionTransaction(db, () => sync(db, owner, id, remote, { postFinalized }));
      return invoiceObject(db, updated);
    });
  }

  async function issue(owner, id, input) {
    const data = invoiceIssueWithDeposit.parse(input);
    const payment = data.deposit ? invoicePaymentInput.parse({ ...data.deposit, method: "deposit", revision: data.revision }) : null;
    return withPoolTransaction(pool, async (db) => {
      const row = await getRow(db, owner, id, true);
      if (["open", "paid"].includes(row.invoice_status) && !row.stripe_invoice_id) {
        const posting = await invoicePosting(db, row);
        const applied = await readAppliedAdvance(db, row);
        const sameAdvance = !applied && !data.advance || Boolean(applied && data.advance
          && applied.sourceInvoiceId === data.advance.source_invoice_id
          && applied.sourceInvoiceLineId === data.advance.source_invoice_line_id
          && applied.amountMinor === data.advance.amount_minor);
        if (posting?.TransactionDate === data.issue_date && sameAdvance) {
          if (payment) {
            const replay = await paymentReplay(db, row, payment, paymentRequestHash(payment));
            if (replay) return replay.invoice;
          } else if (row.invoice_status === "open" || applied) {
            return invoiceObject(db, row);
          }
        }
      }
      if (row.revision !== data.revision) throw fail("The invoice changed. Reopen it before issuing.", "INVOICE_REVISION_CONFLICT");
      if (row.invoice_status !== "draft" || row.stripe_invoice_id || row.send_started_at || row.send_review_required) {
        throw fail("Only a saved draft can be issued.", "INVOICE_ALREADY_ISSUED");
      }
      if (!row.payer_name) throw fail("Set a payer name before issuing the invoice.", "INVOICE_INCOMPLETE", 400);
      if (data.advance) {
        const { source_invoice_id, source_invoice_line_id, amount_minor } = data.advance;
        if (source_invoice_id === id) throw fail("Choose a different invoice for the advance.", "INVOICE_ADVANCE_UNAVAILABLE");
        const source = await getRow(db, owner, source_invoice_id, true);
        if (!isPaidAdvanceSource(source) || source.currency !== row.currency || !sameInvoicePayer(source, row)) {
          throw fail("Choose a paid advance invoice for this customer in the same currency.", "INVOICE_ADVANCE_UNAVAILABLE");
        }
        const sourcePosting = await invoiceTransaction(db, source, true);
        if (sourcePosting?.TransactionState !== "posted" || sourcePosting.TransactionDate > data.issue_date) {
          throw fail("Post the work invoice on or after the original advance invoice’s posting date.", "INVOICE_ADVANCE_DATE_INVALID");
        }
        const sourceLines = await readInvoiceLines(db, source, sourcePosting, true);
        const sourceLine = sourceLines.find((line) => line.invoice_line_id === source_invoice_line_id);
        if (!sourceLine || !hasAdvanceSourceLines(source, sourceLines) || amount_minor > availableInvoiceAdvance(sourceLine)) {
          throw fail("The advance has insufficient available credit. Select it again to see its current balance.", "INVOICE_ADVANCE_UNAVAILABLE");
        }
        const transaction = await invoiceTransaction(db, row, true);
        if (sourcePosting.work_role === "advance" && sourcePosting.work_list_id !== transaction?.work_list_id) {
          throw fail("Choose an advance linked to this invoice.", "INVOICE_ADVANCE_UNAVAILABLE");
        }
        const lines = await readInvoiceLines(db, row, transaction, true);
        const includesWork = lines.some((line) => line.account_type === "income"
          && !Number(line.is_suspense) && Number(line.amount_minor) > 0);
        const includesAdvance = lines.some((line) => String(line.account_id) === String(sourceLine.account_id)
          || (line.account_type === "liability" && Number(line.amount_minor) < 0));
        if (!includesWork || includesAdvance) {
          throw fail("Include a completed work line assigned to income and apply the advance separately.", "INVOICE_ADVANCE_WORK_LINES_INVALID", 400);
        }
        if (BigInt(amount_minor) > BigInt(row.amount_minor)) {
          throw fail("The advance applied cannot exceed the work invoice total.", "INVOICE_ADVANCE_EXCEEDS_TOTAL", 400);
        }
        await assertInvoiceLinesUnreconciled(db, transaction, true);
        const remaining = BigInt(row.amount_minor) - BigInt(amount_minor);
        await setInvoiceAdvancePosting(db, { ...row, advance_amount_minor: amount_minor }, sourceLine, remaining, source.invoice_number);
        await postInvoiceLedger(db, { ...row, amount_minor: remaining }, data.issue_date, { fullyCovered: remaining === 0n });
        await db.execute(`UPDATE accounting_invoices SET invoice_status = ?, amount_minor = ?, amount_remaining_minor = ?,
          advance_source_line_item_id = ?, advance_amount_minor = ?, revision = ?
          WHERE owner_person_id = ? AND invoice_id = ?`, [remaining === 0n ? "paid" : "open", String(remaining),
          String(remaining), sourceLine.line_item_id, amount_minor, randomUUID(), owner, id]);
        await db.execute(`UPDATE accounting_invoices SET advance_drawn_minor = advance_drawn_minor + ?, revision = ?
          WHERE owner_person_id = ? AND invoice_id = ?`, [amount_minor, randomUUID(), owner, source_invoice_id]);
        return invoiceObject(db, await getRow(db, owner, id));
      }
      await postInvoiceLedger(db, row, data.issue_date);
      await db.execute(`UPDATE accounting_invoices SET invoice_status = 'open', amount_remaining_minor = amount_minor, revision = ?
        WHERE owner_person_id = ? AND invoice_id = ?`, [payment ? row.revision : randomUUID(), owner, id]);
      if (payment) return (await applyPaymentInTransaction(db, owner, id, payment)).invoice;
      return invoiceObject(db, await getRow(db, owner, id));
    });
  }

  async function advanceOptions(owner, id, sourceNumber) {
    const row = await getRow(pool, owner, id);
    if (row.invoice_status !== "draft" || row.stripe_invoice_id || row.send_started_at || row.send_review_required) {
      throw fail("Choose an advance on a saved work invoice draft.", "INVOICE_ADVANCE_UNAVAILABLE");
    }
    return findInvoiceAdvances(pool, row, sourceNumber);
  }

  async function returnToDraft(owner, id, input) {
    const { revision } = z.object({ revision: z.uuid() }).parse(input);
    return withPoolTransaction(pool, async (db) => {
      const row = await getRow(db, owner, id, true);
      if (row.revision !== revision) {
        throw fail("The invoice changed. Reopen it before returning it to draft.", "INVOICE_REVISION_CONFLICT");
      }
      if (!(row.invoice_status === "open" || (row.invoice_status === "paid" && row.advance_source_line_item_id))
        || row.stripe_invoice_id || row.send_started_at
        || row.sent_at || row.adopted_at || row.send_review_required) {
        throw fail("Only a locally posted invoice can return to draft.", "INVOICE_RETURN_TO_DRAFT_LOCKED");
      }
      const advance = await readAppliedAdvance(db, row);
      if (advance) await getRow(db, owner, advance.sourceInvoiceId, true);
      const posting = await invoicePosting(db, row, true);
      if (!posting) throw fail("The invoice has no posted ledger transaction.", "INVOICE_RETURN_TO_DRAFT_LOCKED");
      if (["bill", "snapshot"].includes(posting.work_role)) throw fail("The bill retains its posted work.", "INVOICE_RETURN_TO_DRAFT_LOCKED");
      const [[payment]] = await db.execute(`SELECT payment_id FROM accounting_invoice_payments
        WHERE invoice_id = ? LIMIT 1 FOR UPDATE`, [id]);
      if (payment || Number(row.amount_paid_minor) !== 0) {
        throw fail("An invoice with applied payments cannot return to draft.", "INVOICE_RETURN_TO_DRAFT_PAID");
      }
      await assertInvoiceLinesUnreconciled(db, posting, true);
      if (advance) {
        const lines = await readInvoiceLines(db, row, posting, true);
        const advanceLine = lines.find((line) => line.source_id === id);
        if (!advanceLine) throw new Error("Invoice advance posting is missing.");
        const gross = BigInt(row.amount_minor) + BigInt(row.advance_amount_minor);
        await db.execute(`UPDATE accounting_invoices SET advance_drawn_minor = advance_drawn_minor - ?, revision = ?
          WHERE owner_person_id = ? AND invoice_id = ?`, [row.advance_amount_minor, randomUUID(), owner, advance.sourceInvoiceId]);
        await setInvoiceAdvancePosting(db, row, advanceLine, gross);
        await validateTransaction(db, Number(posting.transaction_id), owner, { lock: true });
        await db.execute(`UPDATE accounting_invoices SET advance_source_line_item_id = NULL, advance_amount_minor = 0, amount_minor = ?
          WHERE owner_person_id = ? AND invoice_id = ?`, [String(gross), owner, id]);
      }
      await db.execute(`UPDATE transactions SET TransactionState = 'draft', UpdatedAt = CURRENT_TIMESTAMP()
        WHERE transaction_id = ? AND owner_person_id = ?`, [posting.transaction_id, owner]);
      await db.execute(`UPDATE accounting_invoices SET invoice_status = 'draft', amount_remaining_minor = NULL, revision = ?
        WHERE owner_person_id = ? AND invoice_id = ?`, [randomUUID(), owner, id]);
      return invoiceObject(db, await getRow(db, owner, id));
    });
  }

  async function requirePayableInvoice(db, row) {
    if (row.stripe_invoice_id) throw fail("Manage payments for this hosted invoice in Stripe.", "INVOICE_STRIPE_PAYMENT_MANAGED");
    if (row.invoice_status !== "open" || !await invoicePosting(db, row)) {
      throw fail("Issue the invoice before applying payments.", "INVOICE_NOT_PAYABLE");
    }
  }

  async function paymentCredits(owner, id, text, transactionId) {
    const row = await getRow(pool, owner, id);
    await requirePayableInvoice(pool, row);
    return findInvoicePaymentCredits(pool, row, await paymentReceivable(pool, row), text, transactionId);
  }

  async function paymentDeposit(owner, id, lineItemId) {
    const row = await getRow(pool, owner, id);
    if (row.invoice_status === "draft" && !row.stripe_invoice_id && !row.send_started_at && !row.send_review_required
      && row.payer_name && Number(row.amount_minor) > 0) {
      const transaction = await invoiceTransaction(pool, row);
      if (transaction?.TransactionState !== "draft" || transaction.work_role === "work" || Number(transaction.has_reconciled_lines)) {
        throw fail("Choose a saved invoice draft to apply an existing deposit before posting.", "INVOICE_NOT_PAYABLE");
      }
    } else {
      await requirePayableInvoice(pool, row);
    }
    return previewInvoiceDeposit(pool, row, await paymentReceivable(pool, row), lineItemId);
  }

  const paymentRequestHash = (data) => createHash("sha256").update(JSON.stringify(data)).digest();

  async function paymentReplay(db, row, data, requestHash) {
    const [[existing]] = await db.execute(`SELECT request_sha256 FROM accounting_invoice_payments
      WHERE invoice_id = ? AND payment_id = ?`, [row.invoice_id, data.request_id]);
    if (existing) {
      if (!requestHash.equals(existing.request_sha256)) {
        throw fail("This payment request was already used with different details.", "INVOICE_PAYMENT_REQUEST_CONFLICT");
      }
      const invoice = await invoiceObject(db, row);
      return { invoice, payment: invoice.payments.find(({ id: paymentId }) => paymentId === data.request_id), idempotentReplay: true };
    }
    return null;
  }

  async function applyPaymentInTransaction(db, owner, id, input) {
    const data = invoicePaymentInput.parse(input);
    const requestHash = paymentRequestHash(data);
    const row = await getRow(db, owner, id, true);
    const replay = await paymentReplay(db, row, data, requestHash);
    if (replay) return replay;
    if (row.revision !== data.revision) throw fail("The invoice changed. Reopen it before applying a payment.", "INVOICE_REVISION_CONFLICT");
    await requirePayableInvoice(db, row);
    const amount = BigInt(data.amount_minor);
    const paid = BigInt(row.amount_paid_minor);
    const remaining = BigInt(row.amount_remaining_minor ?? row.amount_minor);
    if (amount > remaining) throw fail("The payment exceeds the invoice’s outstanding balance.", "INVOICE_PAYMENT_EXCEEDS_BALANCE", 400);
    const ar = await paymentReceivable(db, row, true);
    const units = invoiceMinorToLedgerUnits(amount, row.currency, ar.scale);
    const { lineItemId } = data.method === "record"
      ? await recordInvoicePayment(db, row, ar, data, units, postTransaction)
      : data.method === "deposit" ? await linkInvoiceDeposit(db, row, ar, data, units)
        : await linkInvoicePayment(db, row, ar, data, units);
    await db.execute(`INSERT INTO accounting_invoice_payments (payment_id, invoice_id, line_item_id, amount_minor, request_sha256)
      VALUES (?, ?, ?, ?, ?)`, [data.request_id, id, lineItemId, data.amount_minor, requestHash]);
    await db.execute(`UPDATE accounting_invoices SET amount_paid_minor = ?, amount_remaining_minor = ?, invoice_status = ?, revision = ?
      WHERE owner_person_id = ? AND invoice_id = ?`, [String(paid + amount), String(remaining - amount),
      amount === remaining ? "paid" : "open", randomUUID(), owner, id]);
    const invoice = await invoiceObject(db, await getRow(db, owner, id));
    return { invoice, payment: invoice.payments.find((payment) => payment.id === data.request_id), idempotentReplay: false };
  }

  async function applyPayment(owner, id, input) {
    return withPoolTransaction(pool, (db) => applyPaymentInTransaction(db, owner, id, input));
  }

  async function unapplyPayment(owner, id, paymentId, input) {
    const { revision } = z.object({ revision: z.uuid() }).parse(input);
    return withPoolTransaction(pool, async (db) => {
      const row = await getRow(db, owner, id, true);
      if (row.revision !== revision) {
        throw fail("The invoice changed. Reopen it before unapplying the payment.", "INVOICE_REVISION_CONFLICT");
      }
      if (row.stripe_invoice_id) throw fail("Manage payments for this hosted invoice in Stripe.", "INVOICE_STRIPE_PAYMENT_MANAGED");
      if (!["open", "paid"].includes(row.invoice_status)) {
        throw fail("Only an open or paid invoice can unapply payments.", "INVOICE_PAYMENT_NOT_UNAPPLICABLE");
      }
      if (Number(row.advance_drawn_minor) > 0) assertAdvanceInvoiceEditable(row);
      const [removed] = await db.execute("DELETE FROM accounting_invoice_payments WHERE invoice_id = ? AND payment_id = ?",
        [id, paymentId]);
      if (removed.affectedRows !== 1) throw fail("Applied payment not found on this invoice.", "INVOICE_PAYMENT_NOT_FOUND", 404);
      const [[balance]] = await db.execute(`SELECT CAST(COALESCE(SUM(amount_minor), 0) AS CHAR) AS paid
        FROM accounting_invoice_payments WHERE invoice_id = ?`, [id]);
      const paid = BigInt(balance.paid);
      const outstanding = BigInt(row.amount_minor) - paid;
      const remaining = outstanding > 0n ? outstanding : 0n;
      await db.execute(`UPDATE accounting_invoices SET amount_paid_minor = ?, amount_remaining_minor = ?, invoice_status = ?, revision = ?
        WHERE owner_person_id = ? AND invoice_id = ?`,
      [String(paid), String(remaining), remaining === 0n ? "paid" : "open", randomUUID(), owner, id]);
      return invoiceObject(db, await getRow(db, owner, id));
    });
  }

  async function saveDraftInTransaction(db, owner, input, { id = randomUUID(), revision = null, projectId } = {}) {
    const data = invoiceEditorDraft.parse(input);
    validateLinePricing(data.lines);
    const total = data.lines.reduce((sum, line) => sum + line.amount_minor, 0);
    if (total > 99999999) throw fail("The invoice total exceeds the supported limit.", "INVOICE_AMOUNT_LIMIT", 400);
    const values = [data.payer_name ?? null, data.payer_email ?? null, data.description ?? null,
      data.currency, data.due_on ?? null, data.payment_methods, total, randomUUID()];
    let accounts;
    let existing = [];
    if (revision == null) {
      const invoiceNumber = await nextInvoiceNumber(db, owner);
      await validateInvoiceReceiptRefs(db, owner, data.lines.map((line) => line.receipt_ref));
      accounts = await resolveInvoiceAccounts(db, owner, data.currency, data.receivable_account_id,
        data.lines.map((line) => line.account_id));
      await db.execute(`INSERT INTO accounting_invoices (payer_name, payer_email, description,
        currency, due_on, payment_methods, amount_minor, revision, owner_person_id, invoice_id, invoice_number, receivable_account_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [...values, owner, id, invoiceNumber, accounts.receivableId]);
    } else {
      const row = await getRow(db, owner, id, true);
      if (row.revision !== revision || row.invoice_status !== "draft" || row.stripe_invoice_id
        || row.send_started_at || row.send_review_required) {
        throw fail("The draft changed or sending has started. Read the current invoice.", "INVOICE_REVISION_CONFLICT");
      }
      requireInvoiceCurrency(row, data.currency);
      await validateInvoiceReceiptRefs(db, owner, data.lines.map((line) => line.receipt_ref));
      const transaction = await invoiceTransaction(db, row, true);
      assertSnapshotEditable(transaction);
      existing = await readInvoiceLines(db, row, transaction, true);
      if (data.lines.length < existing.length) {
        throw fail("Keep the existing lines in their original positions.", "INVOICE_LINE_REMOVAL_UNSUPPORTED", 400);
      }
      accounts = await resolveInvoiceAccounts(db, owner, data.currency,
        data.receivable_account_id ?? row.receivable_account_id,
        data.lines.map((line, index) => line.account_id ?? existing[index]?.account_id));
      await db.execute(`UPDATE accounting_invoices SET payer_name = ?, payer_email = ?, description = ?,
        currency = ?, due_on = ?, payment_methods = ?, amount_minor = ?, revision = ?, amount_remaining_minor = NULL,
        receivable_account_id = ? WHERE owner_person_id = ? AND invoice_id = ?`, [...values, accounts.receivableId, owner, id]);
    }
    await saveInvoiceLedgerDraft(db, await getRow(db, owner, id), accounts, data.lines, existing, data.posting_date, projectId);
    return invoiceObject(db, await getRow(db, owner, id));
  }

  async function saveDraft(owner, input, options) {
    return withPoolTransaction(pool, (db) => saveDraftInTransaction(db, owner, input, options));
  }

  async function saveEditsInTransaction(db, owner, id, input) {
    const data = invoiceEdit.parse(input);
    validateLinePricing(data.lines);
    const exactTotal = data.lines.reduce((sum, line) => sum + BigInt(line.amount_minor), 0n);
    if (exactTotal < 0n || exactTotal > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw fail("The invoice total must be nonnegative and within the supported range.", "INVOICE_AMOUNT_LIMIT", 400);
    }
    const total = Number(exactTotal);
    const row = await getRow(db, owner, id, true);
    if (row.revision !== data.revision) {
      throw fail("The invoice changed. Reopen it before editing.", "INVOICE_REVISION_CONFLICT");
    }
    requireInvoiceCurrency(row, data.currency);
    assertAdvanceInvoiceEditable(row);
    const transaction = await invoiceTransaction(db, row, true);
    assertSnapshotEditable(transaction);
    if (transaction?.work_role === "bill" && transaction.TransactionState === "posted") {
      throw fail("The billing batch preserves its selected work. Add new lines through the original invoice.", "INVOICE_BILLING_BATCH_LOCKED");
    }
    const posted = transaction?.TransactionState === "posted";
    if (!data.lines.length && (transaction?.work_role !== "work" || transaction.TransactionState !== "draft")) {
      throw fail("An invoice needs at least one line.", "INVOICE_LINES_INVALID", 400);
    }
    if (transaction) await assertInvoiceLinesUnreconciled(db, transaction, true);
    if (sendPending(row) && !posted) {
      throw fail("Resolve the pending Stripe send before editing its unposted ledger draft.", "INVOICE_SEND_UNCONFIRMED");
    }
    const lines = await readInvoiceLines(db, row, transaction, true);
    const known = new Map(lines.map((line) => [line.invoice_line_id, line]));
    const ids = data.lines.flatMap((line) => line.id ? [line.id] : []);
    if (new Set(ids).size !== ids.length || ids.some((lineId) => !known.has(lineId))) {
      throw fail("Use distinct line IDs from this invoice.", "INVOICE_LINES_INVALID", 400);
    }
    const retained = new Set(ids);
    const removed = lines.filter((line) => !retained.has(line.invoice_line_id));
    if (removed.some((line) => line.bill_id && line.bill_status !== "void")) {
      throw fail("Keep lines linked to an active bill.", "INVOICE_BILLED_LINE_LOCKED");
    }
    const existing = data.lines.map((line) => known.get(line.id));
    await validateInvoiceReceiptRefs(db, owner, data.lines.map((line) => line.receipt_ref));
    const paid = Number(row.amount_paid_minor);
    const receivableId = data.receivable_account_id === undefined
      ? Number(row.receivable_account_id) : data.receivable_account_id;
    const lineAccountIds = data.lines.map((line, index) =>
      line.account_id === undefined && existing[index]
        ? Number(existing[index].account_id) : line.account_id);
    const retainedArchivedIds = new Set();
    if (receivableId === Number(row.receivable_account_id)) retainedArchivedIds.add(receivableId);
    lineAccountIds.forEach((accountId, index) => {
      if (accountId === Number(existing[index]?.account_id)) retainedArchivedIds.add(accountId);
    });
    // A retained archived account stays valid only on its original line.
    if (receivableId !== Number(row.receivable_account_id)) retainedArchivedIds.delete(receivableId);
    lineAccountIds.forEach((accountId, index) => {
      if (accountId !== Number(existing[index]?.account_id)) retainedArchivedIds.delete(accountId);
    });
    const accounts = await resolveInvoiceAccounts(db, owner, data.currency, receivableId, lineAccountIds, [...retainedArchivedIds]);
    const movePayments = posted && !row.stripe_invoice_id && paid > 0
      && accounts.receivableId !== Number(row.receivable_account_id);
    const moves = movePayments ? await reclassifyInvoiceReceivable(db, row, transaction, accounts.receivableId, accounts.scale) : null;
    const localCharge = posted && !row.stripe_invoice_id && ["open", "paid"].includes(row.invoice_status);
    const remaining = localCharge ? Math.max(0, total - paid) : row.amount_remaining_minor;
    const status = localCharge ? (remaining === 0 ? "paid" : "open") : row.invoice_status;
    const edited = { ...row, payer_name: data.payer_name ?? null, description: data.description ?? null,
      currency: data.currency, amount_minor: total, receivable_account_id: accounts.receivableId };
    await saveInvoiceLedger(db, edited, accounts, data.lines, existing, data.posting_date, {
      transaction, previousReceivableId: row.receivable_account_id, removed,
    });
    for (const [transactionId, assignments] of moves ?? []) {
      if (transactionId !== transaction.transaction_id) {
        await reclassifyInvoicePosting(db, owner, { transaction_id: transactionId }, assignments);
      }
    }
    await db.execute(`UPDATE accounting_invoices SET payer_name = ?, payer_email = ?, description = ?,
      currency = ?, due_on = ?, payment_methods = ?, amount_minor = ?, revision = ?, amount_remaining_minor = ?,
      receivable_account_id = ?, invoice_status = ? WHERE owner_person_id = ? AND invoice_id = ?`,
    [edited.payer_name, data.payer_email ?? null, edited.description, data.currency, data.due_on ?? null, data.payment_methods,
      total, randomUUID(), remaining ?? null, accounts.receivableId, status, owner, id]);
    return invoiceObject(db, await getRow(db, owner, id));
  }

  async function saveEdits(owner, id, input) {
    return withInvoiceLock(pool, id, (db) => withConnectionTransaction(db,
      () => saveEditsInTransaction(db, owner, id, input)));
  }

  async function assignAccounts(owner, id, input) {
    const data = invoiceAccountEdits.parse(input);
    return withPoolTransaction(pool, async (db) => {
      const row = await getRow(db, owner, id, true);
      if (row.revision !== data.revision) throw fail("The invoice changed. Reopen it before editing.", "INVOICE_REVISION_CONFLICT");
      assertAdvanceInvoiceEditable(row);
      const transaction = await invoiceTransaction(db, row, true);
      assertSnapshotEditable(transaction);
      const posting = transaction?.TransactionState === "posted" ? transaction : null;
      const dueOn = editedDueDate(row, data.due_on);
      if (sendPending(row) && !posting) {
        throw fail("Accounts and descriptions are locked while the invoice is being issued through Stripe.", "INVOICE_POSTING_ACCOUNTS_LOCKED");
      }
      const dateChanged = data.posting_date != null && await updateInvoiceLedgerDate(db, row, transaction, data.posting_date);
      const targetReceivable = data.receivable_account_id ?? Number(row.receivable_account_id);
      const receivableChanged = targetReceivable !== Number(row.receivable_account_id);
      const lines = await readInvoiceLines(db, row, transaction, true);
      const changes = new Map((data.lines ?? []).map((line) => [line.invoice_line_id, line]));
      if (changes.size !== (data.lines?.length ?? 0) || [...changes.keys()].some((key) => !lines.some((line) => line.invoice_line_id === key))) {
        throw fail("Use distinct line IDs from this invoice.", "INVOICE_ACCOUNT_LINES_INVALID", 400);
      }
      const accountFor = (line) => changes.get(line.invoice_line_id)?.account_id ?? Number(line.account_id);
      const movedLines = lines.filter((line) => accountFor(line) !== Number(line.account_id));
      const editedDescriptions = lines.flatMap((line) => {
        const description = changes.get(line.invoice_line_id)?.description;
        return description != null && description !== line.description ? [{ line, description }] : [];
      });
      if (!dateChanged && dueOn === (row.due_on ?? null) && !receivableChanged
        && !movedLines.length && !editedDescriptions.length) return invoiceObject(db, row);
      if (receivableChanged && lines.some((line) => accountFor(line) === targetReceivable)) {
        throw fail("The A/R account must differ from every invoice billing account.", "INVOICE_LINE_ACCOUNT_REQUIRED", 400);
      }
      if (receivableChanged || movedLines.length) {
        const targetLines = posting ? movedLines : lines;
        const accounts = await resolveInvoiceAccounts(db, owner, row.currency,
          targetReceivable, targetLines.map(accountFor), receivableChanged ? [] : [targetReceivable]);
        if (posting) {
          const moves = receivableChanged
            ? await reclassifyInvoiceReceivable(db, row, posting, accounts.receivableId, accounts.scale)
            : new Map([[posting.transaction_id, []]]);
          moves.get(posting.transaction_id).push(...movedLines.map((line, index) => ({ line, accountId: accounts.lineIds[index] })));
          for (const [transactionId, linesToMove] of moves) {
            await reclassifyInvoicePosting(db, owner, { transaction_id: transactionId }, linesToMove);
          }
        } else if (lines.length) {
          await saveInvoiceLedgerDraft(db, { ...row, receivable_account_id: accounts.receivableId }, accounts, lines, lines);
        }
      }
      for (const { line, description } of editedDescriptions) {
        await db.execute("UPDATE line_items SET memo = ? WHERE line_item_id = ? AND transaction_id = ?",
          [description, line.line_item_id, transaction.transaction_id]);
      }
      if (editedDescriptions.length) {
        await db.execute("UPDATE transactions SET UpdatedAt = CURRENT_TIMESTAMP() WHERE transaction_id = ? AND owner_person_id = ?",
          [transaction.transaction_id, owner]);
      }
      await db.execute("UPDATE accounting_invoices SET receivable_account_id = ?, revision = ?, due_on = ? WHERE owner_person_id = ? AND invoice_id = ?",
        [targetReceivable, randomUUID(), dueOn, owner, id]);
      return invoiceObject(db, await getRow(db, owner, id));
    });
  }

  async function assignReceipts(owner, id, input) {
    const data = invoiceReceiptAssignments.parse(input);
    return withPoolTransaction(pool, async (db) => {
      const row = await getRow(db, owner, id, true);
      if (row.revision !== data.revision) throw fail("The invoice changed. Reopen it before attaching receipts.", "INVOICE_REVISION_CONFLICT");
      const transaction = await invoiceTransaction(db, row, true);
      assertSnapshotEditable(transaction);
      const lines = await readInvoiceLines(db, row, transaction, true);
      const ownIds = new Map(lines.map((line) => [line.invoice_line_id, line.line_item_id]));
      if (new Set(data.lines.map((line) => line.invoice_line_id)).size !== data.lines.length
        || data.lines.some((line) => !ownIds.has(line.invoice_line_id))) {
        throw fail("Use distinct line IDs from this invoice.", "INVOICE_RECEIPT_LINES_INVALID", 400);
      }
      await validateInvoiceReceiptRefs(db, owner, data.lines.map((line) => line.receipt_ref));
      for (const line of data.lines) {
        await db.execute("UPDATE line_items SET invoice_receipt_ref = ? WHERE transaction_id = ? AND line_item_id = ?",
          [line.receipt_ref, transaction.transaction_id, ownIds.get(line.invoice_line_id)]);
      }
      await db.execute("UPDATE accounting_invoices SET revision = ? WHERE owner_person_id = ? AND invoice_id = ?", [randomUUID(), owner, id]);
      return invoiceObject(db, await getRow(db, owner, id));
    });
  }

  async function changeDates(owner, id, input) {
    const data = invoiceDateEdit.parse(input);
    return withPoolTransaction(pool, async (db) => {
      const row = await getRow(db, owner, id, true);
      if (row.revision !== data.revision) {
        throw fail("The invoice changed. Reopen it before editing.", "INVOICE_REVISION_CONFLICT");
      }
      const transaction = await invoiceTransaction(db, row, true);
      assertSnapshotEditable(transaction);
      const dueOn = editedDueDate(row, data.due_on);
      if (data.posting_date != null) assertAdvanceInvoiceEditable(row);
      const postingChanged = data.posting_date != null
        && await updateInvoiceLedgerDate(db, row, transaction?.TransactionState === "posted" ? transaction : null, data.posting_date);
      if (postingChanged || dueOn !== (row.due_on ?? null)) {
        await db.execute("UPDATE accounting_invoices SET revision = ?, due_on = ? WHERE owner_person_id = ? AND invoice_id = ?",
          [randomUUID(), dueOn, owner, id]);
      }
      return invoiceObject(db, await getRow(db, owner, id));
    });
  }

  async function correctPaidPayer(owner, id, revision, input) {
    const payer = invoicePayer.required().extend(invoiceDates).strict().parse(input);
    return withPoolTransaction(pool, async (db) => {
      const row = await getRow(db, owner, id, true);
      if (row.revision !== revision) {
        throw fail("The invoice changed. Reopen it before editing the recipient.", "INVOICE_REVISION_CONFLICT");
      }
      if (row.stripe_invoice_id || row.invoice_status !== "paid") {
        throw fail("Recipient correction is available for locally paid invoices.", "INVOICE_PAYER_LOCKED");
      }
      assertSnapshotEditable(await invoiceTransaction(db, row, true));
      assertAdvanceInvoiceEditable(row);
      const dueOn = editedDueDate(row, payer.due_on);
      if (payer.posting_date != null) {
        await updateInvoiceLedgerDate(db, row, await invoicePosting(db, row, true), payer.posting_date);
      }
      await db.execute(`UPDATE accounting_invoices SET payer_name = ?, payer_email = ?, revision = ?, due_on = ?
        WHERE owner_person_id = ? AND invoice_id = ?`, [payer.payer_name, payer.payer_email, randomUUID(), dueOn, owner, id]);
      return invoiceObject(db, await getRow(db, owner, id));
    });
  }

  async function list(owner, { invoice_id, invoice_number, cursor, text, limit = 25 }) {
    if (invoice_number != null) {
      if (invoice_id || cursor || text) throw fail("Use the invoice number by itself.", "INVOICE_FILTER_CONFLICT", 400);
      const [[match]] = await pool.execute(`SELECT invoice_id FROM accounting_invoices
        WHERE owner_person_id = ? AND invoice_number = ?`, [owner, invoice_number]);
      if (!match) throw fail("Invoice not found.", "INVOICE_NOT_FOUND", 404);
      invoice_id = match.invoice_id;
    }
    if (invoice_id) {
      const row = await getRow(pool, owner, invoice_id);
      if (!row.stripe_invoice_id) return { objects: [await invoiceObject(pool, row)], nextCursor: null };
      try { return { objects: [await refresh(owner, invoice_id)], nextCursor: null }; }
      catch { return { objects: [await invoiceObject(pool, row, { refreshFailed: true })], nextCursor: null }; }
    }
    const [rows] = await pool.execute(`SELECT * FROM accounting_invoices WHERE owner_person_id = ?
      AND (? IS NULL OR invoice_number < (SELECT invoice_number FROM accounting_invoices WHERE owner_person_id = ? AND invoice_id = ?))
      AND (? IS NULL OR LOCATE(LOWER(?), LOWER(CONCAT_WS(' ', CONCAT('#', invoice_number), payer_name, payer_email, description, stripe_invoice_id))) > 0)
      ORDER BY invoice_number DESC LIMIT ?`, [owner, cursor ?? null, owner, cursor ?? null, text ?? null, text ?? null, limit + 1]);
    return {
      objects: await Promise.all(rows.slice(0, limit).map((row) => invoiceObject(pool, row, { includeLines: false }))),
      nextCursor: rows.length > limit ? rows[limit - 1].invoice_id : null,
    };
  }

  async function pastPayers(owner, { text, excludeInvoiceId } = {}) {
    const [rows] = await pool.execute(`SELECT TRIM(i.payer_name) AS payer_name, TRIM(i.payer_email) AS payer_email
      FROM accounting_invoices i
      JOIN (
        SELECT MAX(invoice_number) AS latest_invoice_number
        FROM accounting_invoices
        WHERE owner_person_id = ? AND (? IS NULL OR invoice_id <> ?)
          AND (NULLIF(TRIM(payer_name), '') IS NOT NULL OR NULLIF(TRIM(payer_email), '') IS NOT NULL)
          AND (? IS NULL OR LOCATE(LOWER(?), LOWER(COALESCE(payer_name, ''))) > 0
            OR LOCATE(LOWER(?), LOWER(COALESCE(payer_email, ''))) > 0)
        GROUP BY LOWER(TRIM(COALESCE(payer_name, ''))), LOWER(TRIM(COALESCE(payer_email, '')))
        ORDER BY latest_invoice_number DESC LIMIT 12
      ) recent ON recent.latest_invoice_number = i.invoice_number
      WHERE i.owner_person_id = ?
      ORDER BY i.invoice_number DESC`, [owner, excludeInvoiceId ?? null, excludeInvoiceId ?? null,
      text ?? null, text ?? null, text ?? null, owner]);
    return rows.map((row) => ({ name: row.payer_name || "", email: row.payer_email || "" }));
  }

  function listTable(owner, filters) {
    if (!filters.view) return readTable(pool, owner, filters);
    // Read project totals and invoice status from the same snapshot during posting.
    return withPoolTransaction(pool, (db) => readTable(db, owner, filters));
  }

  async function readTable(db, owner, { sort, direction, offset, postedFrom, postedThrough, invoiceNumber, customer, status, text, needsAttention, view }) {
    const balance = `CASE WHEN i.invoice_status = 'draft' OR
      (i.invoice_status = 'open' AND t.transaction_id IS NULL AND i.stripe_invoice_id IS NULL) THEN NULL
      WHEN i.invoice_status = 'open' THEN COALESCE(i.amount_remaining_minor, i.amount_minor)
      ELSE 0 END`;
    const sortColumn = {
      outstanding: balance,
      postingDate: "t.TransactionDate",
      invoiceNumber: "i.invoice_number",
      customer: "LOWER(COALESCE(NULLIF(i.payer_name, ''), NULLIF(i.payer_email, '')))",
      status: "CAST(i.invoice_status AS CHAR)",
    }[sort];
    const order = direction === "asc" ? "ASC" : "DESC";
    const orderBy = sort === "invoiceNumber" ? `i.invoice_number ${order}`
      : `(${sortColumn}) IS NULL, ${sortColumn} ${order}, i.invoice_number DESC`;
    const conditions = ["i.owner_person_id = ?"];
    const params = [owner];
    const workRole = invoiceWorkTagSql(workRoleTag, "i", "ledger_transaction_id");
    const isProjectLog = `(COALESCE(${workRole}, '') = 'work'
      OR (${workRole} IS NULL AND i.invoice_status = 'draft' AND i.stripe_invoice_id IS NULL))`;
    if (view === "project-logs") conditions.push(isProjectLog);
    if (view === "invoices") conditions.push(`NOT ${isProjectLog}`);
    function add(value, condition) {
      if (value == null) return;
      conditions.push(condition);
      params.push(value);
    }
    add(postedFrom, "t.TransactionDate >= ?");
    add(postedThrough, "t.TransactionDate <= ?");
    add(invoiceNumber, "i.invoice_number = ?");
    add(customer, "LOCATE(LOWER(?), LOWER(CONCAT_WS(' ', i.payer_name, i.payer_email))) > 0");
    add(status, "i.invoice_status = ?");
    if (needsAttention) conditions.push(`(i.invoice_status IN ('draft', 'open') OR i.send_review_required = 1)`);
    add(text, "LOCATE(LOWER(?), LOWER(CONCAT_WS(' ', CONCAT('#', i.invoice_number), i.payer_name, i.payer_email, i.description, i.stripe_invoice_id))) > 0");
    const limit = 25;
    const [rows] = await db.execute(`SELECT i.invoice_id, i.invoice_number, i.payer_name, i.payer_email,
      i.invoice_status, i.amount_minor, i.currency, i.receivable_account_id, i.stripe_invoice_id, i.description,
      (SELECT tx.project_id FROM transactions tx WHERE tx.transaction_id = i.ledger_transaction_id
        AND tx.owner_person_id = i.owner_person_id) AS work_list_id,
      ${isProjectLog} AS is_project_log,
      ${workRole} AS work_role,
      ${balance} AS outstanding_minor, t.TransactionDate AS posting_date
      FROM accounting_invoices i
      LEFT JOIN transactions t ON t.transaction_id = i.ledger_transaction_id
        AND t.owner_person_id = i.owner_person_id AND t.TransactionState = 'posted'
      WHERE ${conditions.join(" AND ")}
      ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
    [...params, limit + 1, offset]);
    const page = rows.slice(0, limit);
    const projectIds = [...new Set(page.filter((row) => row.is_project_log && row.work_list_id).map((row) => row.work_list_id))];
    const unbilled = view ? await projectUnbilledAmounts(db, owner, projectIds) : new Map();
    const splitsByInvoice = new Map(page.map(({ invoice_id }) => [invoice_id, []]));
    if (page.length && view !== "project-logs") {
      const [splits] = await db.execute(`SELECT i.invoice_id, i.currency, a.account_id, a.AccountName AS account_name,
        c.scale, SUM(li.amount_units) AS amount_units
        FROM accounting_invoices i
        JOIN transactions t ON t.transaction_id = i.ledger_transaction_id AND t.owner_person_id = i.owner_person_id
        JOIN line_items li ON li.transaction_id = t.transaction_id AND li.account_id <> i.receivable_account_id
        JOIN accounts a ON a.account_id = li.account_id AND a.owner_person_id = i.owner_person_id
        JOIN currencies c ON c.currency_id = a.account_currency_id
        WHERE i.owner_person_id = ? AND i.invoice_id IN (${page.map(() => "?").join(", ")})
        GROUP BY i.invoice_id, i.currency, a.account_id, a.AccountName, c.scale
        ORDER BY a.AccountName, a.account_id`, [owner, ...page.map(({ invoice_id }) => invoice_id)]);
      for (const split of splits) {
        splitsByInvoice.get(split.invoice_id).push({
          accountId: Number(split.account_id), accountName: split.account_name,
          amountMinor: ledgerUnitsToInvoiceMinor(-BigInt(split.amount_units), split.currency, Number(split.scale)),
        });
      }
    }
    return {
      objects: page.map((row) => ({
        id: row.invoice_id, invoiceNumber: Number(row.invoice_number), postingDate: row.posting_date,
        payerName: row.payer_name, payerEmail: row.payer_email, status: row.invoice_status,
        ...(view ? {
          description: row.description,
          unbilledMinor: row.is_project_log
            ? (row.work_list_id ? (unbilled.get(`${row.work_list_id}:${row.currency}`) ?? 0) : Number(row.amount_minor)) : null,
        } : {}),
        ...(row.work_list_id ? { workListId: row.work_list_id, workListRole: row.work_role } : {}),
        ...(row.stripe_invoice_id ? { hasStripeInvoice: true } : {}),
        amountMinor: Number(row.amount_minor), currency: row.currency,
        outstandingMinor: row.outstanding_minor == null ? null : Number(row.outstanding_minor),
        receivableAccountId: Number(row.receivable_account_id),
        splitAccounts: splitsByInvoice.get(row.invoice_id),
      })),
      nextOffset: rows.length > limit ? offset + limit : null,
    };
  }

  async function connectionStatus(owner) {
    const [[row]] = await pool.execute(
      "SELECT stripe_account_id FROM accounting_stripe_accounts WHERE owner_person_id = ?", [owner],
    );
    const missingConnectSettings = [
      !env.STRIPE_SECRET_KEY && "STRIPE_SECRET_KEY",
      !(secret?.length >= 32) && "ACCOUNTING_STRIPE_STATE_SECRET",
      !env.STRIPE_CONNECT_CLIENT_ID && "STRIPE_CONNECT_CLIENT_ID",
      !env.ACCOUNTING_STRIPE_CALLBACK_URL && "ACCOUNTING_STRIPE_CALLBACK_URL",
    ].filter(Boolean);
    const webhookConfigured = Boolean(env.STRIPE_CONNECT_WEBHOOK_SECRET);
    return { stripeAccountId: row?.stripe_account_id ?? null, missingConnectSettings, webhookConfigured,
      configured: missingConnectSettings.length === 0 && webhookConfigured };
  }

  async function beginConnect(owner, browserKey) {
    stripe();
    if (!env.STRIPE_CONNECT_CLIENT_ID || !env.ACCOUNTING_STRIPE_CALLBACK_URL) {
      throw fail("Configure the Stripe Connect application and callback URL.", "STRIPE_CONNECT_NOT_CONFIGURED");
    }
    const url = new URL("https://connect.stripe.com/oauth/authorize");
    url.search = new URLSearchParams({
      response_type: "code", client_id: env.STRIPE_CONNECT_CLIENT_ID, scope: "read_write",
      redirect_uri: env.ACCOUNTING_STRIPE_CALLBACK_URL,
      state: sign({ purpose: "connect", owner, browserDigest: browserDigest(browserKey), expires: Date.now() + 600000 }, secret),
    });
    return { url: url.href };
  }

  async function finishConnect({ state, code }) {
    const client = stripe();
    const { owner, browserDigest: digest } = verify(state, secret, "connect");
    if (typeof code !== "string" || !code) throw fail("Stripe did not authorize the account.", "STRIPE_CONNECT_DECLINED", 400);
    const token = await client.oauth.token({ grant_type: "authorization_code", code });
    const accountId = token.stripe_user_id;
    if (!accountId) throw fail("Stripe did not return a connected account.", "STRIPE_ACCOUNT_MISSING");
    return sign({ purpose: "connect-complete", owner, accountId, browserDigest: digest, expires: Date.now() + 600000 }, secret);
  }

  async function completeConnect(owner, token, browserKey) {
    stripe();
    const connection = verify(token, secret, "connect-complete");
    if (connection.owner !== owner) throw fail("This authorization belongs to another owner.", "STRIPE_OWNER_MISMATCH", 403);
    if (connection.browserDigest !== browserDigest(browserKey)) {
      throw fail("Complete Stripe setup in the tab where you started.", "STRIPE_BROWSER_MISMATCH", 403);
    }
    const { accountId } = connection;
    await withPoolTransaction(pool, async (db) => {
      // Serialize connection changes for a person even before their first connection exists.
      await db.execute("SELECT person_id FROM people2_people WHERE person_id = ? FOR UPDATE", [owner]);
      const [[existing]] = await db.execute(
        "SELECT stripe_account_id FROM accounting_stripe_accounts WHERE owner_person_id = ?", [owner],
      );
      if (existing?.stripe_account_id === accountId) return;
      if (existing) throw fail("This owner already has a different Stripe account.", "STRIPE_ACCOUNT_CONFLICT");
      try {
        await db.execute("INSERT INTO accounting_stripe_accounts VALUES (?, ?)", [owner, accountId]);
      } catch (error) {
        if (error.code !== "ER_DUP_ENTRY") throw error;
        throw fail("This Stripe account already belongs to a different Accounting owner.", "STRIPE_ACCOUNT_CONFLICT");
      }
    });
    return { connected: true, stripeAccountId: accountId };
  }

  async function prepareSend(owner, id) {
    const row = await getRow(pool, owner, id);
    assertCanSend(row);
    if ((await invoiceTransaction(pool, row))?.work_role === "work") {
      throw fail("Prepare a bill from selected completed lines before sending.", "INVOICE_WORK_LIST_POSTING");
    }
    if (!row.payer_name || !row.payer_email || !row.due_on || !Number(row.amount_minor)
      || stripeDate(row.due_on, true) <= Date.now() / 1000) {
      throw fail("Set a payer name, email, current or future due date, and positive total.", "INVOICE_INCOMPLETE");
    }
    const accountId = await account(owner);
    const provider = await stripe().accounts.retrieve(accountId);
    if (!env.STRIPE_CONNECT_WEBHOOK_SECRET) {
      throw fail("Configure the Accounting Stripe webhook secret before sending.", "STRIPE_WEBHOOK_NOT_CONFIGURED");
    }
    if (!provider.charges_enabled) throw fail("Stripe has not enabled charges for this account.", "STRIPE_CHARGES_DISABLED");
    const formatter = new Intl.NumberFormat("en", { style: "currency", currency: row.currency });
    const divisor = 10 ** formatter.resolvedOptions().maximumFractionDigits;
    const total = formatter.format(Number(row.amount_minor) / divisor);
    const token = sign({ purpose: "send", owner, id, revision: row.revision, accountId,
      expires: Date.now() + 900000 }, secret);
    const methods = { ach_only: "bank account only", card_only: "card only", card_and_ach: "card or bank account" };
    return { contractVersion: 1, status: "ready", nextAction: {
      type: "request_user_confirmation",
      instruction: `Post and send invoice #${row.invoice_number} for ${row.currency} ${total} to ${row.payer_name} at ${row.payer_email}, due ${row.due_on}, accepting ${methods[row.payment_methods]}?`,
      onApproval: { tool: "send_invoice", arguments: { send_token: token } },
    } };
  }

  async function send(owner, token) {
    const client = stripe();
    const plan = verify(token, secret, "send");
    if (plan.owner !== owner) throw fail("Invoice authorization belongs to another owner.", "INVOICE_OWNER_MISMATCH", 403);
    return withInvoiceLock(pool, plan.id, async (db) => {
      let row;
      await db.beginTransaction();
      try {
        row = await getRow(db, owner, plan.id, true);
        if (row.revision !== plan.revision || await account(owner, db) !== plan.accountId) {
          throw fail("The invoice or Stripe account changed. Prepare a fresh confirmation.", "INVOICE_REVISION_CONFLICT");
        }
        if (!row.sent_at) {
          assertCanSend(row);
          if (!await invoicePosting(db, row)) {
            const draft = await invoiceTransaction(db, row, true);
            if (draft?.work_role === "work") {
              throw fail("Prepare a bill from selected completed lines in the invoice editor.", "INVOICE_WORK_LIST_POSTING");
            }
            if (!draft || draft.TransactionState !== "draft") {
              throw fail("The invoice has no draft ledger transaction.", "INVOICE_POSTING_TOTAL_INVALID", 400);
            }
            await validateTransaction(db, Number(draft.transaction_id), owner, { lock: true });
          }
          await db.execute(`UPDATE accounting_invoices SET stripe_account_id = ?,
            send_started_at = COALESCE(send_started_at, UTC_TIMESTAMP(6))
            WHERE owner_person_id = ? AND invoice_id = ?`, [plan.accountId, owner, plan.id]);
        }
        await db.commit();
      } catch (error) { await db.rollback(); throw error; }
      if (row.sent_at) return { invoice: await invoiceObject(db, row), idempotentReplay: true };
      const options = (step) => ({ stripeAccount: plan.accountId, idempotencyKey: `accounting-${plan.id}-${step}` });
      try {
        let remoteId = row.stripe_invoice_id;
        if (!remoteId) {
          const customer = await client.customers.create({ name: row.payer_name, email: row.payer_email }, options("customer"));
          const remote = await client.invoices.create({
            customer: customer.id, collection_method: "send_invoice", auto_advance: false,
            due_date: stripeDate(row.due_on, true), description: row.description ?? undefined,
            payment_settings: { payment_method_types: policies[row.payment_methods] },
            metadata: { accounting_invoice_id: plan.id },
          }, options("create"));
          remoteId = remote.id;
          await db.execute(`UPDATE accounting_invoices SET stripe_invoice_id = ?, stripe_customer_id = ?
            WHERE owner_person_id = ? AND invoice_id = ?`, [remoteId, customer.id, owner, plan.id]);
        }
        let remote = await client.invoices.retrieve(remoteId, {}, { stripeAccount: plan.accountId });
        if (remote.status === "draft") {
          // Mark the Stripe draft before finalization so a webhook can recover an interrupted posting.
          if (remote.metadata?.accounting_ledger_posting !== "1") {
            await client.invoices.update(remoteId, {
              metadata: { accounting_invoice_id: plan.id, accounting_ledger_posting: "1" },
            }, options("record-posting"));
          }
          const invoice = await invoiceObject(db, row);
          for (const line of invoice.lines) {
            await client.invoiceItems.create({
              customer: remote.customer, invoice: remoteId, description: line.description,
              amount: line.amountMinor, currency: row.currency.toLowerCase(),
            }, options(`line-${line.id}`));
          }
          remote = await client.invoices.finalizeInvoice(remoteId, {}, options("finalize"));
        }
        await withConnectionTransaction(db, () => sync(db, owner, plan.id, remote, { postFinalized: true }));
        if (remote.status !== "open") {
          throw fail(`Stripe reports this invoice as ${remote.status}.`, "INVOICE_NOT_OPEN");
        }
        const sent = await client.invoices.sendInvoice(remoteId, {}, options("send"));
        const updated = await withConnectionTransaction(db, () => sync(db, owner, plan.id, sent, { sent: true }));
        return { invoice: await invoiceObject(db, updated), idempotentReplay: false };
      } catch (error) {
        if (error.status) throw error;
        throw fail("Stripe send could not be confirmed. Check the invoice before retrying.", "STRIPE_SEND_UNCONFIRMED");
      }
    });
  }

  async function adopt(owner, remoteId, { receivable_account_id, line_account_id } = {}) {
    const accountId = await account(owner);
    const client = stripe();
    const options = { stripeAccount: accountId };
    const lookup = async () => {
      const [[existing]] = await pool.execute(`SELECT invoice_id FROM accounting_invoices
        WHERE owner_person_id = ? AND stripe_account_id = ? AND stripe_invoice_id = ?`, [owner, accountId, remoteId]);
      return existing?.invoice_id;
    };
    const knownId = await lookup();
    if (knownId) {
      const { objects: [invoice] } = await list(owner, { invoice_id: knownId });
      return { invoice, idempotentReplay: true };
    }
    const remote = await client.invoices.retrieve(remoteId, {}, options);
    if (!["open", "paid", "void", "uncollectible"].includes(remote.status)) {
      throw fail("Only finalized Stripe invoices can be adopted.", "STRIPE_INVOICE_NOT_FINALIZED");
    }
    const lines = [];
    for await (const line of client.invoices.listLineItems(remoteId, { limit: 100 }, options)) {
      if (lines.length === 500) throw fail("This invoice exceeds 500 lines.", "INVOICE_LINE_LIMIT");
      lines.push({ description: (line.description || "Stripe invoice line").slice(0, 1000), amount_minor: line.amount });
    }
    const adjustment = remote.total - lines.reduce((total, line) => total + line.amount_minor, 0);
    if (adjustment) lines.push({ description: "Stripe invoice total adjustment", amount_minor: adjustment });
    const id = randomUUID();
    let savedId;
    try {
      savedId = await withPoolTransaction(pool, async (db) => {
        const invoiceNumber = await nextInvoiceNumber(db, owner);
        const accounts = await resolveInvoiceAccounts(db, owner, remote.currency.toUpperCase(), receivable_account_id,
          lines.map(() => line_account_id));
        lines.forEach((line, index) => { line.account_id = accounts.lineIds[index]; });
        await db.execute(`INSERT INTO accounting_invoices
          (invoice_id, owner_person_id, payer_name, payer_email, description, currency, due_on,
           payment_methods, amount_minor, revision, stripe_account_id, stripe_customer_id, stripe_invoice_id,
           invoice_number, invoice_status, receivable_account_id, adopted_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(6))`,
        [id, owner, remote.customer_name ?? null, remote.customer_email ?? null,
          remote.description?.slice(0, 1000) ?? null, remote.currency.toUpperCase(),
          remote.due_date ? new Date(remote.due_date * 1000).toISOString().slice(0, 10) : null,
          remote.payment_settings?.payment_method_types?.includes("card")
            ? remote.payment_settings.payment_method_types.includes("us_bank_account") ? "card_and_ach" : "card_only"
            : "ach_only",
          remote.total, randomUUID(), accountId, remote.customer, remoteId, invoiceNumber, remote.status, accounts.receivableId]);
        if (lines.length) await saveInvoiceLedgerDraft(db, await getRow(db, owner, id), accounts, lines);
        await sync(db, owner, id, remote);
        return id;
      });
    } catch (error) {
      if (error.code !== "ER_DUP_ENTRY") throw error;
      savedId = await lookup();
      if (!savedId) throw error;
    }
    // Once the local mapping is visible, reread Stripe to close the adoption/webhook race.
    const { objects: [invoice] } = await list(owner, { invoice_id: savedId });
    return { invoice, idempotentReplay: savedId !== id };
  }

  async function webhook(body, signature) {
    const client = stripe();
    if (!env.STRIPE_CONNECT_WEBHOOK_SECRET) throw fail("Stripe webhook is unconfigured.", "STRIPE_WEBHOOK_NOT_CONFIGURED");
    let event;
    try { event = client.webhooks.constructEvent(body, signature, env.STRIPE_CONNECT_WEBHOOK_SECRET); }
    catch { throw fail("Invalid Stripe webhook signature.", "STRIPE_WEBHOOK_SIGNATURE", 400); }
    if (!event.account || event.data.object?.object !== "invoice" || !event.type.startsWith("invoice.")) return;
    const [[row]] = await pool.execute(`SELECT owner_person_id, invoice_id FROM accounting_invoices
      WHERE stripe_account_id = ? AND stripe_invoice_id = ?`, [event.account, event.data.object.id]);
    if (row) await refresh(row.owner_person_id, row.invoice_id, { postFinalized: true });
  }

  const readSavedInvoice = (owner, id) => withPoolTransaction(pool, async (db) =>
    invoiceObject(db, await getRow(db, owner, id), { includePdfDate: true }));
  return { saveDraft, saveDraftInTransaction, saveEdits, issue, advanceOptions, returnToDraft, paymentCredits, paymentDeposit, applyPayment, applyPaymentInTransaction, unapplyPayment, assignAccounts, assignReceipts, changeDates, correctPaidPayer, readSavedInvoice,
    list, listTable, pastPayers, connectionStatus, beginConnect, finishConnect, completeConnect, prepareSend, send, adopt, webhook };
}
