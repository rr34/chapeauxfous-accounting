import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withPoolTransaction } from "./db.js";
import { z } from "zod";
import { listExchangeImportRateSources } from "./exchange-rate-sources.js";

export const STATEMENT_EVIDENCE_MAX_BYTES = 64 * 1024 * 1024;
export const STATEMENT_EVIDENCE_MEDIA_TYPE = "application/pdf";
export const STATEMENT_EVIDENCE_MEDIA_TYPES = Object.freeze([
  STATEMENT_EVIDENCE_MEDIA_TYPE, "image/png", "image/jpeg", "image/webp", "text/plain", "text/csv",
]);
export const TRANSACTION_LIST_EVIDENCE_MAX_BYTES = 2 * 1024 * 1024;
export const TRANSACTION_LIST_EVIDENCE_MEDIA_TYPE = "text/plain";
export const STATEMENT_EVIDENCE_DOWNLOAD_CONTRACT_VERSION = 1;

const MODULE_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_EVIDENCE_ROOT = path.resolve(MODULE_DIRECTORY, "../data/evidence");

function statementError(message, code, details = undefined, status = 400) {
  return Object.assign(new Error(message), { message, code, details, status });
}

function ownerId(value) {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) {
    throw statementError("Authenticated statement owner is invalid.", "INVALID_STATEMENT_OWNER", undefined, 500);
  }
  return id;
}

function positiveId(value, label, code = "INVALID_STATEMENT_IDENTIFIER") {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0) throw statementError(`${label} is invalid.`, code);
  return id;
}

function jobId(value) {
  const id = String(value ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(id)) {
    throw statementError("Statement import job not found.", "STATEMENT_IMPORT_JOB_NOT_FOUND", undefined, 404);
  }
  return id;
}

function safeFileName(value, label = "evidence filename") {
  const normalized = String(value ?? "").replace(/[\u0000-\u001f\u007f/\\]+/gu, " ").trim();
  if (!normalized) throw statementError(`An ${label} is required.`, "STATEMENT_FILE_NAME_REQUIRED");
  const characters = [...normalized];
  if (characters.length > 1024) {
    throw statementError("The PDF filename cannot exceed 1,024 characters.", "STATEMENT_FILE_NAME_TOO_LONG");
  }
  return normalized;
}

function evidenceBytes(value, mediaType) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value ?? []);
  if (bytes.length < 1 || bytes.length > STATEMENT_EVIDENCE_MAX_BYTES) {
    throw statementError(`The evidence file must contain 1 through ${STATEMENT_EVIDENCE_MAX_BYTES} bytes.`,
      "INVALID_STATEMENT_FILE_SIZE", { maximumBytes: STATEMENT_EVIDENCE_MAX_BYTES }, 413);
  }
  const recognized = mediaType === "application/pdf"
    ? bytes.subarray(0, Math.min(bytes.length, 1024)).includes(Buffer.from("%PDF-", "ascii"))
    : mediaType === "image/png"
      ? bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
      : mediaType === "image/jpeg"
        ? bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
        : mediaType === "image/webp"
          ? bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF"
            && bytes.subarray(8, 12).toString("ascii") === "WEBP"
          : mediaType === "text/plain" || mediaType === "text/csv"
            ? (() => {
              try { new TextDecoder("utf-8", { fatal: true }).decode(bytes); return true; } catch { return false; }
            })()
          : false;
  if (!recognized) {
    throw statementError("The uploaded bytes do not match the declared PDF, image, or UTF-8 text format.",
      "INVALID_STATEMENT_EVIDENCE_CONTENT", { mediaType }, 415);
  }
  return bytes;
}

function evidenceExtension(mediaType) {
  return { "application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp",
    "text/plain": "txt", "text/csv": "csv" }[mediaType];
}

export function resolveEvidenceRoot(value = process.env.ACCOUNTING_EVIDENCE_ROOT) {
  const configured = String(value ?? "").trim();
  return configured ? path.resolve(configured) : DEFAULT_EVIDENCE_ROOT;
}

function evidenceStorageKey(personId, digest, extension = "pdf") {
  return `owner-${ownerId(personId)}/sha256/${digest}.${extension}`;
}

function evidencePath(evidenceRoot, storageKey) {
  const root = resolveEvidenceRoot(evidenceRoot);
  const resolved = path.resolve(root, storageKey);
  if (!resolved.startsWith(`${root}${path.sep}`)) {
    throw statementError("Stored evidence identity is invalid.", "EVIDENCE_STORAGE_CONFLICT", undefined, 500);
  }
  return resolved;
}

async function persistEvidenceBytes({ evidenceRoot, personId, digest, bytes, extension = "pdf" }) {
  const storageKey = evidenceStorageKey(personId, digest, extension);
  const destination = evidencePath(evidenceRoot, storageKey);
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  try {
    await access(destination);
    const existing = await readFile(destination);
    const existingDigest = createHash("sha256").update(existing).digest("hex");
    if (existing.length !== bytes.length || existingDigest !== digest) {
      throw statementError("Stored evidence bytes conflict with their content identity.",
        "EVIDENCE_STORAGE_CONFLICT", undefined, 500);
    }
    return storageKey;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const temporary = `${destination}.${randomUUID()}.partial`;
  await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
  try {
    await rename(temporary, destination);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  return storageKey;
}

function evidenceValue(row) {
  const id = Number(row.evidence_file_id);
  return {
    objectType: "accounting.evidence_file",
    id,
    sourceRef: `accounting://evidence-files/${id}`,
    displayName: String(row.original_file_name),
    fileName: String(row.original_file_name),
    mediaType: String(row.media_type),
    byteSize: Number(row.byte_size),
    sha256: `sha256:${String(row.sha256)}`,
    startDate: row.start_date == null ? null : String(row.start_date),
    startAmountUnits: row.start_amount_units == null ? null : String(row.start_amount_units),
    endDate: row.end_date == null ? null : String(row.end_date),
    endAmountUnits: row.end_amount_units == null ? null : String(row.end_amount_units),
    currencyId: row.evidence_currency_id == null && row.currency_id == null
      ? null : Number(row.evidence_currency_id ?? row.currency_id),
    currencyCode: row.evidence_currency_code == null ? null : String(row.evidence_currency_code).trim(),
    scale: row.evidence_currency_scale == null ? null : Number(row.evidence_currency_scale),
    createdAt: String(row.evidence_created_at ?? row.created_at),
  };
}

export async function storeAccountingEvidence({ db, evidenceRoot, personId, fileName, mediaType, bytes }) {
  const name = safeFileName(fileName);
  const content = evidenceBytes(bytes, mediaType);
  const digest = createHash("sha256").update(content).digest("hex");
  const storageKey = await persistEvidenceBytes({ evidenceRoot, personId, digest, bytes: content,
    extension: evidenceExtension(mediaType) });
  const [result] = await db.query(`INSERT INTO accounting_evidence_files
    (owner_person_id, original_file_name, media_type, byte_size, sha256, storage_key)
    VALUES (?, ?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE evidence_file_id = LAST_INSERT_ID(evidence_file_id)`,
  [personId, name, mediaType, content.length, digest, storageKey]);
  return getEvidenceFile({ pool: db, personId, evidenceFileId: Number(result.insertId) });
}

export async function readAccountingEvidenceBytes(evidenceRoot, row) {
  const filePath = evidencePath(evidenceRoot, String(row.storage_key));
  const fileStat = await stat(filePath);
  if (fileStat.size !== Number(row.byte_size)) throw statementError("Stored evidence size failed verification.",
    "EVIDENCE_STORAGE_CONFLICT", undefined, 500);
  const bytes = await readFile(filePath);
  if (bytes.length !== fileStat.size || createHash("sha256").update(bytes).digest("hex") !== row.sha256) {
    throw statementError("Stored evidence checksum failed verification.", "EVIDENCE_STORAGE_CONFLICT", undefined, 500);
  }
  return bytes;
}

function accountDisplayName(row) {
  return String(row.AccountName);
}

function copiedPrompt(id, mediaType) {
  const source = mediaType === "text/plain" || mediaType === "text/csv"
    ? "complete original text file"
    : mediaType === STATEMENT_EVIDENCE_MEDIA_TYPE ? "complete original PDF" : "complete original image";
  return [
    "Process my pending Accounting statement import:",
    "",
    `accounting://statement-import-jobs/${id}`,
    "",
    `Use the attached ${source} and the saved account settings to prepare one pending statement import preview. Do not commit the preview. Stop after reporting the summary and asking for my approval.`,
  ].join("\n");
}

function transactionListCopiedPrompt(id) {
  return [
    "Process my pending Accounting transaction-list import:",
    "",
    `accounting://statement-import-jobs/${id}`,
    "",
    "Use the attached source evidence and saved account settings to extract the dated movements for the already-selected account. The copied source may contain headings, categories, formatting, navigation, summaries, or other irrelevant text; discard anything that is not needed for the transactions. Keep useful merchant or transaction text in available_text when it helps identify the movement, but do not invent categories. Create a pending import preview, do not commit it, and stop after reporting the summary and asking for my approval.",
  ].join("\n");
}

function downloadDescriptor(evidence) {
  return {
    contractVersion: STATEMENT_EVIDENCE_DOWNLOAD_CONTRACT_VERSION,
    transportId: "statement_evidence_download",
    evidenceFileId: evidence.id,
    sourceRef: evidence.sourceRef,
    fileName: evidence.fileName,
    mediaType: evidence.mediaType,
    byteSize: evidence.byteSize,
    sha256: evidence.sha256,
    method: "GET",
    endpointPath: `/mcp/evidence-files/${evidence.id}/content`,
    acceptsByteRanges: true,
  };
}

export const exchangeImportSettingsSchema = z.object({
  referenceRateSourceId: z.number().int().positive().nullable(),
  feeAccountId: z.number().int().positive(),
  settlementCurrencyId: z.number().int().positive(),
  maximumQuoteAgeMinutes: z.number().int().positive(),
}).strict();

export async function configureStatementExchangeImport({ pool, personId, statementImportJobId, settings }) {
  const parsed = exchangeImportSettingsSchema.pick({ referenceRateSourceId: true, feeAccountId: true, settlementCurrencyId: true })
    .partial({ settlementCurrencyId: true }).nullable().safeParse(settings);
  if (!parsed.success) throw statementError("Choose a reference price source and expense account.", "INVALID_EXCHANGE_IMPORT_SETTINGS");
  return withPoolTransaction(pool, async (connection) => {
    const job = await loadStatementJob(connection, personId, statementImportJobId, { lock: true });
    if (job.job_status !== "ready" || job.anchored_import_json) {
      throw statementError("Restart from the source evidence to change exchange settings.", "STATEMENT_JOB_NOT_READY", undefined, 409);
    }
    let configured = null;
    if (parsed.data) {
      const { referenceRateSourceId, settlementCurrencyId: requestedCurrency } = parsed.data;
      const sources = await listExchangeImportRateSources(connection, personId, Number(job.account_currency_id));
      const settlementCurrencyId = sources.find((source) => source.id === referenceRateSourceId
        && (source.settlementCurrencyId === requestedCurrency || (referenceRateSourceId != null && requestedCurrency == null)))
        ?.settlementCurrencyId;
      if (!settlementCurrencyId) throw statementError("Choose a source that covers the import account’s currency.", "INVALID_EXCHANGE_IMPORT_SOURCE");
      const [fees] = await connection.query(
        `SELECT account_id FROM accounts WHERE account_id = ? AND owner_person_id = ? AND account_currency_id = ?
           AND AccountType = 'expense' AND is_placeholder = 0 AND is_suspense = 0 AND archived_at IS NULL`,
        [parsed.data.feeAccountId, personId, settlementCurrencyId],
      );
      if (!fees.length) throw statementError("Choose an active expense account in the settlement currency.", "INVALID_EXCHANGE_IMPORT_FEE_ACCOUNT");
      configured = { ...parsed.data, settlementCurrencyId, maximumQuoteAgeMinutes: 60 };
    }
    await connection.query(
      `UPDATE accounting_statement_import_jobs SET exchange_import_json = ?, updated_at = UTC_TIMESTAMP(6)
          WHERE statement_import_job_id = ? AND owner_person_id = ?`,
      [configured && JSON.stringify(configured), job.statement_import_job_id, ownerId(personId)],
    );
    return getStatementImportJob({ pool: connection, personId, statementImportJobId });
  });
}

function statementJobValue(row) {
  const id = String(row.statement_import_job_id);
  const evidence = evidenceValue(row);
  return {
    objectType: "accounting.statement_import_job",
    id,
    sourceRef: `accounting://statement-import-jobs/${id}`,
    displayName: `${evidence.fileName} · ${accountDisplayName(row)} · ${String(row.job_status)}`,
    status: String(row.job_status),
    account: {
      objectType: "accounting.account",
      id: Number(row.account_id),
      sourceRef: `accounting://accounts/${row.account_id}`,
      displayName: accountDisplayName(row),
      type: String(row.AccountType),
      currencyId: Number(row.account_currency_id),
      currencyCode: String(row.CurrencyAbbreviation).trim(),
      scale: Number(row.scale),
    },
    evidenceFile: evidence,
    sourceDocumentId: evidence.sha256,
    importPlanId: row.import_plan_id == null ? null : String(row.import_plan_id),
    canonicalArtifactId: row.canonical_artifact_id == null ? null : String(row.canonical_artifact_id),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    committedAt: row.committed_at == null ? null : String(row.committed_at),
    download: downloadDescriptor(evidence),
    copiedPrompt: copiedPrompt(id, evidence.mediaType),
    transactionListCopiedPrompt: transactionListCopiedPrompt(id),
    ...(row.anchored_import_json == null ? {} : { restartRequired: true }),
    ...(row.exchange_import_json == null ? {} : { exchangeImport: JSON.parse(row.exchange_import_json) }),
  };
}

const statementJobSelect = `
  SELECT sij.statement_import_job_id, sij.account_id, sij.evidence_file_id, sij.job_status,
         sij.import_plan_id, sij.canonical_artifact_id, sij.anchored_import_json, sij.exchange_import_json, sij.created_at, sij.updated_at, sij.committed_at,
         ef.original_file_name, ef.media_type, ef.byte_size, ef.sha256, ef.storage_key,
         ef.start_date, ef.start_amount_units, ef.end_date, ef.end_amount_units,
         ef.currency_id AS evidence_currency_id,
         ec.CurrencyAbbreviation AS evidence_currency_code, ec.scale AS evidence_currency_scale,
         ef.created_at AS evidence_created_at, a.AccountName, a.AccountType, a.account_currency_id,
         c.CurrencyAbbreviation, c.scale
    FROM accounting_statement_import_jobs sij
    JOIN accounting_evidence_files ef
      ON ef.evidence_file_id = sij.evidence_file_id AND ef.owner_person_id = sij.owner_person_id
    JOIN accounts a ON a.account_id = sij.account_id AND a.owner_person_id = sij.owner_person_id
    JOIN currencies c ON c.currency_id = a.account_currency_id
    LEFT JOIN currencies ec ON ec.currency_id = ef.currency_id`;

async function loadStatementJob(connection, personId, statementImportJobId, { lock = false } = {}) {
  const id = jobId(statementImportJobId);
  const [rows] = await connection.query(
    `${statementJobSelect}
      WHERE sij.statement_import_job_id = ? AND sij.owner_person_id = ?${lock ? " FOR UPDATE" : ""}`,
    [id, ownerId(personId)],
  );
  if (!rows.length) throw statementError("Statement import job not found.",
    "STATEMENT_IMPORT_JOB_NOT_FOUND", undefined, 404);
  return rows[0];
}

export async function createStatementImportFromFile({
  pool, evidenceRoot, personId, accountId, fileName, mediaType, bytes,
}) {
  const owner = ownerId(personId);
  const account = positiveId(accountId, "Statement account", "ACCOUNT_NOT_FOUND");
  const name = safeFileName(fileName);
  const normalizedMediaType = String(mediaType ?? "").split(";", 1)[0].trim().toLowerCase();
  if (!STATEMENT_EVIDENCE_MEDIA_TYPES.includes(normalizedMediaType)) {
    throw statementError("Evidence upload accepts PDF, PNG, JPEG, WebP, UTF-8 TXT, or UTF-8 CSV.",
      "UNSUPPORTED_STATEMENT_MEDIA_TYPE", { acceptedMediaTypes: STATEMENT_EVIDENCE_MEDIA_TYPES }, 415);
  }
  const content = evidenceBytes(bytes, normalizedMediaType);
  const digest = createHash("sha256").update(content).digest("hex");
  const storageKey = await persistEvidenceBytes({ evidenceRoot, personId: owner, digest, bytes: content,
    extension: evidenceExtension(normalizedMediaType) });
  const statementImportJobId = randomUUID();
  await withPoolTransaction(pool, async (connection) => {
    const [accounts] = await connection.query(
      `SELECT account_id, is_placeholder, archived_at
         FROM accounts WHERE account_id = ? AND owner_person_id = ? FOR UPDATE`,
      [account, owner],
    );
    if (!accounts.length) throw statementError("Statement account not found.", "ACCOUNT_NOT_FOUND", undefined, 404);
    if (accounts[0].archived_at != null || Boolean(accounts[0].is_placeholder)) {
      throw statementError("A statement requires an active postable account.", "STATEMENT_ACCOUNT_NOT_POSTABLE");
    }
    const [evidenceInsert] = await connection.query(
      `INSERT INTO accounting_evidence_files
        (owner_person_id, original_file_name, media_type, byte_size, sha256, storage_key)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE evidence_file_id = LAST_INSERT_ID(evidence_file_id)`,
      [owner, name, normalizedMediaType, content.length, digest, storageKey],
    );
    const evidenceFileId = Number(evidenceInsert.insertId);
    await connection.query(
      `INSERT INTO accounting_statement_import_jobs
        (statement_import_job_id, owner_person_id, account_id, evidence_file_id, job_status)
       VALUES (?, ?, ?, ?, 'ready')`,
      [statementImportJobId, owner, account, evidenceFileId],
    );
  });
  return getStatementImportJob({ pool, personId: owner, statementImportJobId });
}

export const createStatementImportFromPdf = createStatementImportFromFile;

export async function createTransactionListImportFromText({
  pool, evidenceRoot, personId, accountId, fileName = "pasted-transactions.txt", text,
}) {
  const owner = ownerId(personId);
  const account = positiveId(accountId, "Transaction-list account", "ACCOUNT_NOT_FOUND");
  const name = safeFileName(fileName, "evidence filename");
  const content = Buffer.from(String(text ?? ""), "utf8");
  if (content.length < 1 || content.length > TRANSACTION_LIST_EVIDENCE_MAX_BYTES) {
    throw statementError(`Transaction-list evidence must contain 1 through ${TRANSACTION_LIST_EVIDENCE_MAX_BYTES} UTF-8 bytes.`,
      "INVALID_TRANSACTION_LIST_EVIDENCE_SIZE", { maximumBytes: TRANSACTION_LIST_EVIDENCE_MAX_BYTES }, 413);
  }
  const digest = createHash("sha256").update(content).digest("hex");
  const storageKey = await persistEvidenceBytes({ evidenceRoot, personId: owner, digest,
    bytes: content, extension: "txt" });
  const statementImportJobId = randomUUID();
  await withPoolTransaction(pool, async (connection) => {
    const [accounts] = await connection.query(
      `SELECT account_id, is_placeholder, archived_at
         FROM accounts WHERE account_id = ? AND owner_person_id = ? FOR UPDATE`,
      [account, owner],
    );
    if (!accounts.length) throw statementError("Transaction-list account not found.", "ACCOUNT_NOT_FOUND", undefined, 404);
    if (accounts[0].archived_at != null || Boolean(accounts[0].is_placeholder)) {
      throw statementError("A transaction list requires an active postable account.", "STATEMENT_ACCOUNT_NOT_POSTABLE");
    }
    const [evidenceInsert] = await connection.query(
      `INSERT INTO accounting_evidence_files
        (owner_person_id, original_file_name, media_type, byte_size, sha256, storage_key)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE evidence_file_id = LAST_INSERT_ID(evidence_file_id)`,
      [owner, name, TRANSACTION_LIST_EVIDENCE_MEDIA_TYPE, content.length, digest, storageKey],
    );
    await connection.query(
      `INSERT INTO accounting_statement_import_jobs
        (statement_import_job_id, owner_person_id, account_id, evidence_file_id, job_status)
       VALUES (?, ?, ?, ?, 'ready')`,
      [statementImportJobId, owner, account, Number(evidenceInsert.insertId)],
    );
  });
  return getStatementImportJob({ pool, personId: owner, statementImportJobId });
}

export async function getStatementImportJob({ pool, personId, statementImportJobId }) {
  const row = await loadStatementJob(pool, personId, statementImportJobId);
  return statementJobValue(row);
}

export async function listStatementImportJobs({ pool, personId, accountId = null, limit = 25 }) {
  const owner = ownerId(personId);
  const resolvedLimit = Math.min(Math.max(Number(limit) || 25, 1), 100);
  const clauses = ["sij.owner_person_id = ?"];
  const params = [owner];
  if (accountId != null) {
    clauses.push("sij.account_id = ?");
    params.push(positiveId(accountId, "Statement account", "ACCOUNT_NOT_FOUND"));
  }
  const [rows] = await pool.query(
    `${statementJobSelect}
      WHERE ${clauses.join(" AND ")}
      ORDER BY sij.updated_at DESC, sij.statement_import_job_id DESC LIMIT ?`,
    [...params, resolvedLimit],
  );
  return rows.map(statementJobValue);
}

export async function listStatementImportJobObjectsPage(pool, personId, {
  limit = 100, cursor = null, statementImportJobId = null, accountId = null,
} = {}) {
  const resolvedLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const clauses = ["sij.owner_person_id = ?"];
  const params = [ownerId(personId)];
  if (statementImportJobId != null) {
    if (cursor != null || accountId != null) throw statementError(
      "An exact statement-job ID cannot be combined with other filters.", "INVALID_STATEMENT_JOB_OBJECT_FILTER");
    clauses.push("sij.statement_import_job_id = ?");
    params.push(jobId(statementImportJobId));
  } else {
    if (cursor != null) {
      clauses.push("sij.statement_import_job_id < ?");
      params.push(jobId(cursor));
    }
    if (accountId != null) {
      clauses.push("sij.account_id = ?");
      params.push(positiveId(accountId, "Statement account", "ACCOUNT_NOT_FOUND"));
    }
  }
  const [rows] = await pool.query(
    `${statementJobSelect}
      WHERE ${clauses.join(" AND ")}
      ORDER BY sij.statement_import_job_id DESC LIMIT ?`,
    [...params, resolvedLimit + 1],
  );
  const objects = rows.slice(0, resolvedLimit).map(statementJobValue);
  return { objects, nextCursor: rows.length > resolvedLimit ? objects.at(-1).id : null };
}

export async function listEvidenceFileObjectsPage(pool, personId, {
  limit = 100, cursor = null, evidenceFileId = null, mediaTypes = null, maximumBytes = null,
} = {}) {
  const resolvedLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const clauses = ["ef.owner_person_id = ?"];
  const params = [ownerId(personId)];
  if (evidenceFileId != null) {
    if (cursor != null) throw statementError("An exact evidence ID cannot be combined with a cursor.",
      "INVALID_EVIDENCE_OBJECT_FILTER");
    clauses.push("ef.evidence_file_id = ?");
    params.push(positiveId(evidenceFileId, "Evidence file"));
  } else if (cursor != null) {
    clauses.push("ef.evidence_file_id < ?");
    params.push(positiveId(cursor, "Evidence cursor"));
  }
  if (mediaTypes?.length) {
    clauses.push(`ef.media_type IN (${mediaTypes.map(() => "?").join(",")})`);
    params.push(...mediaTypes);
  }
  if (maximumBytes != null) { clauses.push("ef.byte_size <= ?"); params.push(maximumBytes); }
  const [rows] = await pool.query(
    `SELECT ef.evidence_file_id, ef.original_file_name, ef.media_type, ef.byte_size, ef.sha256,
            ef.start_date, ef.start_amount_units, ef.end_date, ef.end_amount_units,
            ef.currency_id AS evidence_currency_id,
            ec.CurrencyAbbreviation AS evidence_currency_code, ec.scale AS evidence_currency_scale,
            ef.created_at
       FROM accounting_evidence_files ef
       LEFT JOIN currencies ec ON ec.currency_id = ef.currency_id
      WHERE ${clauses.join(" AND ")}
      ORDER BY ef.evidence_file_id DESC LIMIT ?`,
    [...params, resolvedLimit + 1],
  );
  const objects = rows.slice(0, resolvedLimit).map(evidenceValue);
  return { objects, nextCursor: rows.length > resolvedLimit ? String(objects.at(-1).id) : null };
}

export async function startStatementImportJob({ pool, personId, statementImportJobId }) {
  const existing = await getStatementImportJob({ pool, personId, statementImportJobId });
  if (![...STATEMENT_EVIDENCE_MEDIA_TYPES, TRANSACTION_LIST_EVIDENCE_MEDIA_TYPE]
    .includes(existing.evidenceFile.mediaType)) {
    throw statementError("This work item does not contain supported one-account evidence.",
      "UNSUPPORTED_ONE_ACCOUNT_EVIDENCE", { mediaType: existing.evidenceFile.mediaType }, 409);
  }
  return withPoolTransaction(pool, async (connection) => {
    await connection.query("SELECT person_id FROM people2_people WHERE person_id = ? FOR UPDATE",
      [ownerId(personId)]);
    const row = await loadStatementJob(connection, personId, statementImportJobId, { lock: true });
    if (row.anchored_import_json) {
      throw statementError("Restart this import from its saved evidence to use the standard workflow.", "IMPORT_MODE_MISMATCH", undefined, 409);
    }
    let transitioned = false;
    if (row.job_status === "ready") {
      const [active] = await connection.query(
        `${statementJobSelect}
          WHERE sij.owner_person_id = ? AND sij.job_status = 'processing'
            AND sij.statement_import_job_id <> ?
          ORDER BY sij.updated_at, sij.statement_import_job_id FOR UPDATE`,
        [ownerId(personId), row.statement_import_job_id],
      );
      if (active.length) {
        const blockingJobs = active.map((activeRow) => {
          const { objectType, id, sourceRef, displayName, status, updatedAt } = statementJobValue(activeRow);
          return { objectType, id, sourceRef, displayName, status, updatedAt };
        });
        throw Object.assign(statementError(
          "Other imports are marked as processing. Finish or restart the listed jobs in Accounting before trying again.",
          "STATEMENT_PROCESSING_SERIAL_CONFLICT", { activeJobId: blockingJobs[0].id, blockingJobs }, 409,
        ), { retryable: false });
      }
      await connection.query(
        `UPDATE accounting_statement_import_jobs
            SET job_status = 'processing', updated_at = UTC_TIMESTAMP(6)
          WHERE statement_import_job_id = ? AND owner_person_id = ?`,
        [row.statement_import_job_id, ownerId(personId)],
      );
      row.job_status = "processing";
      row.updated_at = new Date().toISOString();
      transitioned = true;
    } else if (row.job_status !== "processing") {
      throw statementError(row.job_status === "preview_ready"
        ? "This statement job already has a pending preview. Review or restart it instead of processing it again."
        : "This statement import is already committed.",
      row.job_status === "preview_ready" ? "STATEMENT_PREVIEW_ALREADY_READY" : "STATEMENT_IMPORT_ALREADY_COMMITTED",
      undefined, 409);
    }
    return { job: statementJobValue(row), transitioned };
  });
}

export async function startTransactionListImportJob(options) {
  return startStatementImportJob(options);
}

export async function bindStatementImportPreview({
  pool, personId, statementImportJobId, importPlanId, canonicalArtifactId, evidenceMetadata,
}) {
  return withPoolTransaction(pool, async (connection) => {
    const row = await loadStatementJob(connection, personId, statementImportJobId, { lock: true });
    if (row.job_status === "committed") throw statementError("The statement import is already committed.",
      "STATEMENT_IMPORT_ALREADY_COMMITTED", undefined, 409);
    if (row.job_status === "preview_ready") {
      if (String(row.import_plan_id) !== String(importPlanId)
          || String(row.canonical_artifact_id) !== String(canonicalArtifactId)) {
        throw statementError("This statement job is already bound to a different preview.",
          "STATEMENT_PREVIEW_BINDING_CONFLICT", undefined, 409);
      }
      return statementJobValue(row);
    }
    if (row.job_status !== "processing") throw statementError("Start this statement job before submitting extraction.",
      "STATEMENT_JOB_NOT_PROCESSING", undefined, 409);
    const metadata = evidenceMetadata ?? {};
    const datePattern = /^\d{4}-\d{2}-\d{2}$/u;
    const integerPattern = /^-?\d+$/u;
    for (const [name, value] of [["startDate", metadata.startDate], ["endDate", metadata.endDate]]) {
      if (value != null && !datePattern.test(String(value))) {
        throw statementError(`Evidence ${name} must be an ISO calendar date or null.`,
          "INVALID_EVIDENCE_METADATA");
      }
    }
    for (const [name, value] of [["startAmountUnits", metadata.startAmountUnits],
      ["endAmountUnits", metadata.endAmountUnits]]) {
      if (value != null && !integerPattern.test(String(value))) {
        throw statementError(`Evidence ${name} must be signed integer native units or null.`,
          "INVALID_EVIDENCE_METADATA");
      }
    }
    const currencyId = positiveId(metadata.currencyId, "Evidence currency", "INVALID_EVIDENCE_METADATA");
    await connection.query(
      `UPDATE accounting_evidence_files
          SET start_date = ?, start_amount_units = ?, end_date = ?, end_amount_units = ?, currency_id = ?
        WHERE evidence_file_id = ? AND owner_person_id = ?`,
      [metadata.startDate ?? null, metadata.startAmountUnits ?? null,
        metadata.endDate ?? null, metadata.endAmountUnits ?? null, currencyId,
        row.evidence_file_id, ownerId(personId)],
    );
    await connection.query(
      `UPDATE accounting_statement_import_jobs
          SET job_status = 'preview_ready', import_plan_id = ?, canonical_artifact_id = ?,
              updated_at = UTC_TIMESTAMP(6)
        WHERE statement_import_job_id = ? AND owner_person_id = ?`,
      [String(importPlanId), String(canonicalArtifactId), row.statement_import_job_id, ownerId(personId)],
    );
    return getStatementImportJob({ pool: connection, personId, statementImportJobId: row.statement_import_job_id });
  });
}

export async function restartStatementImportJob({ pool, personId, statementImportJobId }) {
  const newJobId = randomUUID();
  const removed = await withPoolTransaction(pool, async (connection) => {
    const row = await loadStatementJob(connection, personId, statementImportJobId, { lock: true });
    if (row.job_status === "committed") throw statementError(
      "A committed statement import cannot be restarted. Use the committed-import removal workflow.",
      "COMMITTED_STATEMENT_RESTART_FORBIDDEN", undefined, 409);
    await connection.query(
      `DELETE FROM accounting_statement_import_jobs
        WHERE statement_import_job_id = ? AND owner_person_id = ?`,
      [row.statement_import_job_id, ownerId(personId)],
    );
    if (row.import_plan_id != null) {
      await connection.query(
        `DELETE FROM accounting_import_plans
          WHERE import_plan_id = ? AND owner_person_id = ? AND plan_status <> 'committed'`,
        [row.import_plan_id, ownerId(personId)],
      );
    }
    await connection.query(
      `INSERT INTO accounting_statement_import_jobs
        (statement_import_job_id, owner_person_id, account_id, evidence_file_id, job_status, exchange_import_json)
       VALUES (?, ?, ?, ?, 'ready', ?)`,
      [newJobId, ownerId(personId), row.account_id, row.evidence_file_id, row.exchange_import_json ?? null],
    );
    return { canonicalArtifactId: row.canonical_artifact_id == null ? null : String(row.canonical_artifact_id) };
  });
  return {
    job: await getStatementImportJob({ pool, personId, statementImportJobId: newJobId }),
    removedCanonicalArtifactId: removed.canonicalArtifactId,
  };
}

export async function deleteStatementImportJob({ pool, personId, statementImportJobId }) {
  const removed = await withPoolTransaction(pool, async (connection) => {
    const row = await loadStatementJob(connection, personId, statementImportJobId, { lock: true });
    if (row.job_status === "committed") throw statementError(
      "Committed source evidence cannot be cleared because it supports posted ledger data.",
      "COMMITTED_STATEMENT_DELETE_FORBIDDEN", undefined, 409);
    const [evidenceRows] = await connection.query(
      `SELECT storage_key
         FROM accounting_evidence_files
        WHERE evidence_file_id = ? AND owner_person_id = ?
        FOR UPDATE`,
      [row.evidence_file_id, ownerId(personId)],
    );
    if (!evidenceRows.length) throw statementError(
      "Evidence file not found.", "EVIDENCE_FILE_NOT_FOUND", undefined, 404);
    await connection.query(
      `DELETE FROM accounting_statement_import_jobs
        WHERE statement_import_job_id = ? AND owner_person_id = ?`,
      [row.statement_import_job_id, ownerId(personId)],
    );
    if (row.import_plan_id != null) {
      await connection.query(
        `DELETE FROM accounting_import_plans
          WHERE import_plan_id = ? AND owner_person_id = ? AND plan_status <> 'committed'`,
        [row.import_plan_id, ownerId(personId)],
      );
    }
    const [references] = await connection.query(
      `SELECT
         (SELECT COUNT(*) FROM accounting_statement_import_jobs WHERE evidence_file_id = ?) AS job_count,
         (SELECT COUNT(*) FROM line_item_evidence_links WHERE evidence_file_id = ?) AS line_count,
         (SELECT COUNT(*) FROM balance_assertion_evidence_links WHERE evidence_file_id = ?) AS assertion_count,
         (SELECT COUNT(*) FROM line_items l JOIN accounting_invoices i ON i.ledger_transaction_id = l.transaction_id
          WHERE i.owner_person_id = ? AND l.invoice_receipt_ref = ?) AS invoice_count`,
      [row.evidence_file_id, row.evidence_file_id, row.evidence_file_id, ownerId(personId),
        `accounting://evidence-files/${row.evidence_file_id}`],
    );
    const evidenceStillReferenced = Number(references[0]?.job_count ?? 0)
      + Number(references[0]?.line_count ?? 0) + Number(references[0]?.assertion_count ?? 0)
      + Number(references[0]?.invoice_count ?? 0) > 0;
    if (!evidenceStillReferenced) {
      await connection.query(
        `DELETE FROM accounting_evidence_files
          WHERE evidence_file_id = ? AND owner_person_id = ?`,
        [row.evidence_file_id, ownerId(personId)],
      );
    }
    return {
      statementImportJobId: String(row.statement_import_job_id),
      evidenceFileId: Number(row.evidence_file_id),
      evidenceDeleted: !evidenceStillReferenced,
      evidenceStorageKey: evidenceStillReferenced ? null : String(evidenceRows[0].storage_key),
      removedCanonicalArtifactId: row.canonical_artifact_id == null
        ? null : String(row.canonical_artifact_id),
    };
  });
  return removed;
}

export async function removeEvidenceStorageFile({ evidenceRoot, storageKey }) {
  if (storageKey == null) return;
  await rm(evidencePath(evidenceRoot, String(storageKey)), { force: true });
}

export async function getEvidenceFile({ pool, personId, evidenceFileId }) {
  const id = positiveId(evidenceFileId, "Evidence file", "EVIDENCE_FILE_NOT_FOUND");
  const [rows] = await pool.query(
    `SELECT evidence_file_id, original_file_name, media_type, byte_size, sha256, storage_key,
            currency_id, start_date, start_amount_units, end_date, end_amount_units, created_at
       FROM accounting_evidence_files
      WHERE evidence_file_id = ? AND owner_person_id = ?`,
    [id, ownerId(personId)],
  );
  if (!rows.length) throw statementError("Evidence file not found.", "EVIDENCE_FILE_NOT_FOUND", undefined, 404);
  return rows[0];
}

export async function readOneAccountImportEvidenceText({
  pool, evidenceRoot, personId, statementImportJobId, offset = 0, maxCharacters = 20000,
}) {
  const job = await getStatementImportJob({ pool, personId, statementImportJobId });
  if (!["text/plain", "text/csv"].includes(job.evidenceFile.mediaType)) {
    throw statementError("This evidence is not saved text. Use its authenticated PDF download descriptor instead.",
      "TEXT_EVIDENCE_REQUIRED", { mediaType: job.evidenceFile.mediaType }, 409);
  }
  const start = Number(offset);
  const limit = Number(maxCharacters);
  if (!Number.isInteger(start) || start < 0) {
    throw statementError("Text evidence offset must be a nonnegative integer.", "INVALID_TEXT_EVIDENCE_OFFSET");
  }
  if (!Number.isInteger(limit) || limit < 1000 || limit > 50000) {
    throw statementError("Text evidence maxCharacters must be between 1,000 and 50,000.",
      "INVALID_TEXT_EVIDENCE_LIMIT");
  }
  const row = await getEvidenceFile({ pool, personId, evidenceFileId: job.evidenceFile.id });
  const bytes = await readFile(evidencePath(evidenceRoot, String(row.storage_key)));
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (bytes.length !== Number(row.byte_size) || digest !== String(row.sha256)) {
    throw statementError("Stored text evidence failed integrity verification.",
      "EVIDENCE_STORAGE_CONFLICT", undefined, 500);
  }
  let value;
  try {
    value = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw statementError("Stored text evidence is not valid UTF-8.", "INVALID_TEXT_EVIDENCE", undefined, 500);
  }
  const characters = [...value];
  if (start > characters.length) {
    throw statementError("Text evidence offset is beyond the end of the source.",
      "INVALID_TEXT_EVIDENCE_OFFSET", { characterCount: characters.length });
  }
  const end = Math.min(start + limit, characters.length);
  return {
    statementImportJobId: job.id,
    evidenceFileId: job.evidenceFile.id,
    sourceRef: job.evidenceFile.sourceRef,
    fileName: job.evidenceFile.fileName,
    sha256: job.evidenceFile.sha256,
    offset: start,
    text: characters.slice(start, end).join(""),
    nextOffset: end < characters.length ? end : null,
    complete: end === characters.length,
    characterCount: characters.length,
  };
}

function contentDisposition(fileName) {
  return `attachment; filename*=UTF-8''${encodeURIComponent(safeFileName(fileName))}`;
}

function requestedRange(header, size) {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/u.exec(String(header).trim());
  if (!match || (!match[1] && !match[2])) return false;
  let start;
  let end;
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return false;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] ? Number(match[2]) : size - 1;
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || end < start) {
    return false;
  }
  return { start, end: Math.min(end, size - 1) };
}

export async function sendEvidenceFileContent({
  pool, evidenceRoot, personId, evidenceFileId, rangeHeader, method = "GET", response,
}) {
  const row = await getEvidenceFile({ pool, personId, evidenceFileId });
  const filePath = evidencePath(evidenceRoot, String(row.storage_key));
  const fileStat = await stat(filePath);
  const size = Number(row.byte_size);
  if (fileStat.size !== size) throw statementError("Stored evidence size failed verification.",
    "EVIDENCE_STORAGE_CONFLICT", undefined, 500);
  const range = requestedRange(rangeHeader, size);
  response.set("Accept-Ranges", "bytes");
  response.set("Cache-Control", "private, no-store");
  response.set("Content-Type", String(row.media_type));
  response.set("Content-Disposition", contentDisposition(row.original_file_name));
  response.set("ETag", `"sha256-${row.sha256}"`);
  response.set("X-Content-SHA256", String(row.sha256));
  if (range === false) {
    response.set("Content-Range", `bytes */${size}`);
    return response.status(416).end();
  }
  if (range) {
    response.status(206);
    response.set("Content-Range", `bytes ${range.start}-${range.end}/${size}`);
    response.set("Content-Length", String(range.end - range.start + 1));
  } else {
    response.status(200);
    response.set("Content-Length", String(size));
  }
  if (String(method).toUpperCase() === "HEAD") return response.end();
  const stream = createReadStream(filePath, range || undefined);
  stream.on("error", (error) => response.destroy(error));
  return stream.pipe(response);
}

