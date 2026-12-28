import { createHash, randomUUID } from "node:crypto";
import { withPoolTransaction } from "./db.js";
import {
  bindArtifactToImportJob,
  parseCanonicalTransactionArtifact,
  readCompleteArtifact,
} from "./artifact-upload.js";
import {
  analyzeTransactionImport,
  insertImportedTransaction,
  normalizeTransactionImport,
  transactionValuationSignature,
} from "./transaction-import.js";
import { SIGNED_DECIMAL_INPUT_PATTERN, SIGNED_DECIMAL_INPUT_PATTERN_SOURCE } from "./money.js";

export const TRANSACTION_IMPORT_CANONICAL_SCHEMA_URI =
  "accounting://schemas/transaction-import-record/v1";

export const transactionImportCanonicalJsonSchema = Object.freeze({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: TRANSACTION_IMPORT_CANONICAL_SCHEMA_URI,
  title: "Canonical transaction import line record",
  description: "One source-neutral line item. Records are grouped by transaction_external_id before accounting validation.",
  type: "object",
  additionalProperties: false,
  required: [
    "transaction_external_id",
    "transaction_date",
    "valuation_currency_code",
    "account_full_name",
    "amount_decimal",
  ],
  properties: {
    transaction_external_id: { type: "string", minLength: 1, maxLength: 128 },
    source_at: { description: "Exact UTC instant for this posting, independent of the accounting date.",
      type: ["string", "null"], pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?Z$" },
    line_external_id: { type: ["string", "null"], minLength: 1, maxLength: 128 },
    transaction_date: { type: "string", format: "date", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    transaction_at: { description: "Optional exact source UTC instant, stored separately from the accounting date. Null means only the accounting date is known; rate lookup then uses midnight UTC on that date.",
      type: ["string", "null"], pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?Z$" },
    description: { type: ["string", "null"], maxLength: 16000 },
    valuation_currency_code: { type: "string", minLength: 1, maxLength: 50 },
    fee_account_full_name: { description: "Existing postable expense account in the valuation currency for an automatically derived cash-conversion residual fee.",
      type: ["string", "null"], minLength: 1, maxLength: 4096 },
    account_full_name: { type: "string", minLength: 1, maxLength: 4096 },
    amount_decimal: { description: "Exact signed account-currency quantity; must fit the account currency's scale.",
      type: "string", pattern: SIGNED_DECIMAL_INPUT_PATTERN_SOURCE, maxLength: 128 },
    value_decimal: {
      description: "Optional source valuation. Accounting replaces it with the nearest reference-rate valuation when one exists, using the exact account-currency amount and reciprocal ratio in either direction. Without a reference rate, a foreign line needs this value; Accounting rounds it half-up to the valuation currency scale. A native-currency account always uses its exact amount.",
      type: ["string", "null"],
      pattern: SIGNED_DECIMAL_INPUT_PATTERN_SOURCE,
      maxLength: 128,
    },
    memo: { type: ["string", "null"], maxLength: 16000 },
    question_audience: {
      description: "Optional unresolved-classification audience, such as accountant or human. Supply question_prompt with it.",
      type: ["string", "null"], minLength: 1, maxLength: 50,
    },
    question_prompt: {
      description: "Optional unresolved classification or evidence question attached to this suspense line. Supply question_audience with it.",
      type: ["string", "null"], minLength: 1, maxLength: 16000,
    },
    reconciliation_state: {
      description: "Optional initial line state. Use cleared only for an exact authoritative statement line.",
      type: "string", enum: ["unreconciled", "cleared"],
    },
  },
});

export const anchoredImportCanonicalJsonSchema = Object.freeze({
  ...transactionImportCanonicalJsonSchema,
  $id: "accounting://schemas/anchored-import-record/v1",
  title: "Canonical related-accounts import posting",
  properties: {
    ...transactionImportCanonicalJsonSchema.properties,
    replace_suspense_line_id: {
      type: ["integer", "null"], minimum: 1,
      description: "Exact open suspense split to replace. Repeat the same ID on each record of the transaction.",
    },
  },
});

function jobError(message, code, details = undefined, status = 400) {
  return Object.assign(new Error(message), { message, code, details, status });
}

function hashJson(value) {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function requiredText(value, field, maximum) {
  const text = String(value ?? "").trim();
  if (!text) throw jobError(`${field} is required.`, `${field.toUpperCase().replaceAll(" ", "_")}_REQUIRED`);
  if ([...text].length > maximum) throw jobError(`${field} cannot exceed ${maximum} characters.`, `${field.toUpperCase().replaceAll(" ", "_")}_TOO_LONG`);
  return text;
}

function parseJson(value, label) {
  try {
    return JSON.parse(String(value));
  } catch {
    throw jobError(`Stored ${label} is invalid.`, "IMPORT_JOB_STATE_CONFLICT", undefined, 500);
  }
}

const USER_EXCLUDED_ERROR_CODE = "USER_EXCLUDED";

function exceptionResolution(errors) {
  const exclusion = [...(errors ?? [])].reverse().find((error) => error?.code === USER_EXCLUDED_ERROR_CODE);
  return exclusion ? {
    status: "excluded",
    reason: String(exclusion.details?.reason ?? ""),
    resolved_at: exclusion.details?.excluded_at ?? null,
  } : { status: "unresolved", reason: null, resolved_at: null };
}

function validationErrors(errors) {
  return (errors ?? []).filter((error) => error?.code !== USER_EXCLUDED_ERROR_CODE);
}

function sourceIdentity(job, transactionExternalId, records) {
  return {
    source_system: String(job.source_system),
    source_file: {
      sha256: String(job.source_file_sha256),
      name: job.source_file_name == null ? null : String(job.source_file_name),
    },
    transaction_external_id: transactionExternalId,
    line_external_ids: records.map((record) => record.line_external_id ?? null),
  };
}

const canonicalRecordFields = new Set(Object.keys(transactionImportCanonicalJsonSchema.properties));

function canonicalRecordSchemaErrors(record, sourceOrdinal, anchored) {
  const errors = [];
  const details = { source_record_index: sourceOrdinal };
  if (record == null || typeof record !== "object" || Array.isArray(record)) return [{
    code: "INVALID_CANONICAL_RECORD_TYPE",
    message: "Each canonical source record must be a JSON object.",
    details,
  }];
  const unexpected = Object.keys(record).filter((field) => !canonicalRecordFields.has(field) && !(anchored && field === "replace_suspense_line_id"));
  if (unexpected.length) errors.push({
    code: "UNEXPECTED_CANONICAL_FIELDS",
    message: "The canonical record contains fields outside the authoritative JSON Schema.",
    details: { ...details, fields: unexpected },
  });
  const stringField = (field, { required = false, nullable = false, minimum = 0, maximum, pattern } = {}) => {
    if (!Object.hasOwn(record, field)) {
      if (required) errors.push({ code: "CANONICAL_FIELD_REQUIRED", message: `${field} is required.`,
        details: { ...details, field } });
      return;
    }
    const value = record[field];
    if (nullable && value === null) return;
    if (typeof value !== "string" || (required && value.length === 0)) {
      errors.push({ code: "INVALID_CANONICAL_FIELD_TYPE", message: `${field} must be a string${nullable ? " or null" : ""}.`,
        details: { ...details, field } });
      return;
    }
    if ([...value].length < minimum) errors.push({ code: "CANONICAL_FIELD_TOO_SHORT",
      message: `${field} must contain at least ${minimum} character.`, details: { ...details, field, minimum } });
    if ([...value].length > maximum) errors.push({ code: "CANONICAL_FIELD_TOO_LONG",
      message: `${field} cannot exceed ${maximum} characters.`, details: { ...details, field, maximum } });
    if (pattern && !pattern.test(value)) errors.push({ code: "INVALID_CANONICAL_FIELD_FORMAT",
      message: `${field} has an invalid format.`, details: { ...details, field } });
  };
  if (anchored && record.replace_suspense_line_id != null
    && (!Number.isSafeInteger(record.replace_suspense_line_id) || record.replace_suspense_line_id < 1)) {
    errors.push({ code: "INVALID_SUSPENSE_LINE_ID", message: "replace_suspense_line_id must be a positive integer.",
      details: { ...details, field: "replace_suspense_line_id" } });
  }
  stringField("transaction_external_id", { required: true, minimum: 1, maximum: 128 });
  stringField("line_external_id", { nullable: true, minimum: 1, maximum: 128 });
  stringField("transaction_date", { required: true, maximum: 10, pattern: /^\d{4}-\d{2}-\d{2}$/ });
  stringField("transaction_at", { nullable: true, maximum: 24,
    pattern: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/ });
  stringField("source_at", { nullable: true, maximum: 24,
    pattern: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/ });
  stringField("description", { nullable: true, maximum: 16000 });
  stringField("valuation_currency_code", { required: true, minimum: 1, maximum: 50 });
  stringField("fee_account_full_name", { nullable: true, minimum: 1, maximum: 4096 });
  stringField("account_full_name", { required: true, minimum: 1, maximum: 4096 });
  stringField("amount_decimal", { required: true, maximum: 128, pattern: SIGNED_DECIMAL_INPUT_PATTERN });
  stringField("value_decimal", { nullable: true, maximum: 128, pattern: SIGNED_DECIMAL_INPUT_PATTERN });
  stringField("memo", { nullable: true, maximum: 16000 });
  stringField("question_audience", { nullable: true, minimum: 1, maximum: 50 });
  stringField("question_prompt", { nullable: true, minimum: 1, maximum: 16000 });
  stringField("reconciliation_state", { maximum: 12 });
  if (record.reconciliation_state != null
      && !new Set(["unreconciled", "cleared"]).has(record.reconciliation_state)) errors.push({
    code: "INVALID_INITIAL_RECONCILIATION_STATE",
    message: "reconciliation_state must be unreconciled or cleared.",
    details: { ...details, field: "reconciliation_state" },
  });
  const hasQuestionAudience = typeof record.question_audience === "string" && record.question_audience.length > 0;
  const hasQuestionPrompt = typeof record.question_prompt === "string" && record.question_prompt.length > 0;
  if (hasQuestionAudience !== hasQuestionPrompt) errors.push({
    code: "INCOMPLETE_ACCOUNTING_QUESTION",
    message: "question_audience and question_prompt must be supplied together.",
    details: { ...details, fields: ["question_audience", "question_prompt"] },
  });
  return errors;
}

export function groupCanonicalTransactionRecords(records, { anchored = false } = {}) {
  const groups = new Map();
  records.forEach((record, sourceOrdinal) => {
    const externalId = String(record?.transaction_external_id ?? "").trim();
    const key = externalId || `__invalid_${sourceOrdinal}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({
      record: record == null || typeof record !== "object" || Array.isArray(record)
        ? record
        : { ...record, transaction_external_id: externalId },
      recordObject: record == null || typeof record !== "object" || Array.isArray(record) ? {} : record,
      schemaErrors: canonicalRecordSchemaErrors(record, sourceOrdinal, anchored),
    });
  });
  return [...groups.entries()].map(([externalId, groupedRecords]) => {
    const canonicalRecords = groupedRecords.map(({ record }) => record);
    const recordObjects = groupedRecords.map(({ recordObject }) => recordObject);
    const first = recordObjects[0];
    const errors = groupedRecords.flatMap(({ schemaErrors }) => schemaErrors);
    if (!externalId) errors.push({ code: "TRANSACTION_EXTERNAL_ID_REQUIRED", message: "transaction_external_id is required." });
    for (const field of ["transaction_date", "transaction_at", "description", "valuation_currency_code",
      "fee_account_full_name", ...(anchored ? ["replace_suspense_line_id"] : [])]) {
      const values = new Set(recordObjects.map((record) => JSON.stringify(record[field] ?? null)));
      if (values.size > 1) errors.push({
        code: "INCONSISTENT_TRANSACTION_CONTEXT",
        message: `${field} must be identical on every record in transaction ${JSON.stringify(externalId)}.`,
        details: { field, values: [...values].map((value) => JSON.parse(value)) },
      });
    }
    return {
      externalId,
      canonicalRecords,
      errors,
      transaction: {
        externalId,
        ...(anchored ? { replaceSuspenseLineId: first?.replace_suspense_line_id } : {}),
        transactionDate: first?.transaction_date,
        transactionAt: first?.transaction_at ?? null,
        description: first?.description ?? null,
        valuationCurrencyCode: first?.valuation_currency_code,
        feeAccountFullName: first?.fee_account_full_name ?? null,
        lineItems: recordObjects.map((record) => ({
          externalId: record.line_external_id ?? null,
          sourceAt: record.source_at,
          accountFullName: record.account_full_name,
          amountDecimal: record.amount_decimal,
          valueDecimal: record.value_decimal,
          memo: record.memo ?? null,
          question: record.question_audience && record.question_prompt ? {
            audience: record.question_audience,
            prompt: record.question_prompt,
          } : null,
          reconciliationState: record.reconciliation_state ?? "unreconciled",
        })),
      },
    };
  });
}

function normalizationIssue(error) {
  return { code: String(error?.code ?? "INVALID_CANONICAL_TRANSACTION"), message: String(error?.message ?? "The canonical transaction is invalid."),
    ...(error?.details === undefined ? {} : { details: error.details }) };
}

async function analyzeGroups(connection, personId, sourceSystem, groups, lock) {
  const immediatelyRejected = [];
  const transactions = [];
  for (const group of groups) {
    if (group.errors.length) {
      immediatelyRejected.push({ group, errors: group.errors });
      continue;
    }
    try {
      const normalized = normalizeTransactionImport({ sourceSystem, transactions: [group.transaction] });
      transactions.push(normalized.transactions[0]);
    } catch (error) {
      immediatelyRejected.push({ group, errors: [normalizationIssue(error)] });
    }
  }
  const analyzed = transactions.length
    ? await analyzeTransactionImport(connection, personId, {
      sourceSystem,
      transactions,
      submittedTransactionCount: transactions.length,
      submittedLineItemCount: transactions.reduce((sum, transaction) => sum + transaction.lineItems.length, 0),
      duplicateInputTransactionCount: 0,
      conflictingExternalIds: [],
    }, lock)
    : [];
  const groupsById = new Map(groups.map((group) => [group.externalId, group]));
  return [
    ...analyzed.map((entry) => ({ ...entry, group: groupsById.get(entry.input.externalId) })),
    ...immediatelyRejected.map(({ group, errors }) => ({ input: group.transaction, group, errors, status: "rejected" })),
  ];
}

function exceptionValue(job, entry) {
  const group = entry.group;
  const errors = entry.errors ?? [];
  return {
    error_codes: validationErrors(errors).map((error) => error.code),
    errors: validationErrors(errors),
    resolution: exceptionResolution(errors),
    source_identity: sourceIdentity(job, group.externalId, group.canonicalRecords),
    canonical_records: group.canonicalRecords,
    transaction_context: group.transaction,
  };
}

async function loadJob(connection, personId, importJobId, lock = false) {
  const [rows] = await connection.query(
    `SELECT import_job_id, owner_person_id, source_system, source_file_sha256,
            source_file_name, expected_record_count, job_status, preview_sha256,
            result_json, committed_at, created_at, updated_at
       FROM accounting_transaction_import_jobs
      WHERE import_job_id = ? AND owner_person_id = ?${lock ? " FOR UPDATE" : ""}`,
    [importJobId, personId],
  );
  if (!rows[0]) throw jobError("Transaction import job not found.", "IMPORT_JOB_NOT_FOUND", undefined, 404);
  return rows[0];
}

async function aggregateProgress(connection, job, newlyStagedRecords = 0) {
  const [rows] = await connection.query(
    `SELECT
       COALESCE(SUM(CASE WHEN item_status IN ('staged','committed') THEN source_record_count ELSE 0 END), 0) AS staged_records,
       COALESCE(SUM(CASE WHEN item_status = 'staged' THEN source_record_count ELSE 0 END), 0) AS pending_staged_records,
       COALESCE(SUM(CASE WHEN item_status = 'committed' THEN source_record_count ELSE 0 END), 0) AS committed_records,
       COALESCE(SUM(CASE WHEN item_status = 'reused' THEN source_record_count ELSE 0 END), 0) AS reused_records,
       COALESCE(SUM(CASE WHEN item_status = 'exception' THEN source_record_count ELSE 0 END), 0) AS exception_records,
       COALESCE(SUM(CASE WHEN item_status = 'exception' AND errors_json LIKE '%\"code\":\"USER_EXCLUDED\"%'
                         THEN source_record_count ELSE 0 END), 0) AS excluded_records,
       COALESCE(SUM(source_record_count), 0) AS received_records,
       COALESCE(SUM(CASE WHEN item_status IN ('staged','committed') THEN 1 ELSE 0 END), 0) AS staged_transactions,
       COALESCE(SUM(CASE WHEN item_status = 'staged' THEN 1 ELSE 0 END), 0) AS pending_staged_transactions,
       COALESCE(SUM(CASE WHEN item_status = 'committed' THEN 1 ELSE 0 END), 0) AS committed_transactions,
       COALESCE(SUM(CASE WHEN item_status = 'reused' THEN 1 ELSE 0 END), 0) AS reused_transactions,
       COALESCE(SUM(CASE WHEN item_status = 'exception' THEN 1 ELSE 0 END), 0) AS exception_transactions,
       COALESCE(SUM(CASE WHEN item_status = 'exception' AND errors_json LIKE '%\"code\":\"USER_EXCLUDED\"%'
                         THEN 1 ELSE 0 END), 0) AS excluded_transactions
     FROM accounting_transaction_import_items
    WHERE import_job_id = ?`,
    [job.import_job_id],
  );
  const totals = rows[0] ?? {};
  const stagedRecords = Number(totals.staged_records ?? 0);
  const reusedRecords = Number(totals.reused_records ?? 0);
  const exceptionRecords = Number(totals.exception_records ?? 0);
  const excludedRecords = Number(totals.excluded_records ?? 0);
  const exceptionTransactions = Number(totals.exception_transactions ?? 0);
  const excludedTransactions = Number(totals.excluded_transactions ?? 0);
  const expected = Number(job.expected_record_count);
  const remaining = expected - stagedRecords - reusedRecords - exceptionRecords;
  if (remaining < 0) throw jobError("The job contains more unique source records than expected.", "EXPECTED_RECORD_COUNT_EXCEEDED", {
    expected_record_count: expected,
    received_record_count: Number(totals.received_records ?? 0),
  }, 409);
  return {
    expected_source_records: expected,
    newly_staged_records: newlyStagedRecords,
    previously_staged_or_reused_records: stagedRecords + reusedRecords - newlyStagedRecords,
    exception_records: exceptionRecords,
    remaining_records: remaining,
    equation: `${expected} = ${newlyStagedRecords} + ${stagedRecords + reusedRecords - newlyStagedRecords} + ${exceptionRecords} + ${remaining}`,
    pending_commit_records: Number(totals.pending_staged_records ?? 0),
    previously_committed_records: Number(totals.committed_records ?? 0),
    exception_record_totals: {
      unresolved: exceptionRecords - excludedRecords,
      excluded: excludedRecords,
    },
    transaction_totals: {
      staged: Number(totals.staged_transactions ?? 0),
      pending_commit: Number(totals.pending_staged_transactions ?? 0),
      previously_committed: Number(totals.committed_transactions ?? 0),
      reused: Number(totals.reused_transactions ?? 0),
      exceptions: exceptionTransactions,
      unresolved_exceptions: exceptionTransactions - excludedTransactions,
      excluded: excludedTransactions,
    },
  };
}

function jobIdentity(job) {
  return {
    import_job_id: String(job.import_job_id),
    source_system: String(job.source_system),
    source_file: { sha256: String(job.source_file_sha256), name: job.source_file_name ?? null },
    expected_record_count: Number(job.expected_record_count),
    job_status: String(job.job_status),
  };
}

async function currentJobResult(connection, job, newlyStagedRecords = 0) {
  return { ...jobIdentity(job), progress: await aggregateProgress(connection, job, newlyStagedRecords) };
}

async function requestReplay(connection, jobId, requestKind, requestId, payloadSha256) {
  const [rows] = await connection.query(
    `SELECT payload_sha256 FROM accounting_transaction_import_requests
      WHERE import_job_id = ? AND request_kind = ? AND request_id = ?`,
    [jobId, requestKind, requestId],
  );
  if (!rows[0]) return false;
  if (String(rows[0].payload_sha256) !== payloadSha256) throw jobError(
    "The request ID was already used with different canonical records.", "IDEMPOTENCY_KEY_CONFLICT", { request_id: requestId }, 409,
  );
  return true;
}

async function saveRequest(connection, jobId, requestKind, requestId, payloadSha256, recordCount) {
  await connection.query(
    `INSERT INTO accounting_transaction_import_requests
      (import_job_id, request_kind, request_id, payload_sha256, record_count)
     VALUES (?, ?, ?, ?, ?)`,
    [jobId, requestKind, requestId, payloadSha256, recordCount],
  );
}

export async function createTransactionImportJob({ pool, personId, sourceSystem, sourceFileSha256,
  sourceFileName = null, expectedRecordCount, clientRequestId }) {
  const normalizedSourceSystem = requiredText(sourceSystem, "source system", 32);
  const normalizedRequestId = requiredText(clientRequestId, "client request ID", 128);
  const digest = String(sourceFileSha256 ?? "").trim().toLowerCase().replace(/^sha256:/, "");
  if (!/^[0-9a-f]{64}$/.test(digest)) throw jobError("source_file_sha256 must be a SHA-256 hex digest.", "INVALID_SOURCE_FILE_SHA256");
  if (!Number.isSafeInteger(expectedRecordCount) || expectedRecordCount < 1) throw jobError(
    "expected_record_count must be a positive safe integer.", "INVALID_EXPECTED_RECORD_COUNT",
  );
  const normalizedFileName = sourceFileName == null ? null : requiredText(sourceFileName, "source file name", 1024);
  return withPoolTransaction(pool, async (connection) => {
    await connection.query("SELECT person_id FROM people2_people WHERE person_id = ? FOR UPDATE", [personId]);
    const [requestRows] = await connection.query(
      `SELECT import_job_id, owner_person_id, source_system, source_file_sha256,
              source_file_name, expected_record_count, job_status, preview_sha256,
              result_json, committed_at, created_at, updated_at
         FROM accounting_transaction_import_jobs
        WHERE owner_person_id = ? AND client_request_id = ? FOR UPDATE`,
      [personId, normalizedRequestId],
    );
    if (requestRows[0]) {
      const prior = requestRows[0];
      if (String(prior.source_system) !== normalizedSourceSystem || String(prior.source_file_sha256) !== digest
        || Number(prior.expected_record_count) !== expectedRecordCount || (prior.source_file_name ?? null) !== normalizedFileName) {
        throw jobError("client_request_id was already used for a different logical import job.", "IDEMPOTENCY_KEY_CONFLICT", undefined, 409);
      }
      return { ...await currentJobResult(connection, prior), idempotent_replay: true };
    }
    const [sourceRows] = await connection.query(
      `SELECT import_job_id, owner_person_id, source_system, source_file_sha256,
              source_file_name, expected_record_count, job_status, preview_sha256,
              result_json, committed_at, created_at, updated_at
         FROM accounting_transaction_import_jobs
        WHERE owner_person_id = ? AND source_system = ? AND source_file_sha256 = ?
        ORDER BY FIELD(job_status, 'committed', 'review_ready', 'receiving'), created_at, import_job_id
        LIMIT 1 FOR UPDATE`,
      [personId, normalizedSourceSystem, digest],
    );
    if (sourceRows[0]) {
      const prior = sourceRows[0];
      if (Number(prior.expected_record_count) !== expectedRecordCount) throw jobError(
        "This exact source file already has an import job with a different final expected record count.",
        "SOURCE_FILE_IDENTITY_CONFLICT", { existing_import_job_id: String(prior.import_job_id),
          existing_expected_record_count: Number(prior.expected_record_count) }, 409,
      );
      return { ...await currentJobResult(connection, prior), idempotent_replay: true, resumed_by_source_identity: true };
    }
    const importJobId = randomUUID();
    await connection.query(
      `INSERT INTO accounting_transaction_import_jobs
        (import_job_id, owner_person_id, client_request_id, source_system,
         source_file_sha256, source_file_name, expected_record_count, job_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'receiving')
       ON DUPLICATE KEY UPDATE import_job_id = import_job_id`,
      [importJobId, personId, normalizedRequestId, normalizedSourceSystem, digest, normalizedFileName, expectedRecordCount],
    );
    const [rows] = await connection.query(
      `SELECT import_job_id, owner_person_id, source_system, source_file_sha256,
              source_file_name, expected_record_count, job_status, preview_sha256,
              result_json, committed_at, created_at, updated_at
         FROM accounting_transaction_import_jobs
        WHERE owner_person_id = ? AND client_request_id = ? FOR UPDATE`,
      [personId, normalizedRequestId],
    );
    const job = rows[0];
    if (!job) throw jobError("The transaction import job could not be created.", "IMPORT_JOB_STATE_CONFLICT", undefined, 500);
    if (String(job.source_system) !== normalizedSourceSystem || String(job.source_file_sha256) !== digest
      || Number(job.expected_record_count) !== expectedRecordCount || (job.source_file_name ?? null) !== normalizedFileName) {
      throw jobError("client_request_id was already used for a different logical import job.", "IDEMPOTENCY_KEY_CONFLICT", undefined, 409);
    }
    return { ...await currentJobResult(connection, job), idempotent_replay: String(job.import_job_id) !== importJobId };
  });
}

function packArtifactGroups(groups, maximumRecords) {
  const batches = [];
  let records = [];
  for (const group of groups) {
    if (records.length && records.length + group.canonicalRecords.length > maximumRecords) {
      batches.push(records);
      records = [];
    }
    records.push(...group.canonicalRecords);
  }
  if (records.length) batches.push(records);
  return batches;
}

async function bindArtifactToJob({ pool, artifactRoot, personId, importJobId, artifactId, recordCount }) {
  await withPoolTransaction(pool, async (connection) => {
    const job = await loadJob(connection, personId, importJobId, true);
    if (job.job_status === "committed") throw jobError(
      "This file is already imported and its ready transactions are in the ledger.",
      "IMPORT_JOB_ALREADY_COMMITTED", undefined, 409,
    );
    if (Number(job.expected_record_count) !== recordCount) throw jobError(
      "The canonical artifact record count does not match the job's final expected record count.",
      "ARTIFACT_RECORD_COUNT_MISMATCH",
      { expected_record_count: Number(job.expected_record_count), artifact_record_count: recordCount }, 409,
    );
  });
  try {
    return (await bindArtifactToImportJob({
      artifactRoot, personId, importJobId, artifactId,
    })).idempotent_replay;
  } catch (error) {
    if (error.code === "ARTIFACT_BINDING_CONFLICT") throw jobError(
      "The import job or artifact is already bound to a different canonical artifact identity.",
      "IMPORT_ARTIFACT_BINDING_CONFLICT", undefined, 409,
    );
    throw error;
  }
}

export async function stageTransactionImportArtifact({ pool, artifactRoot, personId, importJobId, artifactId,
  maximumRecordsPerBatch = 10000 }) {
  const normalizedJobId = requiredText(importJobId, "import job ID", 36);
  const normalizedArtifactId = requiredText(artifactId, "artifact ID", 36);
  const { artifact, bytes } = await readCompleteArtifact({ artifactRoot, personId, artifactId: normalizedArtifactId });
  const records = parseCanonicalTransactionArtifact(bytes, artifact.media_type);
  if (!records.length) throw jobError("The canonical artifact contains no records.", "CANONICAL_RECORDS_REQUIRED");
  const bindingReplay = await bindArtifactToJob({ pool, artifactRoot, personId, importJobId: normalizedJobId,
    artifactId: normalizedArtifactId, recordCount: records.length });
  const groups = groupCanonicalTransactionRecords(records);
  const batches = packArtifactGroups(groups, maximumRecordsPerBatch);
  let everyBatchWasReplay = bindingReplay;
  for (let index = 0; index < batches.length; index += 1) {
    const result = await stageTransactionImportChunk({
      pool, personId, importJobId: normalizedJobId,
      chunkId: `artifact-${normalizedArtifactId}-${index + 1}`, records: batches[index],
    });
    everyBatchWasReplay = everyBatchWasReplay && result.idempotent_replay;
  }
  const job = await getTransactionImportJob({ pool, personId, importJobId: normalizedJobId });
  return {
    ...job,
    canonical_artifact: artifact,
    internal_batch_count: batches.length,
    idempotent_replay: everyBatchWasReplay,
    exceptions: {
      count: job.progress.transaction_totals.exceptions,
      list_with: { tool: "list_transaction_import_exceptions", arguments: { import_job_id: normalizedJobId } },
    },
  };
}

export async function stageTransactionImportChunk({ pool, personId, importJobId, chunkId, records }) {
  const normalizedJobId = requiredText(importJobId, "import job ID", 36);
  const normalizedChunkId = requiredText(chunkId, "chunk ID", 128);
  if (!Array.isArray(records) || records.length === 0) throw jobError("At least one canonical record is required.", "CANONICAL_RECORDS_REQUIRED");
  const payloadSha256 = hashJson(records);
  return withPoolTransaction(pool, async (connection) => {
    const job = await loadJob(connection, personId, normalizedJobId, true);
    if (job.job_status === "committed") throw jobError(
      "This file is already imported and its ready transactions are in the ledger.",
      "IMPORT_JOB_ALREADY_COMMITTED", undefined, 409,
    );
    if (await requestReplay(connection, normalizedJobId, "chunk", normalizedChunkId, payloadSha256)) {
      return { ...await currentJobResult(connection, job), chunk_id: normalizedChunkId,
        idempotent_replay: true, exceptions: [] };
    }

    const groups = groupCanonicalTransactionRecords(records);
    const ids = groups.map((group) => group.externalId);
    const placeholders = ids.map(() => "?").join(", ");
    const [priorRows] = ids.length ? await connection.query(
      `SELECT transaction_external_id, canonical_sha256, item_status
         FROM accounting_transaction_import_items
        WHERE import_job_id = ? AND transaction_external_id IN (${placeholders}) FOR UPDATE`,
      [normalizedJobId, ...ids],
    ) : [[]];
    const priorById = new Map(priorRows.map((row) => [String(row.transaction_external_id), row]));
    const newGroups = [];
    const requestExceptions = [];
    for (const group of groups) {
      const prior = priorById.get(group.externalId);
      if (!prior) newGroups.push(group);
      else if (String(prior.canonical_sha256) !== hashJson(group.canonicalRecords)) requestExceptions.push(exceptionValue(job, {
        group,
        errors: [{ code: "SOURCE_TRANSACTION_CONFLICT", message: "This transaction external ID was already received with different canonical records.",
          details: { existing_status: prior.item_status } }],
      }));
    }
    const entries = await analyzeGroups(connection, personId, String(job.source_system), newGroups, false);
    let newlyStagedRecords = 0;
    const exceptions = [...requestExceptions];
    for (const entry of entries) {
      const group = entry.group;
      const canonicalJson = JSON.stringify(group.canonicalRecords);
      const resolvedJson = entry.resolved ? JSON.stringify(entry.resolved) : null;
      const itemStatus = entry.status === "planned" ? "staged" : entry.status === "existing" ? "reused" : "exception";
      const errorsJson = itemStatus === "exception" ? JSON.stringify(entry.errors ?? []) : null;
      if (itemStatus === "staged") newlyStagedRecords += group.canonicalRecords.length;
      if (itemStatus === "exception") exceptions.push(exceptionValue(job, entry));
      await connection.query(
        `INSERT INTO accounting_transaction_import_items
          (import_job_id, transaction_external_id, canonical_sha256, canonical_json,
           resolved_json, source_record_count, item_status, ledger_transaction_id, errors_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [normalizedJobId, group.externalId, hashJson(group.canonicalRecords), canonicalJson, resolvedJson,
          group.canonicalRecords.length, itemStatus, entry.transactionId ?? null, errorsJson],
      );
    }
    await saveRequest(connection, normalizedJobId, "chunk", normalizedChunkId, payloadSha256, records.length);
    await connection.query(
      `UPDATE accounting_transaction_import_jobs
          SET job_status = 'receiving', preview_sha256 = NULL, updated_at = UTC_TIMESTAMP(6)
        WHERE import_job_id = ?`, [normalizedJobId],
    );
    const result = await currentJobResult(connection, { ...job, job_status: "receiving" }, newlyStagedRecords);
    return { ...result, chunk_id: normalizedChunkId, idempotent_replay: false, exceptions };
  });
}

export async function retryTransactionImportException({ pool, personId, importJobId, retryId,
  transactionExternalId, records }) {
  const normalizedJobId = requiredText(importJobId, "import job ID", 36);
  const normalizedRetryId = requiredText(retryId, "retry ID", 128);
  const normalizedExternalId = requiredText(transactionExternalId, "transaction external ID", 128);
  if (!Array.isArray(records) || records.length === 0) throw jobError("Corrected canonical records are required.", "CANONICAL_RECORDS_REQUIRED");
  const payloadSha256 = hashJson({ transactionExternalId: normalizedExternalId, records });
  return withPoolTransaction(pool, async (connection) => {
    const job = await loadJob(connection, personId, normalizedJobId, true);
    if (await requestReplay(connection, normalizedJobId, "exception_retry", normalizedRetryId, payloadSha256)) {
      return { ...await currentJobResult(connection, job), retry_id: normalizedRetryId,
        idempotent_replay: true, exceptions: [] };
    }
    const [rows] = await connection.query(
      `SELECT transaction_external_id, source_record_count, item_status
         FROM accounting_transaction_import_items
        WHERE import_job_id = ? AND transaction_external_id = ? FOR UPDATE`,
      [normalizedJobId, normalizedExternalId],
    );
    const prior = rows[0];
    if (!prior || prior.item_status !== "exception") throw jobError(
      "Only a current structured exception can be retried without resubmitting successful records.", "IMPORT_EXCEPTION_NOT_FOUND", undefined, 404,
    );
    if (records.some((record) => String(record.transaction_external_id ?? "").trim() !== normalizedExternalId)) throw jobError(
      "Every corrected record must retain the exception transaction_external_id.", "EXCEPTION_SOURCE_IDENTITY_CHANGED", undefined, 409,
    );
    const [group] = groupCanonicalTransactionRecords(records);
    const [entry] = await analyzeGroups(connection, personId, String(job.source_system), [group], false);
    const itemStatus = entry.status === "planned" ? "staged" : entry.status === "existing" ? "reused" : "exception";
    const errors = itemStatus === "exception" ? entry.errors ?? [] : [];
    await connection.query(
      `UPDATE accounting_transaction_import_items
          SET canonical_sha256 = ?, canonical_json = ?, resolved_json = ?, item_status = ?,
              ledger_transaction_id = ?, errors_json = ?, updated_at = UTC_TIMESTAMP(6)
        WHERE import_job_id = ? AND transaction_external_id = ?`,
      [hashJson(group.canonicalRecords), JSON.stringify(group.canonicalRecords),
        entry.resolved ? JSON.stringify(entry.resolved) : null, itemStatus, entry.transactionId ?? null,
        errors.length ? JSON.stringify(errors) : null, normalizedJobId, normalizedExternalId],
    );
    await saveRequest(connection, normalizedJobId, "exception_retry", normalizedRetryId, payloadSha256, records.length);
    await connection.query(
      `UPDATE accounting_transaction_import_jobs
          SET job_status = 'receiving', preview_sha256 = NULL, updated_at = UTC_TIMESTAMP(6)
        WHERE import_job_id = ?`, [normalizedJobId],
    );
    const refreshedJob = { ...job, job_status: "receiving" };
    return { ...await currentJobResult(connection, refreshedJob,
      itemStatus === "staged" ? Number(prior.source_record_count) : 0),
      retry_id: normalizedRetryId, idempotent_replay: false,
      exceptions: itemStatus === "exception" ? [exceptionValue(job, { ...entry, group })] : [] };
  });
}

export async function excludeTransactionImportException({ pool, personId, importJobId, exclusionId,
  transactionExternalId, reason }) {
  const normalizedJobId = requiredText(importJobId, "import job ID", 36);
  const normalizedExclusionId = requiredText(exclusionId, "exclusion ID", 110);
  const normalizedExternalId = requiredText(transactionExternalId, "transaction external ID", 128);
  const normalizedReason = requiredText(reason, "exclusion reason", 2000);
  const requestId = `exclude:${normalizedExclusionId}`;
  const payloadSha256 = hashJson({ transactionExternalId: normalizedExternalId, reason: normalizedReason });
  return withPoolTransaction(pool, async (connection) => {
    const job = await loadJob(connection, personId, normalizedJobId, true);
    if (await requestReplay(connection, normalizedJobId, "exception_retry", requestId, payloadSha256)) {
      return { ...await currentJobResult(connection, job), exclusion_id: normalizedExclusionId,
        idempotent_replay: true };
    }
    const [rows] = await connection.query(
      `SELECT transaction_external_id, canonical_json, source_record_count, item_status, errors_json
         FROM accounting_transaction_import_items
        WHERE import_job_id = ? AND transaction_external_id = ? FOR UPDATE`,
      [normalizedJobId, normalizedExternalId],
    );
    const prior = rows[0];
    if (!prior || prior.item_status !== "exception") throw jobError(
      "Only a current structured exception can be explicitly excluded.", "IMPORT_EXCEPTION_NOT_FOUND", undefined, 404,
    );
    const errors = validationErrors(parseJson(prior.errors_json, "import exception errors"));
    errors.push({
      code: USER_EXCLUDED_ERROR_CODE,
      message: "The user explicitly excluded this source transaction from ledger import.",
      details: { reason: normalizedReason, excluded_at: new Date().toISOString() },
    });
    await connection.query(
      `UPDATE accounting_transaction_import_items
          SET errors_json = ?, updated_at = UTC_TIMESTAMP(6)
        WHERE import_job_id = ? AND transaction_external_id = ?`,
      [JSON.stringify(errors), normalizedJobId, normalizedExternalId],
    );
    await saveRequest(connection, normalizedJobId, "exception_retry", requestId, payloadSha256,
      Number(prior.source_record_count));
    await connection.query(
      `UPDATE accounting_transaction_import_jobs
          SET job_status = 'receiving', preview_sha256 = NULL, updated_at = UTC_TIMESTAMP(6)
        WHERE import_job_id = ?`, [normalizedJobId],
    );
    const canonicalRecords = parseJson(prior.canonical_json, "canonical exception records");
    const group = groupCanonicalTransactionRecords(canonicalRecords)[0];
    const refreshedJob = { ...job, job_status: "receiving" };
    return {
      ...await currentJobResult(connection, refreshedJob),
      exclusion_id: normalizedExclusionId,
      idempotent_replay: false,
      exception: exceptionValue(job, { group, errors }),
    };
  });
}

async function entryDigest(connection, importJobId) {
  const [rows] = await connection.query(
    `SELECT transaction_external_id, canonical_sha256, item_status, errors_json
       FROM accounting_transaction_import_items WHERE import_job_id = ?
      ORDER BY transaction_external_id`, [importJobId],
  );
  return hashJson(rows.map((row) => ({ transaction_external_id: String(row.transaction_external_id),
    canonical_sha256: String(row.canonical_sha256), item_status: String(row.item_status),
    errors_sha256: row.errors_json == null ? null : hashJson(parseJson(row.errors_json, "import exception errors")) })));
}

export async function previewTransactionImportJob({ pool, personId, importJobId }) {
  const normalizedJobId = requiredText(importJobId, "import job ID", 36);
  return withPoolTransaction(pool, async (connection) => {
    const job = await loadJob(connection, personId, normalizedJobId, true);
    if (job.job_status === "committed") return { ...parseJson(job.result_json, "transaction import result"), already_committed: true };
    const progress = await aggregateProgress(connection, job);
    if (progress.remaining_records !== 0) throw jobError(
      "Some file data is not in Accounting yet. Resume the import, then try again.",
      "IMPORT_JOB_HAS_REMAINING_RECORDS", { progress }, 409,
    );
    const previewSha256 = await entryDigest(connection, normalizedJobId);
    await connection.query(
      `UPDATE accounting_transaction_import_jobs
          SET job_status = 'review_ready', preview_sha256 = ?, updated_at = UTC_TIMESTAMP(6)
        WHERE import_job_id = ?`, [previewSha256, normalizedJobId],
    );
    const readyToCommit = progress.transaction_totals.pending_commit > 0;
    const hasMisfits = progress.transaction_totals.unresolved_exceptions > 0;
    return {
      ...jobIdentity({ ...job, job_status: "review_ready" }),
      progress,
      preview_digest: `sha256:${previewSha256}`,
      ready_to_commit: readyToCommit,
      unresolved_exceptions: progress.transaction_totals.unresolved_exceptions,
      excluded_exceptions: progress.transaction_totals.excluded,
      user_outcome: {
        import_status: "succeeded",
        all_source_data_in_system: true,
        source_records_imported: progress.expected_source_records,
        transactions_ready_for_ledger: progress.transaction_totals.pending_commit,
        transactions_already_in_ledger: progress.transaction_totals.previously_committed
          + progress.transaction_totals.reused,
        transactions_in_import_misfits: progress.transaction_totals.exceptions,
      },
      exception_handling: {
        retained_in: "import_misfits",
        retained_after_ledger_addition: true,
        correctable_in_system: true,
        list_with: { tool: "list_transaction_import_exceptions", arguments: { import_job_id: normalizedJobId } },
        correct_with: { tool: "retry_transaction_import_exception", arguments: { import_job_id: normalizedJobId } },
      },
      commit_scope: `Import succeeded. All ${progress.expected_source_records} source records are in Accounting. ${progress.transaction_totals.pending_commit} transactions are ready to add to the ledger, ${progress.transaction_totals.previously_committed + progress.transaction_totals.reused} are already there, and ${progress.transaction_totals.exceptions} are in Import misfits where they can be corrected.`,
      requiredAction: readyToCommit ? "REQUEST_USER_CONFIRMATION" : hasMisfits ? "CORRECT_IMPORT_MISFITS" : "NONE",
      nextAction: readyToCommit ? {
        type: "request_user_confirmation",
        instruction: `Import succeeded. All ${progress.expected_source_records} source records are in Accounting. Add ${progress.transaction_totals.pending_commit} ready transactions to the ledger now? ${progress.transaction_totals.exceptions} transactions are in Import misfits and can be corrected there.`,
        onApproval: {
          tool: "commit_transaction_import_job",
          arguments: { import_job_id: normalizedJobId, preview_digest: `sha256:${previewSha256}` },
        },
      } : {
        type: hasMisfits ? "correct_import_misfits" : "none",
        instruction: hasMisfits
          ? `No transactions are ready to add to the ledger. Correct the ${progress.transaction_totals.unresolved_exceptions} unresolved transactions in Import misfits, then preview again.`
          : "All transactions are already in the ledger or explicitly excluded. No ledger addition is needed.",
      },
    };
  });
}

export async function getTransactionImportJob({ pool, personId, importJobId }) {
  const normalizedJobId = requiredText(importJobId, "import job ID", 36);
  return withPoolTransaction(pool, async (connection) => {
    const job = await loadJob(connection, personId, normalizedJobId);
    const current = await currentJobResult(connection, job);
    if (job.job_status === "committed" && job.result_json) return {
      ...parseJson(job.result_json, "transaction import result"),
      ...current,
      preview_digest: job.preview_sha256 ? `sha256:${job.preview_sha256}` : null,
      ready_to_commit: false,
      already_committed: true,
    };
    return { ...current,
      preview_digest: job.preview_sha256 ? `sha256:${job.preview_sha256}` : null,
      ready_to_commit: job.job_status === "review_ready" && current.progress.transaction_totals.pending_commit > 0 };
  });
}

export async function listTransactionImportJobs({ pool, personId, limit = 100 }) {
  const normalizedLimit = Number(limit);
  if (!Number.isSafeInteger(normalizedLimit) || normalizedLimit < 1 || normalizedLimit > 500) throw jobError(
    "limit must be an integer from 1 through 500.", "INVALID_IMPORT_JOB_LIMIT",
  );
  return withPoolTransaction(pool, async (connection) => {
    const [rows] = await connection.query(
      `SELECT import_job_id, owner_person_id, source_system, source_file_sha256,
              source_file_name, expected_record_count, job_status, preview_sha256,
              result_json, committed_at, created_at, updated_at
         FROM accounting_transaction_import_jobs
        WHERE owner_person_id = ?
        ORDER BY updated_at DESC, import_job_id DESC LIMIT ?`,
      [personId, normalizedLimit],
    );
    const jobs = [];
    for (const job of rows) {
      const current = await currentJobResult(connection, job);
      jobs.push({
        ...current,
        preview_digest: job.preview_sha256 ? `sha256:${job.preview_sha256}` : null,
        ready_to_commit: job.job_status === "review_ready" && current.progress.transaction_totals.pending_commit > 0,
        created_at: job.created_at == null ? null : String(job.created_at),
        updated_at: job.updated_at == null ? null : String(job.updated_at),
      });
    }
    return jobs;
  });
}

export async function listTransactionImportExceptions({ pool, personId, importJobId, limit = 100, afterExternalId = null }) {
  const normalizedJobId = requiredText(importJobId, "import job ID", 36);
  const normalizedLimit = Number(limit);
  if (!Number.isSafeInteger(normalizedLimit) || normalizedLimit < 1 || normalizedLimit > 500) throw jobError(
    "limit must be an integer from 1 through 500.", "INVALID_IMPORT_EXCEPTION_LIMIT",
  );
  const normalizedCursor = afterExternalId == null ? null : requiredText(afterExternalId, "exception cursor", 128);
  return withPoolTransaction(pool, async (connection) => {
    const job = await loadJob(connection, personId, normalizedJobId);
    const [rows] = await connection.query(
      `SELECT transaction_external_id, canonical_json, errors_json
         FROM accounting_transaction_import_items
        WHERE import_job_id = ? AND item_status = 'exception'
          AND (? IS NULL OR transaction_external_id > ?)
        ORDER BY transaction_external_id LIMIT ?`,
      [normalizedJobId, normalizedCursor, normalizedCursor, normalizedLimit + 1],
    );
    const page = rows.slice(0, normalizedLimit);
    return {
      ...jobIdentity(job),
      exceptions: page.map((row) => {
        const canonicalRecords = parseJson(row.canonical_json, "canonical exception records");
        const group = groupCanonicalTransactionRecords(canonicalRecords)[0];
        return exceptionValue(job, { group, errors: parseJson(row.errors_json, "import exception errors") });
      }),
      next_cursor: rows.length > normalizedLimit ? String(page.at(-1).transaction_external_id) : null,
    };
  });
}

export async function commitTransactionImportJob({ pool, personId, importJobId, previewDigest }) {
  const normalizedJobId = requiredText(importJobId, "import job ID", 36);
  const normalizedDigest = String(previewDigest ?? "").trim().toLowerCase().replace(/^sha256:/, "");
  if (!/^[0-9a-f]{64}$/.test(normalizedDigest)) throw jobError("preview_digest must be the exact digest returned by preview_transaction_import_job.", "INVALID_PREVIEW_DIGEST");
  return withPoolTransaction(pool, async (connection) => {
    const job = await loadJob(connection, personId, normalizedJobId, true);
    if (job.job_status === "committed") {
      if (String(job.preview_sha256 ?? "") !== normalizedDigest) throw jobError(
        "That review does not match the imported data already added to the ledger. Refresh the import status.",
        "IMPORT_JOB_PREVIEW_MISMATCH", undefined, 409,
      );
      return { ...parseJson(job.result_json, "transaction import result"), already_committed: true };
    }
    if (job.job_status !== "review_ready" || String(job.preview_sha256 ?? "") !== normalizedDigest) throw jobError(
      "The imported data changed. Review the ledger addition again, then retry.",
      "IMPORT_JOB_PREVIEW_MISMATCH", undefined, 409,
    );
    if (await entryDigest(connection, normalizedJobId) !== normalizedDigest) throw jobError(
      "The imported data changed. Review the ledger addition again, then retry.",
      "IMPORT_JOB_PREVIEW_MISMATCH", undefined, 409,
    );
    const [itemRows] = await connection.query(
      `SELECT transaction_external_id, resolved_json, source_record_count
         FROM accounting_transaction_import_items
        WHERE import_job_id = ? AND item_status = 'staged'
        ORDER BY transaction_external_id FOR UPDATE`, [normalizedJobId],
    );
    if (itemRows.length === 0) throw jobError(
      "No transactions are ready to add to the ledger. Correct unresolved Import misfits and preview again.",
      "IMPORT_JOB_NOTHING_TO_COMMIT", undefined, 409,
    );
    const transactions = itemRows.map((row) => parseJson(row.resolved_json, "resolved transaction"));
    if (transactions.length) {
      const entries = await analyzeTransactionImport(connection, personId, {
        sourceSystem: String(job.source_system), transactions,
        submittedTransactionCount: transactions.length,
        submittedLineItemCount: transactions.reduce((sum, transaction) => sum + transaction.lineItems.length, 0),
        duplicateInputTransactionCount: 0, conflictingExternalIds: [],
      }, true);
      const stagedById = new Map(transactions.map((transaction) => [transaction.externalId, transaction]));
      const newlyInvalid = entries.flatMap((entry) => {
        if (entry.status === "rejected") return [entry];
        const original = stagedById.get(entry.input.externalId);
        if (transactionValuationSignature(entry.resolved) === transactionValuationSignature(original)) return [];
        return [{ ...entry, errors: [{ code: "IMPORT_VALUATION_CHANGED",
          message: "Reference-rate valuation changed after staging; correct and preview this transaction again." }] }];
      });
      if (newlyInvalid.length) {
        for (const entry of newlyInvalid) await connection.query(
          `UPDATE accounting_transaction_import_items
              SET item_status = 'exception', errors_json = ?, resolved_json = NULL,
                  updated_at = UTC_TIMESTAMP(6)
            WHERE import_job_id = ? AND transaction_external_id = ?`,
          [JSON.stringify(entry.errors), normalizedJobId, entry.input.externalId],
        );
        await connection.query(
          `UPDATE accounting_transaction_import_jobs
              SET job_status = 'receiving', preview_sha256 = NULL, updated_at = UTC_TIMESTAMP(6)
            WHERE import_job_id = ?`, [normalizedJobId],
        );
        return { ...await currentJobResult(connection, { ...job, job_status: "receiving" }),
          ready_to_commit: false, code: "IMPORT_JOB_ACCOUNTING_CONTEXT_CHANGED" };
      }
      for (const entry of entries) {
        let transactionId = entry.transactionId ?? null;
        let itemStatus = "reused";
        if (entry.status === "planned") {
          transactionId = await insertImportedTransaction(connection, personId, String(job.source_system), entry.resolved);
          itemStatus = "committed";
        }
        await connection.query(
          `UPDATE accounting_transaction_import_items
              SET item_status = ?, ledger_transaction_id = ?, updated_at = UTC_TIMESTAMP(6)
            WHERE import_job_id = ? AND transaction_external_id = ?`,
          [itemStatus, transactionId, normalizedJobId, entry.input.externalId],
        );
      }
    }
    const [totalsRows] = await connection.query(
      `SELECT item_status, COUNT(*) AS transaction_count,
              COALESCE(SUM(JSON_LENGTH(canonical_json)), 0) AS canonical_line_count
         FROM accounting_transaction_import_items WHERE import_job_id = ? GROUP BY item_status`, [normalizedJobId],
    );
    const totals = new Map(totalsRows.map((row) => [String(row.item_status), row]));
    const progress = await aggregateProgress(connection, job);
    const result = {
      ...jobIdentity({ ...job, job_status: "committed" }),
      committed: true,
      already_committed: false,
      preview_digest: `sha256:${normalizedDigest}`,
      progress,
      final_summary: {
        transactions: {
          created: Number(totals.get("committed")?.transaction_count ?? 0),
          reused: Number(totals.get("reused")?.transaction_count ?? 0),
          exceptions: Number(totals.get("exception")?.transaction_count ?? 0),
          unresolved_exceptions: progress.transaction_totals.unresolved_exceptions,
          excluded: progress.transaction_totals.excluded,
        },
        line_items: {
          created: Number(totals.get("committed")?.canonical_line_count ?? 0),
          reused: Number(totals.get("reused")?.canonical_line_count ?? 0),
          exceptions: Number(totals.get("exception")?.canonical_line_count ?? 0),
          unresolved_exceptions: progress.exception_record_totals.unresolved,
          excluded: progress.exception_record_totals.excluded,
        },
      },
    };
    await connection.query(
      `UPDATE accounting_transaction_import_jobs
          SET job_status = 'committed', committed_at = UTC_TIMESTAMP(6), result_json = ?, updated_at = UTC_TIMESTAMP(6)
        WHERE import_job_id = ?`, [JSON.stringify(result), normalizedJobId],
    );
    return result;
  });
}
