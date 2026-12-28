import { z } from "zod";
import { withPoolTransaction } from "./db.js";
import { signedPostingAmount, signedPostingValue } from "./posting-units.js";

export const anchoredImportSettingsSchema = z.object({
  instructions: z.string().trim().max(16000).default(""),
  anchorInstructions: z.string().trim().max(16000).default(""),
  accounts: z.array(z.object({
    accountId: z.number().int().positive(),
    role: z.enum(["preserve", "match_and_clear", "add_only"]).describe(
      "preserve keeps existing postings intact and permits changes to their counterpart splits under the other account rules. match_and_clear permits adding, matching, and clearing open suspense postings. add_only permits new postings and leaves all existing postings in the account intact."),
    instructions: z.string().trim().max(16000).default(""),
  })).min(1).max(25),
  referenceRateSourceId: z.number().int().positive().nullable().default(null),
  maximumQuoteAgeMinutes: z.number().int().positive().default(60),
}).strict();

export function readAnchoredImportSettings(settings) {
  return anchoredImportSettingsSchema.parse({ ...settings, accounts: settings.accounts.map((account) => ({
    ...account,
    role: account.role === "suspense" ? "match_and_clear" : account.role === "expense" ? "add_only" : account.role,
  })) });
}

function invalid(message, code = "INVALID_ANCHORED_IMPORT") {
  return Object.assign(new Error(message), { status: 409, code });
}

export async function loadAnchoredImport(connection, personId, jobId, lock = false) {
  const [rows] = await connection.query(
    `SELECT account_id, evidence_file_id, job_status, import_plan_id, anchored_import_json
       FROM accounting_statement_import_jobs
      WHERE owner_person_id = ? AND statement_import_job_id = ?${lock ? " FOR UPDATE" : ""}`,
    [personId, jobId],
  );
  const row = rows[0];
  if (!row?.anchored_import_json) throw invalid("Choose a saved related-accounts import.");
  return {
    jobId,
    anchorAccountId: Number(row.account_id),
    evidenceFileId: String(row.evidence_file_id),
    status: row.job_status,
    planId: row.import_plan_id,
    settings: readAnchoredImportSettings(JSON.parse(row.anchored_import_json)),
  };
}

async function validateAccounts(connection, personId, anchorAccountId, settings) {
  const ids = [anchorAccountId, ...settings.accounts.map((account) => account.accountId)];
  if (new Set(ids).size !== ids.length) throw invalid("Each account can have one role in this import.");
  const [rows] = await connection.query(
    `SELECT account_id, is_suspense FROM accounts
      WHERE owner_person_id = ? AND account_id IN (?) AND archived_at IS NULL AND is_placeholder = 0`,
    [personId, ids],
  );
  if (rows.length !== ids.length) throw invalid("Every selected account must be active and postable.");
  const suspenseAccounts = new Set(rows.filter((row) => row.is_suspense).map((row) => Number(row.account_id)));
  if (settings.accounts.some((account) => account.role === "match_and_clear" && !suspenseAccounts.has(account.accountId))) {
    throw invalid("Add, match, and clear requires a designated suspense account.");
  }
  if (suspenseAccounts.has(anchorAccountId)) {
    throw invalid("Choose an anchor account outside suspense.");
  }
  if (settings.referenceRateSourceId != null) {
    const [sources] = await connection.query(
      "SELECT xrate_source_id FROM xrate_sources WHERE owner_person_id = ? AND xrate_source_id = ?",
      [personId, settings.referenceRateSourceId],
    );
    if (!sources.length) throw invalid("The selected reference-rate source is unavailable.");
  }
  return suspenseAccounts;
}

export async function configureAnchoredImport({ pool, personId, jobId, settings: input }) {
  const parsed = anchoredImportSettingsSchema.safeParse(input);
  if (!parsed.success) throw Object.assign(new Error(parsed.error.issues[0]?.message),
    { status: 400, code: "INVALID_ANCHORED_IMPORT" });
  const settings = parsed.data;
  await withPoolTransaction(pool, async (connection) => {
    const [rows] = await connection.query(
      `SELECT account_id, job_status FROM accounting_statement_import_jobs
        WHERE owner_person_id = ? AND statement_import_job_id = ? FOR UPDATE`, [personId, jobId],
    );
    if (rows[0]?.job_status !== "ready") throw invalid("Only a ready import can be configured.");
    await validateAccounts(connection, personId, Number(rows[0].account_id), settings);
    await connection.query(
      `UPDATE accounting_statement_import_jobs SET anchored_import_json = ?, updated_at = UTC_TIMESTAMP(6)
        WHERE owner_person_id = ? AND statement_import_job_id = ?`,
      [JSON.stringify(settings), personId, jobId],
    );
  });
}

export async function validateAnchoredEntries(connection, personId, config, entries, lock) {
  const suspenseAccounts = await validateAccounts(connection, personId, config.anchorAccountId, config.settings);
  const roles = new Map(config.settings.accounts.map(({ accountId, role }) => [accountId, role]));
  const selected = new Set();
  const selectedTransactions = new Set();
  const usedAnchorRecords = new Set();
  for (const entry of entries.filter(({ status }) => status === "planned")) {
    const { resolved } = entry;
    if (!resolved.lineItems.some((line) => line.accountId === config.anchorAccountId && BigInt(line.amountUnits) !== 0n)
      || resolved.lineItems.some((line) => line.accountId !== config.anchorAccountId && !roles.has(line.accountId))) {
      throw invalid("Each transaction must post to the anchor and use only the selected accounts.");
    }
    for (const line of resolved.lineItems.filter((line) => line.accountId === config.anchorAccountId)) {
      if (!line.externalId || usedAnchorRecords.has(line.externalId)) {
        throw invalid("Every anchor posting needs a distinct source record ID.");
      }
      usedAnchorRecords.add(line.externalId);
    }
    const protectedLines = resolved.lineItems.filter((line) => roles.get(line.accountId) === "preserve");
    if (resolved.lineItems.some((line) => suspenseAccounts.has(line.accountId)
      && roles.get(line.accountId) !== "preserve" && line.question == null)) {
      throw invalid("Every new suspense posting needs an open accounting question.");
    }
    const suspenseId = resolved.replaceSuspenseLineId;
    if (suspenseId == null && protectedLines.length === 0) continue;
    if (suspenseId == null || protectedLines.length !== 1 || selected.has(suspenseId)) {
      throw invalid("Each completion must pair one preserved posting with a different existing suspense split.");
    }
    selected.add(suspenseId);
    const [rows] = await connection.query(
      `SELECT t.transaction_id, t.TransactionDate AS date, t.valuation_currency_id, t.TransactionState,
              t.reversal_of_transaction_id, li.line_item_id, li.account_id, li.reconciliation_state, li.memo,
              ${signedPostingAmount("li")} AS amount, ${signedPostingValue("li")} AS value,
              EXISTS (SELECT 1 FROM line_item_evidence_links e WHERE e.line_item_id = li.line_item_id) AS has_evidence,
              EXISTS (SELECT 1 FROM accounting_invoices i WHERE i.ledger_transaction_id = t.transaction_id) AS has_invoice,
              EXISTS (SELECT 1 FROM accounting_invoice_payments p WHERE p.line_item_id = li.line_item_id) AS has_payment,
              EXISTS (SELECT 1 FROM xrates x WHERE x.transaction_id = t.transaction_id) AS has_rate,
              EXISTS (SELECT 1 FROM transactions r WHERE r.reversal_of_transaction_id = t.transaction_id) AS has_reversal,
              EXISTS (SELECT 1 FROM lineitems_tags_join j JOIN tags tag ON tag.tag_id = j.tag_id
                WHERE j.tagged_line_item_id = li.line_item_id AND tag.owner_person_id = t.owner_person_id
                  AND tag.tag_key = 'accounting.question.status' AND tag.tag_value = 'open') AS open_question
         FROM line_items chosen JOIN transactions t ON t.transaction_id = chosen.transaction_id
         JOIN line_items li ON li.transaction_id = t.transaction_id
        WHERE t.owner_person_id = ? AND chosen.line_item_id = ?
        ORDER BY li.line_item_id${lock ? " FOR UPDATE" : ""}`, [personId, suspenseId],
    );
    const suspense = rows.find((line) => Number(line.line_item_id) === suspenseId);
    const [proposed] = protectedLines;
    const candidates = rows.filter((line) => Number(line.line_item_id) !== suspenseId
      && Number(line.account_id) === proposed.accountId && String(line.amount) === proposed.amountUnits
      && String(line.value) === proposed.valueUnits);
    const [preserved] = candidates;
    const replacements = resolved.lineItems.filter((line) => line !== proposed);
    const replacementValue = replacements.reduce((total, line) => total + BigInt(line.valueUnits), 0n);
    if (suspense && roles.get(Number(suspense.account_id)) !== "match_and_clear") {
      throw invalid("The existing suspense split requires the Add, match, and clear rule.");
    }
    if (!suspense || candidates.length !== 1
      || !Number(suspense.open_question) || Number(suspense.has_evidence)
      || suspense.reconciliation_state === "reconciled" || suspense.TransactionState !== "posted"
      || suspense.reversal_of_transaction_id != null || Number(suspense.has_reversal)
      || rows.some((line) => Number(line.has_invoice) || Number(line.has_payment) || Number(line.has_rate))
      || String(suspense.value) !== replacementValue.toString()
      || Number(preserved.valuation_currency_id) !== resolved.valuationCurrencyId
      || String(preserved.date).slice(0, 10) !== resolved.transactionDate) {
      throw invalid("The existing posting cannot be completed without changing its protected split or its accounting date.",
        "ANCHORED_IMPORT_MATCH_CHANGED");
    }
    if (selectedTransactions.has(Number(preserved.transaction_id))) {
      throw invalid("An existing transaction can be completed only once per import.");
    }
    selectedTransactions.add(Number(preserved.transaction_id));
    entry.completion = {
      transactionId: Number(preserved.transaction_id),
      suspenseLineItemId: suspenseId,
      preservedLineItemId: Number(preserved.line_item_id),
      preservedAccountId: proposed.accountId,
      suspenseAccountId: Number(suspense.account_id),
      suspenseAmountUnits: String(suspense.amount),
      suspenseMemo: suspense.memo,
    };
  }
}

export async function linkAnchoredEvidence(connection, config, transactionId) {
  await connection.query(
    `INSERT IGNORE INTO line_item_evidence_links (evidence_file_id, line_item_id, evidence_role, source_record_id)
     SELECT ?, line_item_id, 'source_statement', source_id FROM line_items
      WHERE transaction_id = ? AND account_id = ?`,
    [config.evidenceFileId, transactionId, config.anchorAccountId],
  );
}
