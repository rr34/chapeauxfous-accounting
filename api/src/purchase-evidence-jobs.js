import { postingStorageUnits, signedPostingAmount, signedPostingValue } from "./posting-units.js";
import { createHash, randomUUID } from "node:crypto";
import { withPoolTransaction } from "./db.js";
import { parseCanonicalStatementArtifact, readCompleteArtifact } from "./artifact-upload.js";
import { pruneOwnerAccountingImportPlans } from "./import-plan-retention.js";
import { storeAccountingEvidence } from "./statement-import-jobs.js";
import { attachTags, validateTransaction } from "./accounting.js";
import { accountingQuestionTagKeys, accountingQuestionTags } from "./accounting-questions.js";
import {
  decimalToUnits,
  SIGNED_DECIMAL_INPUT_PATTERN_SOURCE,
  UNSIGNED_DECIMAL_INPUT_PATTERN_SOURCE,
  unitsToDecimal,
} from "./money.js";

export const PURCHASE_EVIDENCE_SCHEMA_URI = "accounting://schemas/purchase-evidence-record/v2";
export const PURCHASE_EVIDENCE_MAX_TARGETS = 500;
export const PURCHASE_EVIDENCE_MAX_ITEMS = 5000;

export const purchaseEvidenceCanonicalJsonSchema = Object.freeze({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: PURCHASE_EVIDENCE_SCHEMA_URI,
  title: "Canonical purchase evidence record",
  description: "One selected suspense charge, its provider-neutral evidence references, receipt items, sales tax, and explicit signed order-level adjustments.",
  type: "object",
  additionalProperties: false,
  required: ["target_line_item_id", "sources", "merchant", "purchase_date", "charge_amount_decimal",
    "tax_amount_decimal", "adjustments", "items"],
  properties: {
    target_line_item_id: { type: "integer", minimum: 1,
      description: "Exact selected suspense posting this evidence supports." },
    sources: { type: "array", minItems: 1, maxItems: 20, items: { type: "object",
      additionalProperties: false, required: ["kind", "source_ref", "source_record_id", "display_name"],
      properties: {
        kind: { enum: ["email", "amazon_export", "receipt", "file", "other"] },
        source_ref: { type: "string", minLength: 1, maxLength: 2048 },
        source_record_id: { type: ["string", "null"], maxLength: 255 },
        display_name: { type: ["string", "null"], maxLength: 1024 },
      } } },
    merchant: { type: ["string", "null"], maxLength: 1024 },
    purchase_date: { type: ["string", "null"], pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    charge_amount_decimal: { type: "string", pattern: UNSIGNED_DECIMAL_INPUT_PATTERN_SOURCE, maxLength: 128,
      description: "Positive final charge magnitude; it must exactly equal the selected suspense posting magnitude." },
    tax_amount_decimal: { type: "string", pattern: UNSIGNED_DECIMAL_INPUT_PATTERN_SOURCE, maxLength: 128,
      description: "Receipt-level sales tax. Accounting allocates it proportionally and preserves it separately." },
    adjustments: { type: "array", maxItems: 100, items: { type: "object",
      additionalProperties: false, required: ["kind", "description", "amount_decimal"],
      properties: {
        kind: { enum: ["discount", "shipping", "handling", "fee", "tip", "other"] },
        description: { type: "string", minLength: 1, maxLength: 1024 },
        amount_decimal: { type: "string", pattern: SIGNED_DECIMAL_INPUT_PATTERN_SOURCE, maxLength: 128,
          description: "Signed receipt adjustment. Discounts are negative; added costs are positive." },
      } } },
    items: { type: "array", minItems: 1, maxItems: 500, items: { type: "object",
      additionalProperties: false, required: ["source_item_id", "description", "quantity_decimal", "pre_tax_amount_decimal"],
      properties: {
        source_item_id: { type: ["string", "null"], maxLength: 255 },
        description: { type: "string", minLength: 1, maxLength: 16000 },
        quantity_decimal: { type: ["string", "null"], pattern: UNSIGNED_DECIMAL_INPUT_PATTERN_SOURCE, maxLength: 128 },
        pre_tax_amount_decimal: { type: "string", pattern: UNSIGNED_DECIMAL_INPUT_PATTERN_SOURCE, maxLength: 128 },
      } } },
  },
});

function purchaseError(message, code, details = undefined, status = 400) {
  return Object.assign(new Error(message), { message, code, details, status });
}

function ownerId(value) {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw purchaseError("Authenticated owner is invalid.",
    "INVALID_PURCHASE_EVIDENCE_OWNER", undefined, 500);
  return id;
}

function positiveId(value, label = "Identifier") {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw purchaseError(`${label} is invalid.`,
    "INVALID_PURCHASE_EVIDENCE_IDENTIFIER");
  return id;
}

function jobId(value) {
  const id = String(value ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(id)) {
    throw purchaseError("Purchase-evidence job not found.", "PURCHASE_EVIDENCE_JOB_NOT_FOUND", undefined, 404);
  }
  return id;
}

function boundedText(value, maximum, label, { required = false } = {}) {
  const text = value == null ? "" : String(value).trim();
  if (!text) {
    if (required) throw purchaseError(`${label} is required.`, "INVALID_PURCHASE_EVIDENCE_RECORD");
    return null;
  }
  if ([...text].length > maximum) throw purchaseError(`${label} cannot exceed ${maximum} characters.`,
    "INVALID_PURCHASE_EVIDENCE_RECORD");
  return text;
}

function absolute(value) { return value < 0n ? -value : value; }

function accountPaths(rows) {
  const byId = new Map(rows.map((row) => [Number(row.account_id), row]));
  const paths = new Map();
  const resolve = (id, visiting = new Set()) => {
    if (paths.has(id)) return paths.get(id);
    const row = byId.get(id);
    if (!row || visiting.has(id)) return row?.AccountName ?? String(id);
    const parent = row.parent_account_id == null ? null
      : resolve(Number(row.parent_account_id), new Set(visiting).add(id));
    const value = parent == null ? String(row.AccountName) : `${parent}:${row.AccountName}`;
    paths.set(id, value);
    return value;
  };
  for (const id of byId.keys()) resolve(id);
  return paths;
}

export function allocateProportionally(totalUnits, weights) {
  const total = BigInt(totalUnits);
  const resolved = weights.map((value) => BigInt(value));
  if (total < 0n || resolved.some((value) => value < 0n)) {
    throw purchaseError("Allocation amounts cannot be negative.", "INVALID_PURCHASE_EVIDENCE_ALLOCATION");
  }
  if (resolved.length === 0) throw purchaseError("Allocation requires at least one item.",
    "INVALID_PURCHASE_EVIDENCE_ALLOCATION");
  const weightTotal = resolved.reduce((sum, value) => sum + value, 0n);
  if (weightTotal === 0n) {
    if (total === 0n) return resolved.map(() => 0n);
    throw purchaseError("A nonzero amount cannot be allocated across zero-value items.",
      "INVALID_PURCHASE_EVIDENCE_ALLOCATION");
  }
  const allocations = resolved.map((weight) => total * weight / weightTotal);
  const remainders = resolved.map((weight, index) => ({ index, remainder: total * weight % weightTotal }));
  let remaining = total - allocations.reduce((sum, value) => sum + value, 0n);
  remainders.sort((left, right) => left.remainder === right.remainder
    ? left.index - right.index : left.remainder > right.remainder ? -1 : 1);
  for (let index = 0; remaining > 0n; index += 1, remaining -= 1n) {
    allocations[remainders[index % remainders.length].index] += 1n;
  }
  return allocations;
}

export function allocateSignedProportionally(totalUnits, weights) {
  const total = BigInt(totalUnits);
  const sign = total < 0n ? -1n : 1n;
  return allocateProportionally(absolute(total), weights).map((value) => value * sign);
}

function copiedPrompt(id) {
  return [
    "Prepare purchase evidence for these selected Accounting suspense postings:",
    "",
    `accounting://purchase-evidence-jobs/${id}`,
    "",
    "Use the Accounting MCP to resolve and start this exact job. Search my connected receipt emails and use any receipt exports, saved order-history pages, archives, or files I supplied with this request. Match only evidence supported by the amount and source facts, produce the complete canonical purchase-evidence JSON Lines artifact, and submit it to Accounting. Do not guess expense accounts and do not commit the preview. Stop after reporting matched and unmatched charges and asking for my approval.",
  ].join("\n");
}

const planSelect = (includePayload = false) => `
  SELECT ${includePayload ? "p.payload_json, p.payload_sha256," : ""}
         p.import_plan_id AS purchase_evidence_job_id,
         p.summary_json, p.created_at, p.committed_at,
         a.account_id AS suspense_account_id, a.account_currency_id AS currency_id, a.AccountName,
         c.CurrencyAbbreviation, c.scale
    FROM accounting_import_plans p
    JOIN accounts a ON a.account_id = JSON_VALUE(p.summary_json, '$.accountId')
                   AND a.owner_person_id = p.owner_person_id
    JOIN currencies c ON c.currency_id = a.account_currency_id
   WHERE p.owner_person_id = ? AND p.import_kind = 'purchase_evidence'
     AND (p.plan_status = 'committed' OR (p.plan_status = 'ready' AND p.expires_at > UTC_TIMESTAMP(6)))`;

function payloadDigest(content) {
  return createHash("sha256").update(content).digest("hex");
}

function expandPlan(row, includePayload = false) {
  const summary = JSON.parse(row.summary_json);
  const result = { ...row, ...summary };
  if (includePayload) {
    if (payloadDigest(row.payload_json) !== row.payload_sha256) throw purchaseError(
      "The saved purchase-evidence plan failed its integrity check.", "PURCHASE_EVIDENCE_PLAN_INVALID", undefined, 409);
    result.payload = JSON.parse(row.payload_json);
  }
  return result;
}

async function savePlan(connection, personId, row, payload, status, canonicalArtifactId = null) {
  const payloadJson = JSON.stringify(payload);
  const committed = status === "committed";
  const [[clock]] = await connection.query("SELECT UTC_TIMESTAMP(6) AS updated_at");
  const summary = {
    accountId: Number(row.suspense_account_id), job_status: status, canonical_artifact_id: canonicalArtifactId,
    updated_at: String(clock.updated_at), target_count: payload.targets.length, preview_revision: payload.previewRevision ?? null,
    matched_count: payload.purchases.length,
    item_count: payload.purchases.reduce((count, purchase) => count + purchase.itemCount, 0),
  };
  await connection.query(
    `UPDATE accounting_import_plans
        SET payload_json = ?, payload_sha256 = ?, preview_sha256 = ?, summary_json = ?,
            plan_status = ?, committed_at = IF(?, UTC_TIMESTAMP(6), NULL)
      WHERE import_plan_id = ? AND owner_person_id = ? AND import_kind = 'purchase_evidence'`,
    [payloadJson, payloadDigest(payloadJson), payload.artifactSha256 ?? payloadDigest("[]"),
      JSON.stringify(summary), committed ? "committed" : "ready", committed,
      row.purchase_evidence_job_id, ownerId(personId)],
  );
}

// Call after locking the selected ledger lines so concurrent jobs cannot claim the same posting.
export async function findActivePurchaseEvidenceSelections(connection, personId, accountId, lineItemIds) {
  const [rows] = await connection.query(
    `SELECT import_plan_id, payload_json
       FROM accounting_import_plans
      WHERE owner_person_id = ? AND import_kind = 'purchase_evidence' AND plan_status = 'ready'
        AND expires_at > UTC_TIMESTAMP(6) AND JSON_VALUE(summary_json, '$.accountId') = ?
      FOR UPDATE`,
    [ownerId(personId), accountId],
  );
  const selected = new Set(lineItemIds);
  return rows.flatMap((row) => JSON.parse(row.payload_json).targets
    .filter((target) => selected.has(target.lineItemId))
    .map((target) => ({ lineItemId: target.lineItemId, jobId: String(row.import_plan_id) })));
}

function jobValue(row) {
  const id = String(row.purchase_evidence_job_id);
  const targetCount = Number(row.target_count);
  const matchedCount = Number(row.matched_count);
  return {
    objectType: "accounting.purchase_evidence_job",
    id,
    sourceRef: `accounting://purchase-evidence-jobs/${id}`,
    displayName: `${String(row.AccountName)} · ${targetCount} selected · ${String(row.job_status)}`,
    status: String(row.job_status),
    suspenseAccount: {
      objectType: "accounting.account", id: Number(row.suspense_account_id),
      sourceRef: `accounting://accounts/${row.suspense_account_id}`,
      displayName: String(row.AccountName), objectRole: "designated_suspense_account",
      currencyId: Number(row.currency_id),
      currencyCode: String(row.CurrencyAbbreviation).trim(), scale: Number(row.scale),
    },
    targetCount, matchedCount, unmatchedCount: targetCount - matchedCount,
    itemCount: Number(row.item_count),
    canonicalArtifactId: row.canonical_artifact_id ?? null, previewRevision: row.preview_revision ?? null,
    createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    committedAt: row.committed_at == null ? null : String(row.committed_at),
    copiedPrompt: copiedPrompt(id),
  };
}

async function loadJob(connection, personId, purchaseEvidenceJobId, { lock = false } = {}) {
  const [[row]] = await connection.query(
    `${planSelect(true)} AND p.import_plan_id = ?${lock ? " FOR UPDATE" : ""}`,
    [ownerId(personId), jobId(purchaseEvidenceJobId)],
  );
  if (!row) throw purchaseError("Purchase-evidence job not found or expired.",
    "PURCHASE_EVIDENCE_JOB_NOT_FOUND", undefined, 404);
  return expandPlan(row, true);
}

export async function getPurchaseEvidenceJob({
  pool, personId, purchaseEvidenceJobId, includePreview = false, artifactRoot,
}) {
  const row = await loadJob(pool, personId, purchaseEvidenceJobId);
  if (!includePreview) return jobValue(row);
  if (!row.payload.purchases.length) return { ...jobValue(row), previewPurchases: [] };
  const ids = row.payload.purchases.map((purchase) => purchase.targetLineItemId);
  const [rows] = await pool.query(
    `SELECT li.line_item_id, t.TransactionDate, t.description
       FROM line_items li JOIN transactions t ON t.transaction_id = li.transaction_id
      WHERE t.owner_person_id = ? AND li.line_item_id IN (${ids.map(() => "?").join(", ")})`,
    [ownerId(personId), ...ids],
  );
  const postings = new Map(rows.map((posting) => [Number(posting.line_item_id), posting]));
  return { ...jobValue(row), previewPurchases: await readSavedPurchases(row, postings, personId, artifactRoot) };
}

export async function listPurchaseEvidenceJobs({ pool, personId, accountId = null, limit = 25 }) {
  const resolvedLimit = Math.min(Math.max(Number(limit) || 25, 1), 100);
  const accountFilter = accountId == null ? [] : [positiveId(accountId, "Account ID")];
  const [rows] = await pool.query(
    `${planSelect()}${accountFilter.length ? " AND a.account_id = ?" : ""}
      ORDER BY JSON_VALUE(p.summary_json, '$.updated_at') DESC, p.import_plan_id DESC LIMIT ?`,
    [ownerId(personId), ...accountFilter, resolvedLimit],
  );
  return rows.map((row) => jobValue(expandPlan(row)));
}

export async function listPurchaseEvidenceJobObjectsPage(pool, personId, {
  limit = 100, cursor = null, purchaseEvidenceJobId = null,
} = {}) {
  if (purchaseEvidenceJobId != null && cursor != null) throw purchaseError(
    "An exact job ID cannot be combined with a cursor.", "INVALID_PURCHASE_EVIDENCE_JOB_FILTER");
  const resolvedLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const id = purchaseEvidenceJobId ?? cursor;
  const [rows] = await pool.query(
    `${planSelect()}${id == null ? "" : purchaseEvidenceJobId == null ? " AND p.import_plan_id < ?" : " AND p.import_plan_id = ?"}
      ORDER BY p.import_plan_id DESC LIMIT ?`,
    [ownerId(personId), ...(id == null ? [] : [jobId(id)]), resolvedLimit + 1],
  );
  const objects = rows.slice(0, resolvedLimit).map((row) => jobValue(expandPlan(row)));
  return { objects, nextCursor: rows.length > resolvedLimit ? objects.at(-1).id : null };
}

export async function createPurchaseEvidenceJob({ pool, personId, lineItemIds }) {
  if (!Array.isArray(lineItemIds) || lineItemIds.length < 1 || lineItemIds.length > PURCHASE_EVIDENCE_MAX_TARGETS) {
    throw purchaseError(`Choose between 1 and ${PURCHASE_EVIDENCE_MAX_TARGETS} open suspense postings.`,
      "INVALID_PURCHASE_EVIDENCE_TARGETS");
  }
  const ids = [...new Set(lineItemIds.map((id) => positiveId(id, "Line item ID")))].sort((a, b) => a - b);
  if (ids.length !== lineItemIds.length) throw purchaseError("A suspense posting cannot be selected twice.",
    "DUPLICATE_PURCHASE_EVIDENCE_TARGET");
  const id = randomUUID();
  await withPoolTransaction(pool, async (connection) => {
    const placeholders = ids.map(() => "?").join(", ");
    const [rows] = await connection.query(
      `SELECT li.line_item_id, li.account_id, ${signedPostingAmount("li")} AS amount_units, li.reconciliation_state,
              a.account_currency_id, a.is_suspense, a.is_placeholder, a.archived_at, t.TransactionState, c.scale,
              EXISTS (SELECT 1 FROM line_item_evidence_links e WHERE e.line_item_id = li.line_item_id
                AND e.evidence_role = 'purchase_breakdown') AS has_purchase_breakdown,
              EXISTS (
                SELECT 1 FROM lineitems_tags_join tagged
                JOIN tags tag ON tag.tag_id = tagged.tag_id
                WHERE tagged.tagged_line_item_id = li.line_item_id AND tag.owner_person_id = ?
                  AND tag.tag_key = ? AND tag.tag_value = 'open') AS is_open
         FROM line_items li
         JOIN transactions t ON t.transaction_id = li.transaction_id
         JOIN accounts a ON a.account_id = li.account_id
         JOIN currencies c ON c.currency_id = a.account_currency_id
        WHERE t.owner_person_id = ? AND li.line_item_id IN (${placeholders})
        ORDER BY li.line_item_id FOR UPDATE`,
      [ownerId(personId), accountingQuestionTagKeys.status, ownerId(personId), ...ids],
    );
    if (rows.length !== ids.length) throw purchaseError("Every selected suspense posting must still exist.",
      "PURCHASE_EVIDENCE_TARGET_NOT_FOUND", undefined, 409);
    const accountIds = new Set(rows.map((row) => Number(row.account_id)));
    const currencyIds = new Set(rows.map((row) => Number(row.account_currency_id)));
    if (accountIds.size !== 1 || currencyIds.size !== 1 || rows.some((row) => !Boolean(row.is_suspense))) {
      throw purchaseError("All selected postings must belong to one designated suspense account and currency.",
        "PURCHASE_EVIDENCE_TARGET_SCOPE_MISMATCH");
    }
    if (rows.some((row) => row.TransactionState !== "posted" || !Boolean(row.is_open)
      || row.reconciliation_state === "reconciled" || Boolean(row.is_placeholder) || row.archived_at != null)) {
      throw purchaseError("Every selected posting must be an open, unreconciled, posted suspense question.",
        "PURCHASE_EVIDENCE_TARGET_NOT_OPEN", undefined, 409);
    }
    const accountId = Number(rows[0].account_id);
    const activeSelections = await findActivePurchaseEvidenceSelections(connection, personId, accountId, ids);
    if (activeSelections.length) throw purchaseError(
      "A selected suspense posting already belongs to an active purchase-evidence job.",
      "PURCHASE_EVIDENCE_TARGET_ALREADY_ACTIVE", {
        lineItemIds: activeSelections.map((selected) => selected.lineItemId),
        existingJobIds: [...new Set(activeSelections.map((selected) => selected.jobId))],
      }, 409);
    if (rows.some((row) => Number(row.has_purchase_breakdown))) throw purchaseError(
      "A selected posting is already an item from a receipt split.",
      "PURCHASE_EVIDENCE_TARGET_ALREADY_SPLIT", undefined, 409);
    await pruneOwnerAccountingImportPlans(connection, personId);
    const payload = {
      currencyId: Number(rows[0].account_currency_id), scale: Number(rows[0].scale),
      targets: rows.map((row) => ({ lineItemId: Number(row.line_item_id), amountUnits: String(row.amount_units) })),
      purchases: [],
    };
    const payloadJson = JSON.stringify(payload);
    const [[clock]] = await connection.query("SELECT UTC_TIMESTAMP(6) AS updated_at");
    const summary = {
      accountId, job_status: "ready", canonical_artifact_id: null, updated_at: String(clock.updated_at),
      target_count: ids.length, matched_count: 0, item_count: 0,
    };
    await connection.query(
      `INSERT INTO accounting_import_plans
        (import_plan_id, owner_person_id, import_kind, plan_status, payload_json, payload_sha256,
         preview_sha256, summary_json, expires_at)
       VALUES (?, ?, 'purchase_evidence', 'ready', ?, ?, ?, ?, UTC_TIMESTAMP(6) + INTERVAL 30 DAY)`,
      [id, ownerId(personId), payloadJson, payloadDigest(payloadJson), payloadDigest("[]"), JSON.stringify(summary)],
    );
  });
  return getPurchaseEvidenceJob({ pool, personId, purchaseEvidenceJobId: id });
}

export async function getPurchaseEvidenceTargets({ pool, personId, purchaseEvidenceJobId }) {
  const plan = await loadJob(pool, personId, purchaseEvidenceJobId);
  const targets = new Map(plan.payload.targets.map((target) => [target.lineItemId, target]));
  const ids = [...targets.keys()];
  const [rows] = await pool.query(
    `SELECT li.line_item_id, li.transaction_id, t.TransactionDate, t.description,
            GROUP_CONCAT(DISTINCT CASE WHEN other.account_id <> li.account_id THEN other.account_id END
              ORDER BY other.account_id SEPARATOR ',') AS counterpart_account_ids
       FROM line_items li JOIN transactions t ON t.transaction_id = li.transaction_id
       LEFT JOIN line_items other ON other.transaction_id = li.transaction_id
      WHERE t.owner_person_id = ? AND li.line_item_id IN (${ids.map(() => "?").join(", ")})
      GROUP BY li.line_item_id, li.transaction_id, t.TransactionDate, t.description
      ORDER BY t.TransactionDate, li.line_item_id`,
    [ownerId(personId), ...ids],
  );
  if (rows.length !== targets.size) throw purchaseError("A selected suspense posting no longer exists.",
    "PURCHASE_EVIDENCE_TARGET_CHANGED", undefined, 409);
  const [accounts] = await pool.query(
    "SELECT account_id, AccountName, parent_account_id FROM accounts WHERE owner_person_id = ? ORDER BY account_id",
    [ownerId(personId)],
  );
  const paths = accountPaths(accounts);
  return rows.map((row) => {
    const amountUnits = targets.get(Number(row.line_item_id)).amountUnits;
    const scale = plan.payload.scale;
    const currencyCode = String(plan.CurrencyAbbreviation).trim();
    return {
      objectType: "accounting.line_item", id: Number(row.line_item_id),
      sourceRef: `accounting://line-items/${row.line_item_id}`,
      displayName: `${String(row.TransactionDate)} · ${String(row.description ?? "Untitled transaction")} · ${unitsToDecimal(amountUnits, scale)} ${currencyCode}`,
      objectRole: "purchase_evidence_target",
      lineItemId: Number(row.line_item_id), transactionId: Number(row.transaction_id),
      transactionDate: String(row.TransactionDate), description: row.description == null ? null : String(row.description),
      amountUnits,
      amountDecimal: unitsToDecimal(amountUnits, scale),
      absoluteChargeDecimal: unitsToDecimal(absolute(BigInt(amountUnits)).toString(), scale),
      currencyCode, scale,
      counterpartAccounts: row.counterpart_account_ids == null ? []
        : String(row.counterpart_account_ids).split(",").map((accountId) =>
          paths.get(Number(accountId)) ?? accountId),
    };
  });
}

export async function startPurchaseEvidenceJob({ pool, personId, purchaseEvidenceJobId }) {
  const job = await withPoolTransaction(pool, async (connection) => {
    const row = await loadJob(connection, personId, purchaseEvidenceJobId, { lock: true });
    if (row.job_status === "ready") {
      await savePlan(connection, personId, row, row.payload, "processing");
    } else if (row.job_status !== "processing") {
      throw purchaseError(row.job_status === "preview_ready"
        ? "This purchase-evidence job already has a pending preview."
        : "This purchase-evidence job is already committed.",
      row.job_status === "preview_ready" ? "PURCHASE_EVIDENCE_PREVIEW_ALREADY_READY"
        : "PURCHASE_EVIDENCE_ALREADY_COMMITTED", undefined, 409);
    }
    return getPurchaseEvidenceJob({ pool: connection, personId,
      purchaseEvidenceJobId: row.purchase_evidence_job_id });
  });
  return { job, targets: await getPurchaseEvidenceTargets({ pool, personId, purchaseEvidenceJobId }) };
}

export async function restartPurchaseEvidenceJob({ pool, personId, purchaseEvidenceJobId }) {
  return withPoolTransaction(pool, async (connection) => {
    const row = await loadJob(connection, personId, purchaseEvidenceJobId, { lock: true });
    if (row.job_status === "committed") throw purchaseError(
      "Committed purchase evidence cannot be restarted because its item lines are already in the ledger.",
      "COMMITTED_PURCHASE_EVIDENCE_RESTART_FORBIDDEN", undefined, 409);
    const removedCanonicalArtifactId = row.canonical_artifact_id == null
      ? null : String(row.canonical_artifact_id);
    const { currencyId, scale, targets } = row.payload;
    await savePlan(connection, personId, row, { currencyId, scale, targets, purchases: [] }, "ready");
    return {
      job: await getPurchaseEvidenceJob({ pool: connection, personId,
        purchaseEvidenceJobId: row.purchase_evidence_job_id }),
      removedCanonicalArtifactId,
    };
  });
}

export function normalizePurchaseEvidenceRecord(record, scale) {
  const targetLineItemId = positiveId(record.target_line_item_id, "Target line item ID");
  const charge = BigInt(decimalToUnits(String(record.charge_amount_decimal), scale));
  const tax = BigInt(decimalToUnits(String(record.tax_amount_decimal), scale));
  if (charge <= 0n || tax < 0n) throw purchaseError("Charge must be positive and tax cannot be negative.",
    "INVALID_PURCHASE_EVIDENCE_AMOUNT", { targetLineItemId });
  if (!Array.isArray(record.sources) || record.sources.length < 1 || record.sources.length > 20) {
    throw purchaseError("Each purchase requires 1 through 20 evidence sources.",
      "INVALID_PURCHASE_EVIDENCE_RECORD", { targetLineItemId });
  }
  if (!Array.isArray(record.items) || record.items.length < 1 || record.items.length > 500) {
    throw purchaseError("Each purchase requires 1 through 500 item lines.",
      "INVALID_PURCHASE_EVIDENCE_RECORD", { targetLineItemId });
  }
  if (!Array.isArray(record.adjustments) || record.adjustments.length > 100) {
    throw purchaseError("Each purchase requires an adjustments array containing at most 100 entries.",
      "INVALID_PURCHASE_EVIDENCE_RECORD", { targetLineItemId });
  }
  const items = record.items.map((item, index) => {
    const preTax = BigInt(decimalToUnits(String(item.pre_tax_amount_decimal), scale));
    if (preTax < 0n) throw purchaseError("Item pre-tax amounts cannot be negative.",
      "INVALID_PURCHASE_EVIDENCE_AMOUNT", { targetLineItemId, itemIndex: index });
    return {
      sourceItemId: boundedText(item.source_item_id, 255, "Source item ID"),
      description: boundedText(item.description, 16000, "Item description", { required: true }),
      quantityDecimal: boundedText(item.quantity_decimal, 128, "Item quantity"), preTax,
    };
  });
  const adjustments = record.adjustments.map((adjustment) => ({
    kind: String(adjustment.kind),
    description: boundedText(adjustment.description, 1024, "Adjustment description", { required: true }),
    amount: BigInt(decimalToUnits(String(adjustment.amount_decimal), scale)),
  }));
  const subtotal = items.reduce((sum, item) => sum + item.preTax, 0n);
  const adjustmentTotal = adjustments.reduce((sum, adjustment) => sum + adjustment.amount, 0n);
  if (subtotal + tax + adjustmentTotal !== charge) throw purchaseError(
    "Item pre-tax amounts plus receipt tax and explicit adjustments must exactly equal the selected charge.",
    "PURCHASE_EVIDENCE_RECEIPT_DOES_NOT_TOTAL", {
      targetLineItemId, subtotalUnits: subtotal.toString(), taxUnits: tax.toString(),
      adjustmentUnits: adjustmentTotal.toString(), chargeUnits: charge.toString(),
    });
  const taxAllocations = allocateProportionally(tax, items.map((item) => item.preTax));
  const adjustmentAllocations = items.map(() => 0n);
  for (const adjustment of adjustments) {
    const allocated = allocateSignedProportionally(adjustment.amount, items.map((item) => item.preTax));
    allocated.forEach((value, index) => { adjustmentAllocations[index] += value; });
  }
  const normalizedItems = items.map((item, index) => ({ ...item,
    allocatedTax: taxAllocations[index], allocatedAdjustment: adjustmentAllocations[index],
    finalAmount: item.preTax + taxAllocations[index] + adjustmentAllocations[index] }));
  if (normalizedItems.some((item) => item.finalAmount < 0n)) throw purchaseError(
    "Receipt adjustments cannot make an allocated item amount negative.",
    "PURCHASE_EVIDENCE_NEGATIVE_ITEM_TOTAL", { targetLineItemId });
  return {
    targetLineItemId, charge, tax, adjustments,
    merchant: boundedText(record.merchant, 1024, "Merchant"),
    purchaseDate: record.purchase_date == null ? null : String(record.purchase_date),
    sources: record.sources.map((source) => ({
      kind: String(source.kind), sourceRef: boundedText(source.source_ref, 2048, "Source reference", { required: true }),
      sourceRecordId: boundedText(source.source_record_id, 255, "Source record ID"),
      displayName: boundedText(source.display_name, 1024, "Source display name"),
    })),
    items: normalizedItems,
  };
}

export async function submitPurchaseEvidencePreview({
  pool, personId, purchaseEvidenceJobId, canonicalArtifactId, artifactSha256, records,
}) {
  if (!/^[0-9a-f]{64}$/u.test(artifactSha256 ?? "")) throw purchaseError(
    "The artifact checksum is missing.", "INVALID_PURCHASE_EVIDENCE_ARTIFACT");
  if (!Array.isArray(records) || records.length < 1 || records.length > PURCHASE_EVIDENCE_MAX_TARGETS) {
    throw purchaseError(`Submit between 1 and ${PURCHASE_EVIDENCE_MAX_TARGETS} matched purchase records.`,
      "INVALID_PURCHASE_EVIDENCE_BATCH");
  }
  return withPoolTransaction(pool, async (connection) => {
    const row = await loadJob(connection, personId, purchaseEvidenceJobId, { lock: true });
    if (row.job_status === "preview_ready") {
      if (row.canonical_artifact_id !== canonicalArtifactId || row.payload.artifactSha256 !== artifactSha256) {
        throw purchaseError("This job is already bound to a different purchase-evidence artifact.",
          "PURCHASE_EVIDENCE_PREVIEW_BINDING_CONFLICT", undefined, 409);
      }
      return getPurchaseEvidenceJob({ pool: connection, personId,
        purchaseEvidenceJobId: row.purchase_evidence_job_id });
    }
    if (row.job_status !== "processing") throw purchaseError("Start this purchase-evidence job before submitting evidence.",
      "PURCHASE_EVIDENCE_JOB_NOT_PROCESSING", undefined, 409);
    const selectedIds = new Set(row.payload.targets.map((target) => target.lineItemId));
    const targets = await lockPurchaseTargets(connection, personId, row.payload.targets);
    const normalized = records.map((record) => normalizePurchaseEvidenceRecord(record, row.payload.scale));
    const itemCount = normalized.reduce((sum, record) => sum + record.items.length, 0);
    if (itemCount > PURCHASE_EVIDENCE_MAX_ITEMS) throw purchaseError(
      `A purchase-evidence preview may contain at most ${PURCHASE_EVIDENCE_MAX_ITEMS} item lines.`,
      "PURCHASE_EVIDENCE_ITEM_LIMIT", { itemCount, maximum: PURCHASE_EVIDENCE_MAX_ITEMS });
    if (new Set(normalized.map((record) => record.targetLineItemId)).size !== normalized.length) {
      throw purchaseError("A selected suspense posting may appear only once in the artifact.",
        "DUPLICATE_PURCHASE_EVIDENCE_TARGET");
    }
    for (const record of normalized) {
      const target = targets.get(record.targetLineItemId);
      if (!selectedIds.has(record.targetLineItemId)) throw purchaseError("Evidence targeted a line outside this job's exact selection.",
        "PURCHASE_EVIDENCE_TARGET_NOT_SELECTED", { lineItemId: record.targetLineItemId });
      checkPurchaseTarget(row, target, record.targetLineItemId);
      if (absolute(BigInt(target.amount_units)) !== record.charge) throw purchaseError(
        "The evidence charge must exactly equal the selected suspense posting magnitude.",
        "PURCHASE_EVIDENCE_CHARGE_MISMATCH", {
          lineItemId: record.targetLineItemId, expectedUnits: absolute(BigInt(target.amount_units)).toString(),
          receivedUnits: record.charge.toString(),
        });
    }
    const purchases = normalized.map((record) =>
      ({ targetLineItemId: record.targetLineItemId, itemCount: record.items.length, resultingLineItemIds: [] }));
    await savePlan(connection, personId, row, { ...row.payload, purchases, artifactSha256, previewRevision: randomUUID() },
      "preview_ready", canonicalArtifactId);
    return getPurchaseEvidenceJob({ pool: connection, personId,
      purchaseEvidenceJobId: row.purchase_evidence_job_id });
  });
}

async function readSavedPurchases(plan, postings, personId, artifactRoot) {
  const uploaded = await readCompleteArtifact({ artifactRoot, personId, artifactId: plan.canonical_artifact_id });
  if (payloadDigest(uploaded.bytes) !== plan.payload.artifactSha256) throw purchaseError(
    "The saved purchase-evidence artifact changed after preview.", "PURCHASE_EVIDENCE_PLAN_INVALID", undefined, 409);
  const records = parseCanonicalStatementArtifact(uploaded.bytes, uploaded.artifact.media_type);
  const savedPurchases = new Map(plan.payload.purchases.map((purchase) => [purchase.targetLineItemId, purchase]));
  let itemId = 0;
  return records.map((raw) => {
    const record = normalizePurchaseEvidenceRecord(raw, plan.payload.scale);
    const posting = postings.get(record.targetLineItemId);
    const saved = savedPurchases.get(record.targetLineItemId);
    return {
      targetLineItemId: record.targetLineItemId, merchant: record.merchant, purchaseDate: record.purchaseDate,
      transactionDate: posting?.TransactionDate ?? "", transactionDescription: posting?.description ?? null,
      chargeAmountUnits: record.charge.toString(), taxAmountUnits: record.tax.toString(),
      sources: record.sources,
      adjustments: record.adjustments.map(({ amount, ...adjustment }) =>
        ({ ...adjustment, amountUnits: amount.toString() })),
      items: record.items.map((item, index) => ({
        purchaseEvidenceItemId: ++itemId, sourceItemId: item.sourceItemId,
        description: item.description, quantityDecimal: item.quantityDecimal,
        preTaxAmountUnits: item.preTax.toString(), allocatedTaxAmountUnits: item.allocatedTax.toString(),
        allocatedAdjustmentAmountUnits: item.allocatedAdjustment.toString(),
        finalAmountUnits: item.finalAmount.toString(), resultingLineItemId: saved.resultingLineItemIds[index] ?? null,
      })),
    };
  }).sort((left, right) => left.transactionDate.localeCompare(right.transactionDate)
    || left.targetLineItemId - right.targetLineItemId);
}

async function lockPurchaseTargets(connection, personId, targets) {
  const [rows] = await connection.query(
    `SELECT li.line_item_id, ${signedPostingAmount("li")} AS amount_units,
            ${signedPostingValue("li")} AS value_units, li.account_id, li.transaction_id,
            li.reconciliation_state, t.TransactionState, t.TransactionDate, t.description,
            a.account_currency_id, a.is_suspense, c.scale,
            EXISTS (SELECT 1 FROM lineitems_tags_join tagged JOIN tags tag ON tag.tag_id = tagged.tag_id
                     WHERE tagged.tagged_line_item_id = li.line_item_id AND tag.owner_person_id = ?
                       AND tag.tag_key = ? AND tag.tag_value = 'open') AS is_open
       FROM line_items li JOIN transactions t ON t.transaction_id = li.transaction_id
       JOIN accounts a ON a.account_id = li.account_id AND a.owner_person_id = t.owner_person_id
       JOIN currencies c ON c.currency_id = a.account_currency_id
      WHERE t.owner_person_id = ? AND li.line_item_id IN (${targets.map(() => "?").join(", ")})
      ORDER BY li.line_item_id FOR UPDATE`,
    [ownerId(personId), accountingQuestionTagKeys.status, ownerId(personId), ...targets.map((target) => target.lineItemId)],
  );
  const frozenAmounts = new Map(targets.map(({ lineItemId, amountUnits }) => [lineItemId, amountUnits]));
  return new Map(rows.map((row) => [Number(row.line_item_id), {
    ...row, original_amount_units: frozenAmounts.get(Number(row.line_item_id)),
  }]));
}

function checkPurchaseTarget(plan, target, lineItemId) {
  if (!target || String(target.original_amount_units) !== String(target.amount_units)
      || Number(target.account_id) !== Number(plan.suspense_account_id)
      || Number(target.account_currency_id) !== plan.payload.currencyId
      || Number(target.scale) !== plan.payload.scale
      || !Number(target.is_suspense) || !Number(target.is_open)
      || target.TransactionState !== "posted" || target.reconciliation_state === "reconciled") {
    throw purchaseError("A selected suspense posting changed after this job was created.",
      "PURCHASE_EVIDENCE_TARGET_CHANGED", { lineItemId }, 409);
  }
}

async function linkPurchaseEvidence(connection, personId, evidenceRoot, job, purchase) {
  const references = new Map();
  for (const source of purchase.sources) {
    const match = /^accounting:\/\/evidence-files\/([1-9][0-9]*)$/u.exec(source.sourceRef);
    if (match && Number.isSafeInteger(Number(match[1]))) references.set(Number(match[1]), source.sourceRecordId);
  }
  const sourceIds = [...references.keys()];
  const [sources] = sourceIds.length ? await connection.query(
    `SELECT evidence_file_id FROM accounting_evidence_files
      WHERE owner_person_id = ? AND evidence_file_id IN (${sourceIds.map(() => "?").join(", ")})`,
    [personId, ...sourceIds],
  ) : [[]];
  const report = await storeAccountingEvidence({
    db: connection, evidenceRoot, personId,
    fileName: `Receipt breakdown for posting ${purchase.targetLineItemId}.json`,
    mediaType: "text/plain",
    bytes: Buffer.from(JSON.stringify({
      schema: "accounting://schemas/committed-purchase-breakdown/v1",
      currencyCode: String(job.CurrencyAbbreviation).trim(), scale: job.payload.scale, purchase,
    }, null, 2)),
  });
  const fileLinks = [{ id: report.evidence_file_id, role: "purchase_breakdown", sourceRecordId: null },
    ...sources.map(({ evidence_file_id: id }) =>
      ({ id, role: "source_receipt", sourceRecordId: references.get(Number(id))?.slice(0, 128) ?? null }))];
  const links = purchase.items.flatMap((item) => fileLinks.map((file) => [
    file.id, item.resultingLineItemId, file.role,
    file.role === "purchase_breakdown" ? String(item.purchaseEvidenceItemId) : file.sourceRecordId,
  ]));
  await connection.query(
    `INSERT INTO line_item_evidence_links (evidence_file_id, line_item_id, evidence_role, source_record_id) VALUES ?`,
    [links],
  );
}

async function replaceQuestionTag(connection, personId, lineItemId, key, value) {
  await connection.query(
    `DELETE tagged FROM lineitems_tags_join tagged
       JOIN tags tag ON tag.tag_id = tagged.tag_id
      WHERE tagged.tagged_line_item_id = ? AND tag.owner_person_id = ? AND tag.tag_key = ?`,
    [lineItemId, personId, key],
  );
  if (value != null) await attachTags(connection, personId, lineItemId, [{ key, value }]);
}

function itemQuestion(description, merchant) {
  return `Which final account should receive ${JSON.stringify(description)}${merchant ? ` from ${merchant}` : ""}? The amount includes its proportional share of receipt sales tax.`;
}

export async function commitPurchaseEvidenceJob({
  pool, personId, purchaseEvidenceJobId, previewRevision, artifactRoot, evidenceRoot,
}) {
  return withPoolTransaction(pool, async (connection) => {
    const row = await loadJob(connection, personId, purchaseEvidenceJobId, { lock: true });
    if (!previewRevision || row.payload.previewRevision !== previewRevision) throw purchaseError(
      "Review and approve the current purchase-evidence preview before applying item splits.",
      "PURCHASE_EVIDENCE_PREVIEW_BINDING_CONFLICT", undefined, 409);
    if (row.job_status === "committed") return {
      job: jobValue(row), changed: false, matchedChargeCount: Number(row.matched_count),
      createdLineCount: Number(row.item_count) - Number(row.matched_count),
      resultingItemCount: Number(row.item_count),
    };
    if (row.job_status !== "preview_ready") throw purchaseError("This job does not have a purchase-evidence preview to commit.",
      "PURCHASE_EVIDENCE_PREVIEW_NOT_READY", undefined, 409);
    const { targets } = row.payload;
    const matchedIds = new Set(row.payload.purchases.map((purchase) => purchase.targetLineItemId));
    const postings = await lockPurchaseTargets(connection, personId,
      targets.filter((target) => matchedIds.has(target.lineItemId)));
    for (const id of matchedIds) checkPurchaseTarget(row, postings.get(id), id);
    const purchases = await readSavedPurchases(row, postings, personId, artifactRoot);
    const affectedTransactions = new Set();
    let createdLineCount = 0;
    for (const purchase of purchases) {
      const posting = postings.get(purchase.targetLineItemId);
      const { items } = purchase;
      const originalAmount = BigInt(posting.original_amount_units);
      const amountSign = originalAmount < 0n ? -1n : 1n;
      const originalValue = posting.value_units == null ? null : BigInt(posting.value_units);
      const valueAllocations = originalValue == null ? null
        : allocateProportionally(absolute(originalValue), items.map((item) => BigInt(item.finalAmountUnits)));
      const valueSign = originalValue != null && originalValue < 0n ? -1n : 1n;
      for (const [index, item] of items.entries()) {
        const amountUnits = BigInt(item.finalAmountUnits) * amountSign;
        const valueUnits = valueAllocations == null ? null : valueAllocations[index] * valueSign;
        const sourceId = `purchase-evidence:${row.purchase_evidence_job_id}:${item.purchaseEvidenceItemId}`;
        const storedUnits = postingStorageUnits(amountUnits, valueUnits);
        const prompt = itemQuestion(item.description, purchase.merchant);
        if (index === 0) {
          item.resultingLineItemId = purchase.targetLineItemId;
          await connection.query(
            `UPDATE line_items SET side = ?, amount_magnitude_units = ?, value_magnitude_units = ?, memo = ?, source_id = ?
              WHERE line_item_id = ?`,
            [...storedUnits, item.description, sourceId, item.resultingLineItemId],
          );
          await replaceQuestionTag(connection, personId, item.resultingLineItemId, accountingQuestionTagKeys.prompt, prompt);
        } else {
          const [inserted] = await connection.query(
            `INSERT INTO line_items
              (transaction_id, side, amount_magnitude_units, value_magnitude_units, memo, account_id, source_id)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [Number(posting.transaction_id), ...storedUnits, item.description, Number(posting.account_id), sourceId],
          );
          item.resultingLineItemId = Number(inserted.insertId);
          await attachTags(connection, personId, item.resultingLineItemId, accountingQuestionTags({ audience: "human", prompt }));
          createdLineCount += 1;
        }
      }
      await linkPurchaseEvidence(connection, ownerId(personId), evidenceRoot, row, purchase);
      affectedTransactions.add(Number(posting.transaction_id));
    }
    for (const transactionId of affectedTransactions) {
      await connection.query(
        "UPDATE transactions SET UpdatedAt = CURRENT_TIMESTAMP() WHERE transaction_id = ? AND owner_person_id = ?",
        [transactionId, ownerId(personId)],
      );
      await validateTransaction(connection, transactionId, ownerId(personId), { lock: true });
    }
    const committed = purchases.map((purchase) => ({
      targetLineItemId: purchase.targetLineItemId, itemCount: purchase.items.length,
      resultingLineItemIds: purchase.items.map((item) => item.resultingLineItemId),
    }));
    await savePlan(connection, personId, row, { ...row.payload, purchases: committed }, "committed", row.canonical_artifact_id);
    return {
      job: await getPurchaseEvidenceJob({ pool: connection, personId, purchaseEvidenceJobId }),
      changed: true, matchedChargeCount: purchases.length, createdLineCount,
      resultingItemCount: purchases.length + createdLineCount,
    };
  });
}
