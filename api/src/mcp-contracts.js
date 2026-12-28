import * as z from "zod/v4";
import {
  TRANSACTION_IMPORT_MAX_LINE_ITEMS,
} from "./transaction-import-limits.js";
import {
  artifactUploadContract,
} from "./artifact-upload.js";
import { SIGNED_DECIMAL_INPUT_PATTERN_SOURCE } from "./money.js";

// Removing schema projections changes MCP output shapes; clients must rediscover these version-2 contracts.
export const MCP_CONTRACT_VERSION = 2;
export const MCP_SERVER_VERSION = "0.20.0";

export const entityReferenceSchema = z.object({
  type: z.string().min(1),
  id: z.union([z.string().min(1), z.number().int().nonnegative()]),
});

export const resultMetadataSchema = z.object({
  complete: z.boolean().describe("Whether this result includes every matching item; false requires following nextCursor."),
  returned: z.number().int().nonnegative().describe("Number of items returned in this page."),
  nextCursor: z.string().nullable().describe("Opaque continuation for the next page, or null when complete."),
  sourceRefs: z.array(z.string().min(1)).describe("Stable provider references for items in this result."),
});

export const effectReceiptSchema = z.object({
  receiptId: z.string().uuid(),
  tool: z.string().min(1),
  argumentsSha256: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  outcome: z.enum(["created", "updated", "upserted", "deleted", "committed", "unchanged"]),
  entityRefs: z.array(entityReferenceSchema),
  observedAt: z.string().datetime(),
});

export const retryDescriptorSchema = z.object({
  protocol: z.literal("agent-slayer.retry-descriptor"),
  version: z.literal(1),
  retryable: z.boolean(),
  reason_code: z.string().min(1).max(100).regex(/^[a-z][a-z0-9_]*$/),
  requires_new_client_request_id: z.boolean(),
  preserve_complete_original_batch: z.boolean(),
  retry_after_ms: z.number().int().nonnegative().nullable(),
});

export function makeRetryDescriptor(reasonCode, {
  retryable = true,
  preserveCompleteOriginalBatch = false,
  retryAfterMs = null,
} = {}) {
  const normalizedReason = String(reasonCode ?? "provider_error").toLocaleLowerCase("en-US")
    .replace(/[^a-z0-9_]+/g, "_").replace(/^[^a-z]+/, "").slice(0, 100) || "provider_error";
  return {
    protocol: "agent-slayer.retry-descriptor",
    version: 1,
    retryable,
    reason_code: normalizedReason,
    requires_new_client_request_id: false,
    preserve_complete_original_batch: preserveCompleteOriginalBatch,
    retry_after_ms: retryAfterMs,
  };
}

export const structuredErrorSchema = z.object({
  contractVersion: z.literal(MCP_CONTRACT_VERSION),
  status: z.literal("error"),
  code: z.string().min(1),
  message: z.string().min(1),
  details: z.json().nullable(),
  recoverable: z.boolean(),
  retry: retryDescriptorSchema.nullable(),
  requiredAction: z.string().min(1).optional(),
});

export function successOutputSchema(shape, statuses = ["success"], errorSchema = structuredErrorSchema) {
  return z.union([
    z.object({
      contractVersion: z.literal(MCP_CONTRACT_VERSION),
      status: z.enum(statuses),
      ...shape,
    }),
    errorSchema,
  ]);
}

export const currencySchema = z.object({
  id: z.number().int().positive().describe("Stable accounting-unit ID used by accounts and transactions."),
  code: z.string().min(1).describe("Short code or abbreviation for this currency, security, commodity, or custom unit."),
  displayName: z.string().min(1).describe("Human-facing name of the accounting unit."),
  type: z.enum(["iso_4217", "crypto", "security", "commodity", "custom"])
    .describe("Kind of accounting unit; this classification does not supply a price or exchange rate."),
  scale: z.number().int().min(0).max(18).describe("Decimal places used to display integer native-unit amounts."),
  ownerPersonId: z.number().int().positive().nullable().describe("Owner of a private unit, or null for a global catalog unit."),
  userDefined: z.boolean().describe("Whether this unit belongs to the authenticated user's private catalog."),
});

export const accountSchema = z.object({
  id: z.number().int().positive().describe("Stable owner-scoped ledger account ID."),
  name: z.string().min(1).describe("Local account name within its parent; it may name a provider such as Coinbase."),
  description: z.string().nullable().describe("Optional user-written explanation of the account."),
  placeholder: z.boolean().describe("Whether this account organizes children and cannot receive postings."),
  suspense: z.boolean().describe("Whether the owner designated this account to hold unresolved imported counterlines in its native currency."),
  parentAccountId: z.number().int().positive().nullable().describe("Parent account ID in this user's chart, or null for a root account."),
  type: z.enum(["asset", "liability", "equity", "income", "expense"])
    .describe("Accounting classification chosen by the user for this account."),
  currencyId: z.number().int().positive().describe("ID of the account's native currency or accounting unit."),
  currencyCode: z.string().min(1).describe("Code of the account's native currency or accounting unit."),
  scale: z.number().int().min(0).max(18).describe("Decimal places in the account's native-unit display."),
  balanceUnits: z.string().regex(/^-?\d+$/).describe("Normal account balance in native units: debit minus credit for assets and expenses; credit minus debit for liabilities, income, and equity."),
  archivedAt: z.string().nullable().describe("Archive timestamp, or null while the account is active."),
  lastViewedAt: z.string().datetime().nullable()
    .describe("UTC instant when the owner most recently opened this account in the interactive application, or null if no durable view is recorded."),
});

export const transactionListItemSchema = z.object({
  id: z.number().int().positive().describe("Stable owner-scoped transaction ID."),
  date: z.string().describe("Accounting calendar date, not the time the row was entered."),
  transactionAt: z.string().datetime().nullable().describe("Optional source event instant in UTC; null when only an accounting date is known."),
  description: z.string().nullable().describe("Optional user-written explanation of the transaction."),
  state: z.enum(["draft", "posted", "voided"]).describe("Transaction lifecycle state; posted entries affect balances."),
  valuationCurrencyId: z.number().int().positive().describe("Currency ID used to value and balance this transaction."),
  valuationCurrencyCode: z.string().min(1).describe("Code of the transaction valuation currency."),
  scale: z.number().int().min(0).max(18).describe("Decimal places in the valuation currency."),
  lineItemCount: z.number().int().nonnegative().describe("Number of postings in the transaction."),
});

const transactionLineSchema = z.object({
  id: z.number().int().positive().describe("Stable ID of this posting within the ledger."),
  amountUnits: z.string().regex(/^-?\d+$/).describe("Signed integer amount in the referenced account's native unit."),
  valueUnits: z.string().regex(/^-?\d+$/).nullable()
    .describe("Signed integer value in the transaction valuation currency; null for legacy lines without a stored value."),
  reconciliationState: z.enum(["unreconciled", "cleared", "reconciled"]).describe("Reconciliation status of this posting."),
  reconciledAt: z.string().nullable().describe("Reconciliation calendar date, or null when unreconciled."),
  memo: z.string().nullable().describe("Optional explanation specific to this posting."),
  sourceAt: z.string().datetime().nullable().optional().describe("Exact UTC source instant for this posting when supplied."),
  accountId: z.number().int().positive().describe("Owner-scoped account receiving this posting."),
  accountName: z.string().min(1).describe("Current local name of the posting account."),
  currencyId: z.number().int().positive().describe("Native currency ID of the posting account."),
  currencyCode: z.string().min(1).describe("Native currency code of the posting account."),
  scale: z.number().int().min(0).max(18).describe("Decimal places for amountUnits in the account's native unit."),
  tags: z.array(z.object({ key: z.string().min(1), value: z.string().min(1) }))
    .describe("Reusable owner-scoped key-value tags assigned to this posting."),
});

export const transactionSchema = z.object({
  id: z.number().int().positive().describe("Stable owner-scoped transaction ID."),
  date: z.string().describe("Accounting calendar date of this transaction."),
  transactionAt: z.string().datetime().nullable().describe("Optional source event instant in UTC; independent of the ledger date."),
  description: z.string().nullable().describe("Optional user-written explanation of the complete transaction."),
  state: z.enum(["draft", "posted", "voided"]).describe("Transaction lifecycle state; posted entries affect balances."),
  valuationCurrencyId: z.number().int().positive().describe("Currency ID in which line values must sum to zero."),
  lineItems: z.array(transactionLineSchema).describe("Complete signed postings and their current account details."),
  rates: z.array(z.object({
    id: z.number().int().positive().describe("Stable ID of this exact exchange rate."),
    fromUnits: z.string().regex(/^\d+$/).describe("Positive source-currency units in the exact ratio."),
    fromCurrencyId: z.number().int().positive().describe("Source currency ID of the ratio."),
    toUnits: z.string().regex(/^\d+$/).describe("Positive target-currency units in the exact ratio."),
    toCurrencyId: z.number().int().positive().describe("Target currency ID of the ratio."),
  })).describe("Transaction exchange rates retained for legacy valuation evidence."),
  mergedTransactions: z.array(z.object({
    absorbedTransactionId: z.number().int().positive(),
    originalDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    originalDescription: z.string().nullable(),
    sourceSystem: z.string().nullable(),
    sourceId: z.string().nullable(),
    sourceFingerprint: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
    mergedAt: z.string().datetime(),
  })).optional().describe("Original header and source identities absorbed when exact imported transfer sides were connected."),
});

export const accountingQuestionSchema = z.object({
  lineItemId: z.number().int().positive().describe("Stable question identity and the suspense posting line to reclassify."),
  transactionId: z.number().int().positive(),
  transactionDate: z.string(),
  transactionDescription: z.string().nullable(),
  transactionState: z.enum(["draft", "posted", "voided"]),
  accountId: z.number().int().positive(),
  accountName: z.string().min(1),
  accountFullName: z.string().min(1),
  currencyId: z.number().int().positive(),
  currencyCode: z.string().min(1),
  scale: z.number().int().min(0).max(18),
  amountUnits: z.string().regex(/^-?\d+$/),
  valueUnits: z.string().regex(/^-?\d+$/).nullable(),
  memo: z.string().nullable(),
  status: z.enum(["open", "resolved"]),
  audience: z.string().min(1),
  prompt: z.string().min(1),
  resolution: z.string().nullable(),
  resolvedAt: z.string().datetime().nullable(),
  targetAccountId: z.number().int().positive().nullable(),
});

const transactionSearchLineSchema = z.object({
  id: z.number().int().positive(),
  amountUnits: z.string().regex(/^-?\d+$/),
  amountDecimal: z.string().regex(/^-?\d+(?:\.\d+)?$/),
  valueUnits: z.string().regex(/^-?\d+$/).nullable(),
  memo: z.string().nullable(),
  sourceId: z.string().nullable(),
  reconciliationState: z.enum(["unreconciled", "cleared", "reconciled"]),
  reconciledAt: z.string().nullable(),
  accountId: z.number().int().positive(),
  accountName: z.string().min(1),
  accountFullName: z.string().min(1),
  accountDescription: z.string().nullable(),
  currencyId: z.number().int().positive(),
  currencyCode: z.string().min(1),
  scale: z.number().int().min(0).max(18),
  tags: z.array(z.object({ key: z.string().min(1), value: z.string().min(1) })),
});

const transactionSearchImportSourceSchema = z.object({
  importJobId: z.string().uuid(),
  sourceSystem: z.string().min(1),
  sourceFileName: z.string().min(1),
  externalId: z.string().min(1),
  status: z.enum(["staged", "reused", "exception", "committed"]),
  issues: z.array(z.object({ code: z.string().min(1), message: z.string().min(1), details: z.json().nullable() })),
});

export const transactionSearchItemSchema = z.object({
  id: z.number().int().positive(),
  date: z.string(),
  description: z.string().nullable(),
  state: z.enum(["draft", "posted", "voided"]),
  valuationCurrencyId: z.number().int().positive(),
  valuationCurrencyCode: z.string().min(1),
  valuationScale: z.number().int().min(0).max(18),
  sourceSystem: z.string().nullable(),
  externalId: z.string().nullable(),
  hasIssues: z.boolean(),
  issueCodes: z.array(z.string().min(1)),
  matchedFields: z.array(z.string().min(1)),
  matchedLineItemIds: z.array(z.number().int().positive()),
  lineItems: z.array(transactionSearchLineSchema),
  importSources: z.array(transactionSearchImportSourceSchema),
});

export const balanceAssertionSchema = z.object({
  id: z.number().int().positive(),
  accountId: z.number().int().positive(),
  accountName: z.string().min(1),
  date: z.string(),
  knownBalanceUnits: z.string().regex(/^-?\d+$/).describe("User-entered normal account balance in native units."),
  calculatedBalanceUnits: z.string().regex(/^-?\d+$/).describe("Calculated normal account balance in native units."),
  differenceUnits: z.string().regex(/^-?\d+$/).describe("Known normal balance minus calculated normal balance."),
  matches: z.boolean(),
  currencyId: z.number().int().positive(),
  currencyCode: z.string().min(1),
  scale: z.number().int().min(0).max(18),
});

export const referenceRateSchema = z.object({
  id: z.number().int().positive(),
  validAt: z.string().datetime(),
  fromUnits: z.string().regex(/^\d+$/),
  fromCurrencyId: z.number().int().positive(),
  fromCurrencyCode: z.string().min(1),
  fromScale: z.number().int().min(0).max(18),
  toUnits: z.string().regex(/^\d+$/),
  toCurrencyId: z.number().int().positive(),
  toCurrencyCode: z.string().min(1),
  toScale: z.number().int().min(0).max(18),
});

const reconciliationAnchorSchema = z.object({
  assertionId: z.number().int().positive().nullable(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  knownBalanceUnits: z.string().regex(/^-?\d+$/).nullable(),
  calculatedBalanceUnits: z.string().regex(/^-?\d+$/),
});

export const statementReconciliationContextSchema = z.object({
  interval: z.object({
    openingBalanceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    closingBalanceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    includedTransactionDates: z.string().min(1),
  }),
  accounts: z.array(z.object({
    accountId: z.number().int().positive(),
    accountFullName: z.string().min(1),
    accountType: z.enum(["asset", "liability", "equity", "income", "expense"]),
    currencyId: z.number().int().positive(),
    currencyCode: z.string().min(1),
    scale: z.number().int().min(0).max(18),
    opening: reconciliationAnchorSchema,
    closing: reconciliationAnchorSchema,
    requiredNormalMovementUnits: z.string().regex(/^-?\d+$/).nullable()
      .describe("Closing known balance minus opening known balance, expressed in the account's normal-balance sign."),
    postedLineItemMovementUnits: z.string().regex(/^-?\d+$/)
      .describe("Sum of already-posted debit-positive line-item units in the interval."),
    remainingLineItemMovementUnits: z.string().regex(/^-?\d+$/).nullable()
      .describe("Exact debit-positive native-unit total that not-yet-posted imported lines must contribute for this account."),
    grounded: z.boolean(),
    postable: z.boolean(),
  })),
  grounded: z.boolean(),
  evidenceRefs: z.array(z.string().min(1)),
  missingAssertions: z.array(z.object({
    accountId: z.number().int().positive(),
    balanceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  })),
  workflow: z.object({
    evidenceOrder: z.array(z.string().min(1)),
    rules: z.array(z.string().min(1)),
  }),
});

const statementObservationIdSchema = z.string().regex(/^sha256:[0-9a-f]{64}$/);

export const statementObservationAnalysisSchema = z.object({
  reconciliation: statementReconciliationContextSchema,
  observations: z.array(z.object({
    id: statementObservationIdSchema,
    sourceDocumentId: z.string().min(1),
    sourceRecordId: z.string().min(1),
    accountId: z.number().int().positive(),
    accountFullName: z.string().min(1),
    currencyId: z.number().int().positive(),
    currencyCode: z.string().min(1),
    scale: z.number().int().min(0).max(18),
    transactionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    outsideBalanceInterval: z.boolean(),
    occurredAt: z.string().datetime().nullable(),
    amountDecimal: z.string().min(1),
    amountUnits: z.string().regex(/^-?\d+$/),
    description: z.string().nullable(),
    reference: z.string().nullable(),
  })),
  duplicateAnalysis: z.object({
    ledgerCandidates: z.array(z.object({
      observationId: statementObservationIdSchema,
      candidates: z.array(z.object({
        transactionId: z.number().int().positive(),
        lineItemId: z.number().int().positive(),
        classification: z.enum(["exact_source_duplicate", "strong_duplicate_candidate",
          "probable_duplicate", "possible_duplicate", "source_reference_conflict"]),
        recommendation: z.enum(["exclude_from_new_import", "review_candidate",
          "exclude_when_balance_or_text_corroborates", "do_not_import_until_resolved"]),
        score: z.number().int().nonnegative(),
        reasons: z.array(z.string().min(1)),
        existing: z.object({
          transactionDate: z.string(), amountUnits: z.string().regex(/^-?\d+$/),
          description: z.string().nullable(), lineMemo: z.string().nullable(),
          transactionSourceId: z.string().nullable(), transactionSourceSystem: z.string().nullable(),
          transactionState: z.enum(["draft", "posted"]), lineSourceId: z.string().nullable(),
        }),
      })),
    })),
    inputCandidates: z.array(z.object({
      observationIds: z.array(statementObservationIdSchema).length(2),
      classification: z.enum(["exact_cross_document_duplicate", "overlapping_source_candidate"]),
      recommendation: z.enum(["keep_one_observation", "review_candidate"]),
      reasons: z.array(z.string().min(1)),
    })),
    exactLedgerDuplicateObservationIds: z.array(statementObservationIdSchema),
    ambiguousExactLedgerObservationIds: z.array(statementObservationIdSchema),
    exactInputDuplicateObservationIds: z.array(statementObservationIdSchema),
    unresolvedCandidateCount: z.number().int().nonnegative(),
  }),
  transferCandidates: z.array(z.object({
    outgoingObservationId: statementObservationIdSchema,
    incomingObservationId: statementObservationIdSchema,
    classification: z.enum(["strong_transfer_candidate", "possible_transfer_candidate"]),
    score: z.number().int().nonnegative(),
    reasons: z.array(z.string().min(1)),
    nativeCurrencyCode: z.string().min(1),
    outgoingUnits: z.string().regex(/^\d+$/),
    incomingUnits: z.string().regex(/^\d+$/),
    possibleFeeUnits: z.string().regex(/^\d+$/).nullable(),
  })),
  ambiguousTransferObservationIds: z.array(statementObservationIdSchema),
  balanceCheckpoints: z.array(balanceAssertionSchema),
  importDecisions: z.array(z.object({
    observationId: statementObservationIdSchema,
    decision: z.enum(["include", "exclude"]),
    confidence: z.enum(["verified_checkpoint", "certain", "probable", "balance_supported", "tentative", "ambiguous"]),
    reason: z.string().min(1),
    matchedTransactionIds: z.array(z.number().int().positive()),
    balanceCheckpointDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  })),
  proposedNewObservationIds: z.array(statementObservationIdSchema),
  coverage: z.array(z.object({
    accountId: z.number().int().positive(), accountFullName: z.string().min(1),
    currencyCode: z.string().min(1), scale: z.number().int().min(0).max(18),
    requiredRemainingUnits: z.string().regex(/^-?\d+$/).nullable(),
    allExtractedObservationUnits: z.string().regex(/^-?\d+$/),
    proposedNewObservationUnits: z.string().regex(/^-?\d+$/),
    residualAfterProposedUnits: z.string().regex(/^-?\d+$/).nullable(),
    balanced: z.boolean(),
  })),
  readyForTransactionAssembly: z.boolean().describe("The observations can be assembled into an account import review; the current included count may be zero."),
  rules: z.array(z.string().min(1)),
});

export const CAPABILITY_MANIFEST_URI = "accounting://manifest/capabilities/v1";

export const transactionImportArtifactUpload = artifactUploadContract;
export const singleAccountStatementArtifactUpload = Object.freeze({
  ...artifactUploadContract,
  transportId: "single_account_statement_import",
});
export const statementImportJobArtifactUpload = Object.freeze({
  ...artifactUploadContract,
  transportId: "statement_import_job",
});
export const transactionListImportJobArtifactUpload = Object.freeze({
  ...artifactUploadContract,
  transportId: "transaction_list_import_job",
});
export const purchaseEvidenceJobArtifactUpload = Object.freeze({
  ...artifactUploadContract,
  transportId: "purchase_evidence_job",
});
export const referenceRateArtifactUpload = Object.freeze({
  ...artifactUploadContract,
  transportId: "reference_rate_import",
});

export const SINGLE_ACCOUNT_STATEMENT_IMPORT_SCHEMA_URI =
  "accounting://schemas/single-account-statement-import-record/v1";
export const singleAccountStatementImportCanonicalJsonSchema = Object.freeze({
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: SINGLE_ACCOUNT_STATEMENT_IMPORT_SCHEMA_URI,
  title: "Canonical single-account statement line record",
  description: "One dated signed normal-balance movement or retained zero-amount line for one already-selected account.",
  type: "object",
  additionalProperties: false,
  required: ["source_record_id", "transaction_date", "amount_decimal", "available_text"],
  properties: {
    source_record_id: { type: "string", minLength: 1, maxLength: 96 },
    transaction_date: { type: "string", format: "date", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    amount_decimal: { type: "string", pattern: SIGNED_DECIMAL_INPUT_PATTERN_SOURCE, maxLength: 128,
      description: "Signed movement of the selected account's displayed normal balance: positive increases that balance, negative decreases it, and zero retains the source line without changing the balance. This is not a generic cash-flow sign or raw debit/credit." },
    available_text: { type: ["string", "null"], maxLength: 16000 },
  },
});

export const accountingCapabilityManifest = Object.freeze({
  contractVersion: MCP_CONTRACT_VERSION,
  server: {
    name: "chapeaux-fous-accounting",
    title: "Chapeaux Fous Accounting",
    version: MCP_SERVER_VERSION,
    instructions: "For one-account evidence uploaded to Accounting, resolve the stable accounting.statement_import_job reference and follow the user-selected workflow independently of file format. Call start_statement_import_job when the evidence should be interpreted as a statement with possible period and balance facts. Call start_transaction_list_import_job when it should be interpreted only as dated movements; discard irrelevant copied noise and submit supported movements without inventing statement balances or categories. Either workflow may use PDF, image, TXT, or CSV evidence. Every start result supplies download for the complete immutable original with sourceRef, media type, byte count, SHA-256, authenticated endpoint, and byte-range support. Deliver PDF and images directly to a document- or vision-capable model at high detail. Materialize TXT/CSV as a provider-derived native file carrying the accounting.evidence_file source identity so deterministic file inspection and transformation can process the complete dataset without model-context paging. Never confuse the provider evidence ID with a native files.file ID. textAccess is a compatibility fallback for bounded UTF-8 reads, not the normal large-table path. Do not substitute server metadata, omit content, filter small print, or place evidence bytes in MCP JSON. For every one-account import, use the bound account type and returned signConvention: canonical amount_decimal is movement of that account's displayed normal balance, not generic spending or raw debit/credit. In particular, a credit-card purchase normally increases the liability and is positive, while a payment, refund, or credit decreases it and is negative. Determine statement period start date, opening balance, period end date, and closing balance separately across the entire statement evidence; each determination has its own found flag and may exist without its paired date or amount. Accounting retains the opening pair as statement evidence and may use it to validate movement, but never creates a ledger known-balance assertion from it. Only a found closing date and closing balance can create a known-balance assertion. Produce complete structured movement objects matching the returned canonical schema; the host validates and materializes their JSON Lines artifact before uploading it through the selected submission tool's advertised transport. For accounting.purchase_evidence_job references, start the exact job, search connected receipt emails and supplied files, and submit only canonical item evidence that exactly reconciles to selected charge amounts; Accounting allocates receipt tax and explicit signed order adjustments and owns the ledger split. Do not guess categories or commit without approval. Jobs process serially. For a statement attached directly to the agent instead, first identify exactly one accounting.account object and use start_single_account_statement_import followed by import_single_account_statement_artifact; use inline import_single_account_statement only for bounded records already present directly in the interaction. Never send one-account rows through generic transaction-import jobs or exception-by-exception repair. Report absent evidence values without asking the user to supply them. Do not guess or submit a suspense account, counteraccount, category, fee, price, or transfer during initial intake. Accounting resolves the designated same-currency suspense account. Only a ready result with an importPlanId means a durable preview exists; it is pending and not posted until the exact plan is approved and committed. On error, say clearly that no preview was saved. Do not enumerate every source row unless asked. After statement commit, check any known closing balance and reconcile only when it matches. Mutations return effect receipts. Import and deletion workflows require an exact provider plan followed by the matching commit tool.",
    artifactUpload: artifactUploadContract,
  },
  capabilities: [
    {
      id: "accounting.schema",
      title: "Accounting schema semantics",
      summary: "Read live MariaDB table and column comments for accounting storage.",
      aliases: ["ledger schema", "accounting semantics"],
      guidance: "Use for storage meanings; business rules and authorization belong to the focused tool contracts.",
      tools: ["describe_accounting_schema"],
      dependencies: [],
      attachmentHints: [],
      contextViews: [],
    },
    {
      id: "accounting.invoices",
      title: "Invoices and Stripe payments",
      summary: "Draft, post, send, adopt, and track invoices and Stripe collection.",
      aliases: ["invoice", "invoices", "billing", "get paid", "stripe", "accounts receivable"],
      guidance: "Use payer name and email snapshots. Supply payer_contact_ref when the user or contact provider has supplied a durable external reference. Preserve its exact value and resolve it through the contact owner. Draft account assignments are prospective. Use issue_invoice for an explicit request to post and issue an invoice without Stripe. For an invoice funded by an advance, read the paid source invoice and its available advance line first. Prepare Stripe sending only on an explicit send request and execute the exact provider handoff after confirmation. Adopt an existing Stripe invoice by its exact ID. Keep collection status distinct from ledger posting.",
      tools: ["list_invoices", "create_invoice", "update_invoice", "assign_invoice_accounts", "issue_invoice",
        "list_invoice_payment_credits", "record_invoice_payment", "link_invoice_payment",
        "prepare_invoice_send", "send_invoice", "adopt_stripe_invoice", "get_stripe_setup"],
      dependencies: ["accounting.accounts"],
      attachmentHints: [],
      contextViews: [],
    },
    {
      id: "accounting.currencies",
      title: "Currencies and accounting units",
      summary: "Read and create owner-accessible currencies, securities, commodities, and custom units.",
      aliases: ["currencies", "commodities", "securities"],
      guidance: "Never infer an unknown native-unit scale.",
      tools: ["list_currencies", "create_currency"],
      dependencies: [],
      attachmentHints: [],
      contextViews: ["accounting.currencies.active"],
    },
    {
      id: "accounting.accounts",
      title: "Chart of accounts",
      summary: "Read, create, update, import, and safely delete ledger accounts, including named bank, exchange, and crypto accounts.",
      aliases: ["accounts", "account tree", "chart of accounts", "bank accounts", "exchange accounts", "crypto accounts"],
      guidance: "Deletion requires preview, explicit confirmation, commit, and post-commit verification.",
      tools: ["list_accounts", "list_account_objects", "create_account", "update_account", "import_account_tree", "get_account_tree_import_plan", "commit_account_tree_import", "preview_delete_account", "get_account_delete_plan", "commit_delete_account"],
      dependencies: ["accounting.currencies"],
      attachmentHints: ["Account-tree files must be converted to one complete batch; preserve the complete batch on retry."],
      contextViews: ["accounting.accounts.active_paths", "accounting.objects.accounts"],
    },
    {
      id: "accounting.transactions",
      title: "Double-entry transactions and purchase evidence",
      summary: "Read, create, import, verify, merge exact suspense transfers, and permanently delete transactions, and turn receipt evidence for selected suspense charges into reviewable item splits.",
      aliases: ["transactions", "journal entries", "ledger entries", "purchase evidence", "receipt emails",
        "Amazon receipts", "suspense classification", "account transfer", "credit card payment"],
      guidance: "For a copied accounting.purchase_evidence_job, resolve and start that exact job, search connected receipt emails and supplied files, then submit its canonical artifact without guessing final accounts. Accounting owns exact amount checks, tax and adjustment allocation, preview, and commit. Apply only the exact approved job and preview revision. For two identified open questions with exact opposite amounts in the same suspense account no more than three calendar days apart, merge them after the user chooses which transaction supplies the surviving date and header. Accounting checks that any multi-currency postings balance exactly. Use import_transactions for complete balanced transactions and for an explicitly configured related-accounts import. In a related-accounts import, apply the job rules and preserve protected postings. Route every file listing movements for one named account through accounting.reconciliation and start_single_account_statement_import, including CSV files and requests to reach a known balance. Permanent deletion requires an MCP preview, one explicit confirmation, and the exact matching commit operation.",
      tools: ["search_transactions", "list_transaction_objects", "list_transactions", "get_transaction", "create_transaction", "get_transaction_import_schema",
        "create_transaction_import_job", "stage_transaction_import_artifact", "stage_transaction_import_chunk", "retry_transaction_import_exception",
        "exclude_transaction_import_exception", "list_transaction_import_jobs", "list_transaction_import_job_objects", "get_transaction_import_job",
        "list_transaction_import_exceptions", "preview_transaction_import_job",
        "commit_transaction_import_job", "import_transactions", "get_transaction_import_plan",
        "commit_transaction_import", "list_accounting_questions", "list_accounting_question_objects", "open_accounting_question", "resolve_accounting_question",
        "merge_suspense_transfer_pair",
        "list_purchase_evidence_job_objects", "start_purchase_evidence_job",
        "submit_purchase_evidence_job_artifact", "commit_purchase_evidence_job",
        "restart_purchase_evidence_job",
        "preview_delete_transactions", "refresh_transaction_delete_plan", "get_transaction_delete_plan",
        "commit_delete_transactions", "verify_ledger"],
      dependencies: ["accounting.accounts", "accounting.currencies"],
      attachmentHints: [
        "For a copied purchase-evidence job, use connected receipt emails and any supplied Amazon export, saved order-history page, receipt archive, or receipt file as source evidence. Return provider-owned source references with each supported match.",
        "Purchase evidence never chooses final expense accounts. Preserve source item amounts, receipt-level tax, and every signed order-level discount, shipping charge, handling charge, fee, tip, or other adjustment separately; Accounting allocates them and creates the pending final-cost item split.",
        "A file listing movements into and out of one named account is a statement, even when it is called a transaction CSV or is expected to reach a known balance. Select accounting.reconciliation and call start_single_account_statement_import; do not create a generic transaction import job for those one-sided rows.",
        "For a generic complete-transaction file tied to a named account, select the accounting.accounts.active_paths context view to resolve its full path and currency once; use list_accounts only when current posted balances are needed.",
        "Fetch the authoritative canonical line-record JSON Schema only when the source already contains enough account sides to assemble complete balanced transactions.",
        "For a file-originated import, persist canonical application/x-ndjson and use the advertised resumable artifact upload; byte chunks are host-managed transport and must not enter model context.",
        "Group all lines of each generic transaction under one stable transaction_external_id before staging. Every generic transaction must already have its account sides. When the source provides only movements in one account, leave this workflow and use start_single_account_statement_import, which adds the designated suspense side. Preserve source account quantities exactly; valuation values are rounded to the valuation currency scale.",
        "For multi-account transaction assembly, when opening and closing known balances are available, use get_statement_reconciliation_context and analyze_statement_observations before staging, then prove that exact source quantities cover the required remaining account movement. The single-account statement workflow performs its own balance and duplicate analysis. Map exact source UTC times to source_at on the corresponding postings. Accounting automatically chooses the nearest owner-scoped reference rate in either currency direction and values each foreign line from its exact amount; a supplied source value is only a fallback when no rate exists. Keep exact cash proceeds as their own line and supply an existing expense fee_account_full_name for a cash-conversion residual; Accounting computes that fee. A missing counterpart is not a fee.",
        `Inline JSON is reserved for direct agent-created transactions and bounded calls of at most ${TRANSACTION_IMPORT_MAX_LINE_ITEMS} line items.`,
        "Retry only structured exceptions; successful transaction groups remain staged or committed and must not be resubmitted.",
        "Corrected exceptions may add accounting lines without changing the immutable count of original source records represented by the job.",
        "A user may explicitly exclude an exception with a durable reason while preserving its source identity and canonical context.",
      ],
      contextViews: ["accounting.accounts.active_paths", "accounting.currencies.active"],
    },
    {
      id: "accounting.reconciliation",
      title: "Balance assertions and reconciliation",
      summary: "Import one-account transaction statements, check known balances, reconcile accounts, and import timestamped exchange-rate or market-price series.",
      aliases: ["reconciliation", "balance checks", "statement import", "account statement", "bank transaction CSV",
        "card statement", "exchange statement", "wallet statement", "brokerage statement",
        "exchange rates", "reference prices", "bitcoin prices", "BTC/USD"],
      guidance: "For a saved related-accounts handoff, start_anchored_import_job returns the anchor, authorized accounts, instructions, and source access. Use import_transactions with the exact anchored_job_id, then present its provider confirmation. For Accounting-owned one-account evidence, resolve its accounting.statement_import_job and use the start tool named by the copied handoff; do not insert get_statement_import_job into the normal initial processing path. File format does not choose the workflow. start_statement_import_job interprets PDF, image, TXT, or CSV evidence as a statement with optional period and balance facts. start_transaction_list_import_job interprets the same formats only as dated movements and deliberately has no statement-period or balance determinations. Every start result supplies the authenticated complete-original download descriptor. Deliver PDF/images as high-detail model input; bridge TXT/CSV into one source-qualified native file and use deterministic inspection/transformation for large tables. Preserve accounting.evidence_file identity separately from the new files.file identity. textAccess remains only a bounded compatibility fallback. Process the complete evidence, produce structured movement objects matching Accounting's returned canonical schema, and submit through that workflow's artifact tool. For transaction-list intake, discard irrelevant copied headings, categories, formatting, navigation, summaries, and other noise while retaining useful identifying transaction text when available. For an attachment supplied directly to the agent, retain the legacy start_single_account_statement_import flow with its distinct artifact transport. In statement mode determine start date, opening balance, end date, and closing balance separately, each with its own found flag. Accounting stores independently found statement facts and may use the opening pair for arithmetic and duplicate analysis, but never creates a ledger known-balance assertion from an opening balance. Only a found closing date and closing balance can create one. Do not classify unknown sides during intake. At commit, Accounting screens duplicates, builds designated-suspense counterlines, and links the original evidence only to authoritative account line items and any closing balance assertion. Present the provider-written nextAction.instruction literally. After commit, present completionNote instead of internal counters. For a market-price file, use the reference-rate workflow.",
      tools: ["list_balance_assertions", "list_balance_assertion_objects", "save_balance_assertion", "get_statement_reconciliation_context",
        "analyze_statement_observations",
        "list_reference_rates", "get_reference_rate_import_schema", "create_reference_rates",
        "import_reference_rates_artifact", "list_accounting_questions", "list_accounting_question_objects",
        "open_accounting_question", "resolve_accounting_question",
        "list_statement_import_job_objects", "list_evidence_file_objects", "get_statement_import_job",
        "start_statement_import_job", "read_one_account_import_evidence_text", "submit_statement_import_job_artifact",
        "start_transaction_list_import_job", "submit_transaction_list_import_job_artifact", "start_anchored_import_job",
        "start_single_account_statement_import", "import_single_account_statement_artifact",
        "import_single_account_statement", "reconcile_account_through_date"],
      dependencies: ["accounting.accounts", "accounting.currencies", "accounting.transactions"],
      attachmentHints: [
        "For an uploaded price file, get the reference-rate import schema and transform the full file to canonical JSON Lines with file_table_transform; for OHLC historical bars, use close as the price unless the user or source specifies another measure. Report transform exceptions. Compare transformedRecordCount with maximum_records; if larger, use file_jsonl_partition with records_per_file no greater than maximum_records. Upload and import each part, or the whole artifact when it fits. On resumption, recover successful per-part import receipts and continue with parts lacking a successful receipt. Verify aggregate submittedCount equals transformedRecordCount and aggregate createdCount plus reusedCount equals aggregate submittedCount.",
        "When Accounting supplied a stable accounting://statement-import-jobs/<uuid> reference, use that job. Start it, retrieve the exact complete PDF through its authenticated download descriptor, process every page directly, and submit the derived canonical artifact against the same job. The prompt never needs to carry or re-upload the PDF.",
        "The statement-job download descriptor is owner-scoped and integrity-verifiable. PDF bytes travel through the data plane, never ordinary MCP tool JSON, and must not be replaced by server-side extracted text or selected pages.",
        "For a copied transaction-list job, use start_transaction_list_import_job. Follow download for the complete original evidence. For TXT/CSV, materialize one source-qualified native file and use deterministic file tools; use read_one_account_import_evidence_text only as a bounded fallback. Discard irrelevant copied material, preserve useful transaction-identifying text when available, and do not infer statement balances or categories.",
        "For a statement, bind one CSV, PDF, image, OCR result, or screenshot to one confirmed accounting.account object.",
        "For a statement, call start_single_account_statement_import before extracting or importing the attachment.",
        "Calling start_single_account_statement_import only reads requirements. It does not persist a workflow or create a preview; continue through the artifact preview in the same request.",
        "Transform every source row to the returned single-account schema and upload the complete JSON Lines artifact. Complete ingestion does not mean displaying every row to the user; summarize the preview and keep row details in the account register unless the user asks for them.",
        "Treat a CSV of dated amounts for one account as a statement. Do not use the generic transaction artifact job, which expects complete balanced transactions rather than one-sided statement movements.",
        "Answer its four questions in order; mark missing balances absent and preserve printed balances, dates, signed amounts, and text exactly.",
        "Do not infer transfers, prices, fees, final categories, or a suspense-account input during initial statement intake. Accounting resolves the designated same-currency suspense account internally.",
        "Use statement balances as native-unit anchors; never alter a source quantity to manufacture a match.",
        "The owner marks one existing postable account per currency as the suspense account; Ask Accountant is a possible name, never an automatic choice. Import uses that designation and retains open accounting questions for later matching or classification.",
        "When later evidence is uploaded, list open accounting questions before creating another transaction. Compare currency, quantity, date, merchant text, and source identity. Near matches and fees need a separate matching and consolidation workflow; keep the question open until that work is supported. Use resolve_accounting_question only for a supported same-currency reclassification.",
        "import_single_account_statement preserves each statement line, marks that side cleared, and creates the opposite posting in the user-designated suspense account for the native currency.",
        "If a prior generic job turned every one-account statement row into TOO_FEW_LINE_ITEMS and UNBALANCED_TRANSACTION exceptions, stop repairing that job row by row and rerun the original attachment through start_single_account_statement_import and import_single_account_statement.",
        "Mark an account reconciled through a closing date only with reconcile_account_through_date; it requires the exact known balance to match first and never marks the suspense counterlines reconciled.",
      ],
      contextViews: [],
    },
  ],
  contextViews: [
    {
      id: "accounting.currencies.active",
      title: "Accessible accounting units",
      uri: "accounting://context/currencies/active",
      readOnly: true,
      maximumRecords: 500,
      source: "currencies domain service",
    },
    {
      id: "accounting.accounts.active_paths",
      title: "Active account path index",
      uri: "accounting://context/accounts/active-paths",
      readOnly: true,
      maximumRecords: 500,
      source: "accounts domain service",
    },
    {
      id: "accounting.objects.accounts",
      title: "Accounting account objects",
      uri: "accounting://context/objects/accounts",
      readOnly: true,
      maximumRecords: 500,
      source: "accounts domain service",
    },
  ],
});

export function toolMetadata(capabilityId, {
  dependencies = [], attachmentHints = [], artifactUpload = null, objectInputs = [],
} = {}) {
  return {
    "agent-slayer/capabilityId": capabilityId,
    "agent-slayer/dependencies": dependencies,
    "agent-slayer/attachmentHints": attachmentHints,
    "agent-slayer/contractVersion": MCP_CONTRACT_VERSION,
    ...(artifactUpload == null ? {} : { "agent-slayer/artifactUpload": artifactUpload }),
    ...(objectInputs.length ? {
      "agent-slayer/object-input-bindings": {
        protocol: "agent-slayer.object-input-bindings",
        version: 1,
        bindings: objectInputs,
      },
    } : {}),
  };
}
