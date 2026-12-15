import { randomUUID } from "node:crypto";
import { z } from "zod";
import { withPoolTransaction } from "./db.js";
import { pricedInvoiceAmount } from "../../shared/invoice-pricing.mjs";
import { postInvoiceLedger } from "./invoice-ledger.js";
import { readProjectPayments } from "./invoice-payments.js";
import { invoiceAccountId, invoiceId, invoiceLinePricing } from "./invoices.js";
import { readProjectEstimateNotes, renderProjectEstimatePdf } from "./project-estimate-pdf.js";

const uuid = invoiceId;
const amount = z.number().int().min(0).max(99999999);
const revision = { revision: uuid };
const metadata = {
  name: z.string().trim().min(1).max(255),
  payer_name: z.string().trim().max(500).nullable(),
  payer_email: z.email().max(320).nullable(),
  receivable_account_id: invoiceAccountId.nullable(),
};
const createInput = z.union([
  z.object({ invoice_id: uuid }),
  z.object({ ...metadata, currency: z.string().regex(/^[A-Z]{3}$/) }),
]);
const workInput = z.object({
  ...revision,
  work_id: uuid.optional(),
  description: z.string().trim().min(1).max(1000),
  amount_minor: amount,
  pricing: invoiceLinePricing.nullable().optional(),
  account_id: invoiceAccountId.nullable(),
  state: z.enum(["estimated", "approved", "complete"]),
  completed_on: z.iso.date().nullable(),
}).refine((item) => (item.state === "complete") === Boolean(item.completed_on),
  "Give completed work a completion date.");
const billInput = z.object({
  ...revision, due_on: z.iso.date().nullable(), posting_date: z.iso.date(),
  work_ids: z.array(uuid).min(1).max(100),
});
const advanceInput = z.object({
  ...revision, posting_date: z.iso.date(),
  amount_minor: amount.min(1), account_id: invoiceAccountId,
  payment: z.object({ receiving_account_id: invoiceAccountId, memo: z.string().trim().max(500).optional() }).optional(),
});

function fail(message, status = 409) {
  return Object.assign(new Error(message), { status, code: "INVOICE_PROJECT_ERROR" });
}

async function projectRow(db, owner, id, lock = false) {
  const [[row]] = await db.execute(`SELECT * FROM accounting_invoice_projects
    WHERE owner_person_id = ? AND project_id = ?${lock ? " FOR UPDATE" : ""}`, [owner, id]);
  if (!row) throw fail("Project not found.", 404);
  return row;
}

async function requireAccount(db, owner, id, currency, type) {
  const [[account]] = await db.execute(`SELECT a.account_id FROM accounts a JOIN currencies c
    ON c.currency_id = a.account_currency_id WHERE a.owner_person_id = ? AND a.account_id = ?
    AND a.AccountType = ? ${type === "asset" ? "AND a.is_receivable = 1" : ""} AND a.archived_at IS NULL AND a.is_placeholder = 0 AND a.is_suspense = 0
    AND c.currency_type = 'iso_4217' AND c.CurrencyAbbreviation = ? FOR UPDATE`, [owner, id, type, currency]);
  if (!account) {
    const label = type === "asset" ? "designated receivable" : type;
    throw fail(`Choose an active ${currency} ${label} account for this project.`, 400);
  }
}

async function readWork(db, id) {
  const [items] = await db.execute(`SELECT * FROM accounting_project_work
    WHERE project_id = ? ORDER BY work_position IS NULL, work_position, created_at, work_id`, [id]);
  return items;
}

async function readBills(db, owner, id, lock = false) {
  const [rows] = await db.execute(`SELECT i.invoice_id, i.invoice_number, i.amount_minor, i.amount_paid_minor,
    i.amount_remaining_minor, i.advance_amount_minor, i.advance_drawn_minor, i.invoice_status,
    i.stripe_invoice_id, i.project_invoice_kind, t.TransactionDate AS posting_date
    FROM accounting_invoices i LEFT JOIN transactions t ON t.transaction_id = i.ledger_transaction_id
      AND t.owner_person_id = i.owner_person_id AND t.TransactionState = 'posted'
    WHERE i.owner_person_id = ? AND i.project_id = ? ORDER BY i.invoice_number${lock ? " FOR UPDATE" : ""}`, [owner, id]);
  return rows.map((row) => ({
    id: row.invoice_id, number: Number(row.invoice_number), kind: row.project_invoice_kind,
    status: row.invoice_status, postingDate: row.posting_date, online: Boolean(row.stripe_invoice_id),
    amountMinor: Number(row.amount_minor) + Number(row.advance_amount_minor),
    paidMinor: Number(row.amount_paid_minor),
    advanceAppliedMinor: Number(row.advance_amount_minor), advanceDrawnMinor: Number(row.advance_drawn_minor),
    outstandingMinor: row.invoice_status === "open" && (row.posting_date || row.stripe_invoice_id)
      ? Number(row.amount_remaining_minor ?? row.amount_minor) : 0,
  }));
}

function projectSummary(row) {
  return {
    id: row.project_id, revision: row.revision, name: row.project_name, closedAt: row.closed_at,
    payerName: row.payer_name, payerEmail: row.payer_email, currency: row.currency,
    receivableAccountId: row.receivable_account_id == null ? null : Number(row.receivable_account_id),
  };
}

async function detail(db, owner, row) {
  const id = row.project_id;
  const work = await readWork(db, id);
  const bills = await readBills(db, owner, id);
  const payments = await readProjectPayments(db, owner, id);
  const [estimates] = await db.execute(`SELECT estimate_id, created_at, response_pdf IS NOT NULL AS answered
    FROM accounting_project_estimates WHERE project_id = ? ORDER BY created_at DESC, estimate_id`, [id]);
  return {
    ...projectSummary(row),
    work: work.map((item) => ({
      id: item.work_id, description: item.work_description, amountMinor: Number(item.amount_minor),
      accountId: item.account_id == null ? null : Number(item.account_id), state: item.work_state,
      quantityMillionths: item.quantity_millionths == null ? null : Number(item.quantity_millionths),
      unitPriceMinor: item.unit_price_minor == null ? null : Number(item.unit_price_minor),
      completedOn: item.completed_on, billingInvoiceId: item.billing_invoice_id,
    })),
    bills, payments,
    estimates: estimates.map((estimate) => ({
      id: estimate.estimate_id, createdAt: estimate.created_at, answered: Boolean(estimate.answered),
    })),
  };
}

export function createInvoiceProjectService(pool, invoices) {
  async function list(owner) {
    const [rows] = await pool.execute(`SELECT * FROM accounting_invoice_projects WHERE owner_person_id = ?
      ORDER BY closed_at IS NOT NULL, created_at DESC, project_id`, [owner]);
    return rows.map(projectSummary);
  }

  async function read(owner, id) {
    return withPoolTransaction(pool, async (db) => detail(db, owner, await projectRow(db, owner, id)));
  }

  async function create(owner, input) {
    const data = createInput.parse(input);
    return withPoolTransaction(pool, async (db) => {
      let fields = data;
      if (data.invoice_id) {
        const [[invoice]] = await db.execute(`SELECT * FROM accounting_invoices
          WHERE owner_person_id = ? AND invoice_id = ? FOR UPDATE`, [owner, data.invoice_id]);
        if (!invoice) throw fail("Invoice not found.", 404);
        if (invoice.project_id) return { id: invoice.project_id };
        fields = {
          name: invoice.description?.trim().slice(0, 255) || invoice.payer_name?.trim().slice(0, 255)
            || `Invoice #${invoice.invoice_number}`,
          payer_name: invoice.payer_name, payer_email: invoice.payer_email,
          currency: invoice.currency, receivable_account_id: invoice.receivable_account_id,
        };
      } else if (fields.receivable_account_id) {
        await requireAccount(db, owner, fields.receivable_account_id, fields.currency, "asset");
      }
      const id = randomUUID();
      await db.execute(`INSERT INTO accounting_invoice_projects
        (project_id, owner_person_id, project_name, payer_name, payer_email, currency, receivable_account_id, revision)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, owner, fields.name, fields.payer_name, fields.payer_email, fields.currency, fields.receivable_account_id, randomUUID()]);
      if (data.invoice_id) {
        await db.execute(`UPDATE accounting_invoices SET project_id = ?, project_invoice_kind = 'existing', revision = ?
          WHERE owner_person_id = ? AND invoice_id = ?`, [id, randomUUID(), owner, data.invoice_id]);
      }
      return { id };
    });
  }

  async function mutate(owner, id, data, operation, { allowClosed = false } = {}) {
    return withPoolTransaction(pool, async (db) => {
      const project = await projectRow(db, owner, id, true);
      if (project.revision !== data.revision) throw fail("The project changed. Reload it and try again.");
      if (project.closed_at && !allowClosed) throw fail("Reopen the project to make changes.");
      const result = await operation(db, project);
      const nextRevision = randomUUID();
      await db.execute("UPDATE accounting_invoice_projects SET revision = ? WHERE project_id = ?", [nextRevision, id]);
      return { ...result, revision: nextRevision };
    });
  }

  function update(owner, id, input) {
    const data = z.object({ ...revision, ...metadata }).parse(input);
    return mutate(owner, id, data, async (db, project) => {
      if (data.receivable_account_id) await requireAccount(db, owner, data.receivable_account_id, project.currency, "asset");
      await db.execute(`UPDATE accounting_invoice_projects SET project_name = ?, payer_name = ?,
        payer_email = ?, receivable_account_id = ? WHERE project_id = ?`,
      [data.name, data.payer_name, data.payer_email, data.receivable_account_id, id]);
    });
  }

  function saveWork(owner, id, input) {
    const data = workInput.parse(input);
    return mutate(owner, id, data, async (db, project) => {
      if (data.account_id) await requireAccount(db, owner, data.account_id, project.currency, "income");
      if (data.pricing && (data.pricing.unit_price_minor < 0
        || pricedInvoiceAmount(data.pricing.quantity_millionths, data.pricing.unit_price_minor) !== BigInt(data.amount_minor))) {
        throw fail("Use a nonnegative unit price and the rounded quantity times unit price.", 400);
      }
      const fields = [data.description, data.amount_minor, data.account_id, data.state, data.completed_on,
        data.pricing?.quantity_millionths ?? null, data.pricing?.unit_price_minor ?? null];
      if (data.work_id) {
        const [changed] = await db.execute(`UPDATE accounting_project_work SET work_description = ?, amount_minor = ?,
          account_id = ?, work_state = ?, completed_on = ?, quantity_millionths = ?, unit_price_minor = ?
          WHERE project_id = ? AND work_id = ? AND billing_invoice_id IS NULL`,
        [...fields, id, data.work_id]);
        if (!changed.affectedRows) throw fail("The work item is missing or already billed.");
      } else {
        await db.execute(`INSERT INTO accounting_project_work
          (work_id, project_id, work_description, amount_minor, account_id, work_state, completed_on, quantity_millionths, unit_price_minor)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [randomUUID(), id, ...fields]);
      }
    });
  }

  function removeWork(owner, id, workId, input) {
    const data = z.object(revision).parse(input);
    return mutate(owner, id, data, async (db) => {
      const [removed] = await db.execute(`DELETE FROM accounting_project_work WHERE project_id = ? AND work_id = ?
        AND billing_invoice_id IS NULL`, [id, workId]);
      if (!removed.affectedRows) throw fail("The work item is missing or already billed.");
    });
  }

  function orderWork(owner, id, input) {
    const data = z.object({ ...revision, work_ids: z.array(uuid).min(1) }).parse(input);
    return mutate(owner, id, data, async (db) => {
      const work = await readWork(db, id);
      const orderedIds = new Set(data.work_ids);
      if (work.length !== data.work_ids.length || orderedIds.size !== work.length
        || work.some((item) => !orderedIds.has(item.work_id))) {
        throw fail("Supply each current project work item once.");
      }
      for (const [index, workId] of data.work_ids.entries()) {
        await db.execute("UPDATE accounting_project_work SET work_position = ? WHERE project_id = ? AND work_id = ?",
          [index + 1, id, workId]);
      }
    });
  }

  function setWorkPrices(owner, id, input) {
    const data = z.object({ ...revision, work_ids: z.array(uuid).min(1), unit_price_minor: amount }).parse(input);
    return mutate(owner, id, data, async (db) => {
      const ids = new Set(data.work_ids);
      const work = (await readWork(db, id)).filter((item) => ids.has(item.work_id));
      if (work.length !== data.work_ids.length || work.some((item) => item.billing_invoice_id)) {
        throw fail("Select unbilled work items.");
      }
      for (const item of work) {
        const quantity = item.quantity_millionths ?? 1000000;
        const total = pricedInvoiceAmount(quantity, data.unit_price_minor);
        if (total > 99999999n) throw fail("One of the updated work amounts exceeds the supported limit.", 400);
        await db.execute(`UPDATE accounting_project_work SET amount_minor = ?, quantity_millionths = ?, unit_price_minor = ?
          WHERE project_id = ? AND work_id = ?`, [String(total), quantity, data.unit_price_minor, id, item.work_id]);
      }
    });
  }

  async function saveBillingDraft(db, project, kind, data, lines) {
    if (!project.payer_name || !project.receivable_account_id) {
      throw fail("Set the project customer and receivable account before billing.", 400);
    }
    const invoice = await invoices.saveDraftInTransaction(db, Number(project.owner_person_id), {
      payer_name: project.payer_name, payer_email: project.payer_email, currency: project.currency,
      receivable_account_id: Number(project.receivable_account_id),
      description: kind === "advance" ? `Advance for ${project.project_name}` : project.project_name,
      due_on: data.due_on ?? null, posting_date: data.posting_date, lines,
    });
    await db.execute("UPDATE accounting_invoices SET project_id = ?, project_invoice_kind = ? WHERE invoice_id = ?",
      [project.project_id, kind, invoice.id]);
    return invoice.id;
  }

  function bill(owner, id, input) {
    const data = billInput.parse(input);
    return mutate(owner, id, data, async (db, project) => {
      const selected = new Set(data.work_ids);
      const work = (await readWork(db, id)).filter((item) => selected.has(item.work_id));
      if (work.length !== data.work_ids.length || work.some((item) => item.work_state !== "complete" || item.billing_invoice_id)) {
        throw fail("Select completed, unbilled work.");
      }
      if (work.some((item) => !item.account_id || item.completed_on > data.posting_date)) {
        throw fail("Set an income account on each item and choose a posting date on or after completion.", 400);
      }
      if (!work.some((item) => Number(item.amount_minor) > 0)) throw fail("Select some billable work.", 400);
      for (const accountId of new Set(work.map((item) => Number(item.account_id)))) {
        await requireAccount(db, owner, accountId, project.currency, "income");
      }
      const invoiceId = await saveBillingDraft(db, project, "work", data, work.map((item) => ({
        description: item.work_description, amount_minor: Number(item.amount_minor), account_id: Number(item.account_id),
        ...(item.quantity_millionths != null ? { pricing: {
          quantity_millionths: Number(item.quantity_millionths), unit_price_minor: Number(item.unit_price_minor),
        } } : {}),
      })));
      for (const item of work) {
        await db.execute("UPDATE accounting_project_work SET billing_invoice_id = ? WHERE work_id = ?", [invoiceId, item.work_id]);
      }
      return { invoiceId };
    });
  }

  function advance(owner, id, input) {
    const data = advanceInput.parse(input);
    return mutate(owner, id, data, async (db, project) => {
      await requireAccount(db, owner, data.account_id, project.currency, "liability");
      const invoiceId = await saveBillingDraft(db, project, "advance", data, [{
        description: `Advance for ${project.project_name}`,
        amount_minor: data.amount_minor, account_id: data.account_id,
      }]);
      if (data.payment) {
        const [[invoice]] = await db.execute("SELECT * FROM accounting_invoices WHERE invoice_id = ? FOR UPDATE", [invoiceId]);
        await postInvoiceLedger(db, invoice, data.posting_date);
        await db.execute(`UPDATE accounting_invoices SET invoice_status = 'open', amount_remaining_minor = amount_minor
          WHERE invoice_id = ?`, [invoiceId]);
        await invoices.applyPaymentInTransaction(db, owner, invoiceId, {
          method: "record", request_id: randomUUID(), revision: invoice.revision, amount_minor: data.amount_minor,
          payment_date: data.posting_date, receiving_account_id: data.payment.receiving_account_id, memo: data.payment.memo ?? "",
        });
      }
      return { invoiceId };
    });
  }

  function cancelDraft(owner, id, invoiceId, input) {
    const data = z.object(revision).parse(input);
    return mutate(owner, id, data, async (db) => {
      const [[row]] = await db.execute(`SELECT i.*, t.TransactionState FROM accounting_invoices i
        JOIN transactions t ON t.transaction_id = i.ledger_transaction_id AND t.owner_person_id = i.owner_person_id
        WHERE i.owner_person_id = ? AND i.project_id = ? AND i.invoice_id = ? FOR UPDATE`, [owner, id, invoiceId]);
      if (!row || row.project_invoice_kind === "existing" || row.invoice_status !== "draft"
        || row.stripe_invoice_id || row.send_started_at || row.send_review_required || row.TransactionState !== "draft") {
        throw fail("Only an unsent project billing draft can be discarded.");
      }
      await db.execute("DELETE FROM accounting_invoices WHERE invoice_id = ?", [invoiceId]);
      await db.execute("DELETE FROM line_items WHERE transaction_id = ?", [row.ledger_transaction_id]);
      await db.execute("DELETE FROM transactions WHERE transaction_id = ?", [row.ledger_transaction_id]);
    });
  }

  function setClosed(owner, id, input) {
    const data = z.object({ ...revision, closed: z.boolean() }).parse(input);
    return mutate(owner, id, data, async (db) => {
      if (data.closed) {
        const bills = await readBills(db, owner, id, true);
        const work = await readWork(db, id);
        if (bills.some((bill) => bill.outstandingMinor > 0 || ["draft", "open"].includes(bill.status)
          || (bill.kind === "advance" && bill.paidMinor > bill.advanceDrawnMinor))
          || work.some((item) => item.state !== "complete" || (!item.billing_invoice_id && Number(item.amount_minor) > 0))) {
          throw fail("Finish the work and settle all drafts, balances, and advances before closing the project.");
        }
      }
      await db.execute(`UPDATE accounting_invoice_projects SET closed_at = ${data.closed ? "CURRENT_TIMESTAMP(6)" : "NULL"}
        WHERE project_id = ?`, [id]);
    }, { allowClosed: true });
  }

  function createEstimate(owner, id, input) {
    const data = z.object(revision).parse(input);
    return mutate(owner, id, data, async (db, project) => {
      const work = (await readWork(db, id)).filter((item) => item.work_state === "estimated");
      if (!work.length || work.length > 100) throw fail("Add between 1 and 100 estimated work items first.", 400);
      const estimateId = randomUUID();
      const pdf = await renderProjectEstimatePdf(estimateId, project, work);
      await db.execute("INSERT INTO accounting_project_estimates (estimate_id, project_id, estimate_pdf) VALUES (?, ?, ?)",
        [estimateId, id, pdf]);
      return { estimateId };
    });
  }

  async function estimateRow(db, owner, id, estimateId, lock = false) {
    const [[estimate]] = await db.execute(`SELECT e.estimate_pdf, e.response_pdf FROM accounting_project_estimates e
      JOIN accounting_invoice_projects p USING (project_id)
      WHERE p.owner_person_id = ? AND e.project_id = ? AND e.estimate_id = ?${lock ? " FOR UPDATE" : ""}`,
    [owner, id, estimateId]);
    if (!estimate) throw fail("Estimate not found.", 404);
    return estimate;
  }

  async function estimatePdf(owner, id, estimateId) {
    return (await estimateRow(pool, owner, id, estimateId)).estimate_pdf;
  }

  async function estimateNotes(owner, id, estimateId) {
    const estimate = await estimateRow(pool, owner, id, estimateId);
    return estimate.response_pdf ? readProjectEstimateNotes(estimate.estimate_pdf, estimate.response_pdf) : [];
  }

  async function recordResponse(owner, id, estimateId, bytes) {
    return withPoolTransaction(pool, async (db) => {
      const estimate = await estimateRow(db, owner, id, estimateId, true);
      if (estimate.response_pdf) throw fail("A response is already saved for this estimate.");
      let notes;
      try { notes = await readProjectEstimateNotes(estimate.estimate_pdf, bytes); }
      catch { throw fail("Upload the original fillable estimate with the recipient’s fields still intact.", 400); }
      if (!notes.length) throw fail("The returned estimate has no notes.", 400);
      await db.execute("UPDATE accounting_project_estimates SET response_pdf = ? WHERE estimate_id = ?", [bytes, estimateId]);
      return notes;
    });
  }

  return { list, read, create, update, saveWork, removeWork, orderWork, setWorkPrices, bill, advance, cancelDraft, setClosed,
    createEstimate, estimatePdf, estimateNotes, recordResponse };
}
