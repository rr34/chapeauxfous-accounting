export type CurrencyType = "iso_4217" | "crypto" | "security" | "commodity" | "custom";

export type Currency = {
  id: number;
  code: string;
  displayName: string;
  type: CurrencyType;
  scale: number;
  ownerPersonId: number | null;
  userDefined: boolean;
};

export type User = {
  personId: number;
  name: string;
  email: string;
};

export type ApiTokenCredential = {
  id: number;
  name: string;
  prefix: string;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

export type CreatedApiToken = {
  token: string;
  credential: ApiTokenCredential;
};

export type Account = {
  id: number;
  name: string;
  description: string | null;
  placeholder: boolean;
  suspense: boolean;
  parentAccountId: number | null;
  type: "asset" | "liability" | "equity" | "income" | "expense";
  currencyId: number;
  currencyCode: string;
  scale: number;
  balanceUnits: string;
  tags?: LedgerTag[];
  latestReconciledDate: string | null;
  archivedAt: string | null;
  lastViewedAt: string | null;
};

export type EvidenceFile = {
  id: number;
  fileName: string;
  mediaType: string;
  byteSize: number;
  sha256: string;
  startDate: string | null;
  startAmountUnits: string | null;
  endDate: string | null;
  endAmountUnits: string | null;
  currencyId: number | null;
  currencyCode: string | null;
  scale: number | null;
  role?: string;
  sourceRecordId?: string | null;
  downloadPath?: string;
};

export type ExchangeImportSettings = {
  referenceRateSourceId: number | null;
  feeAccountId: number;
  settlementCurrencyId: number;
  maximumQuoteAgeMinutes: number;
};

export type StatementImportJob = {
  objectType: "accounting.statement_import_job";
  id: string;
  sourceRef: string;
  displayName: string;
  status: "ready" | "processing" | "preview_ready" | "committed";
  account: {
    objectType: "accounting.account";
    id: number;
    sourceRef: string;
    displayName: string;
    currencyId: number;
    currencyCode: string;
    scale: number;
  };
  evidenceFile: EvidenceFile & { sourceRef: string; displayName: string; createdAt: string };
  sourceDocumentId: string;
  importPlanId: string | null;
  canonicalArtifactId: string | null;
  createdAt: string;
  updatedAt: string;
  committedAt: string | null;
  copiedPrompt: string;
  transactionListCopiedPrompt: string;
  exchangeImport?: ExchangeImportSettings;
  restartRequired?: boolean;
};

export type AccountLedgerEntry = {
  lineItemId: number;
  transactionId: number;
  date: string;
  description: string | null;
  memo: string | null;
  reconciliationState: "unreconciled" | "cleared" | "reconciled";
  reconciledAt: string | null;
  splitAccountNames: string[];
  splits: Array<{
    lineItemId: number;
    accountId: number;
    accountName: string;
    memo: string | null;
    amountUnits: string;
    currencyId: number;
    currencyCode: string;
    scale: number;
  }>;
  debitUnits: string | null;
  creditUnits: string | null;
  runningBalanceUnits: string;
  evidenceFiles: EvidenceFile[];
};

export type TransactionImportReview = {
  importPlanId: string;
  previewDigest: string;
  expiresAt: string;
  accountId: number;
  statementId: string;
  sourceSystem: string;
  signInterpretation: {
    sourceConvention: string;
    summary: string;
    confidence: "explicit" | "strong_inference" | "ambiguous";
  } | null;
  signsReversed: boolean;
  containsExchanges?: boolean;
  exchangeDetailsStale?: boolean;
  statementSummary: {
    beginningDate: string | null;
    beginningAmountUnits: string | null;
    endingDate: string | null;
    endingAmountUnits: string | null;
    currencyCode: string;
    scale: number;
    transactionsFound: number;
    newTransactionCount: number;
    existingTransactionCount: number;
    excludedTransactionCount: number;
    closingBalanceStatus: "planned" | "preserved_matching" | "preserved_conflicting" | "none";
    balanceCheck: {
      status: "matches" | "mismatch" | "unverified";
      resultingEndingUnits: string | null;
      statementEndingUnits: string | null;
    };
  } | null;
  includedCount: number;
  excludedCount: number;
  rows: Array<{
    externalId: string;
    sourceRecordId: string | null;
    transactionDate: string;
    transactionAt: string | null;
    description: string | null;
    amountDecimal: string;
    memo: string | null;
    decision: "include" | "exclude";
    confidence: string | null;
    reason: string | null;
    matchedTransactionIds: number[];
    otherLines: Array<{ accountFullName: string; amountDecimal: string; memo: string | null; currencyCode?: string }>;
  }>;
};

export type BalanceAssertion = {
  id: number;
  accountId: number;
  accountName: string;
  date: string;
  knownBalanceUnits: string;
  calculatedBalanceUnits: string;
  differenceUnits: string;
  matches: boolean;
  currencyId: number;
  currencyCode: string;
  scale: number;
  evidenceFiles?: EvidenceFile[];
};

export type TransactionSummary = {
  id: number;
  date: string;
  transactionAt: string | null;
  description: string | null;
  state: "draft" | "posted" | "voided";
  valuationCurrencyId: number;
  valuationCurrencyCode: string;
  scale: number;
  lineItemCount: number;
};

export type LedgerInvoiceLink = { invoiceId: string; invoiceNumber: number; lineItemId: number } & (
  { kind: "posting"; invoiceLineId: string | null } |
  { kind: "payment"; paymentId: string; amountMinor: number; currency: string }
);

export type LedgerTag = { id: number; key: string; value: string };
export type TransactionTagAssignment = LedgerTag & { lineItemId: number | null };

export type TransactionDetail = {
  id: number;
  date: string;
  transactionAt: string | null;
  description: string | null;
  state: string;
  valuationCurrencyId: number;
  invoiceLinks?: LedgerInvoiceLink[];
  tagAssignments?: TransactionTagAssignment[];
  lineItems: Array<{
    id: number;
    amountUnits: string;
    valueUnits: string | null;
    sourceAt?: string | null;
    reconciliationState?: "unreconciled" | "cleared" | "reconciled";
    memo: string | null;
    accountId: number;
    accountName: string;
    currencyId: number;
    currencyCode: string;
    scale: number;
    tags: Array<{ key: string; value: string }>;
  }>;
  rates: Array<{ id: number; fromUnits: string; fromCurrencyId: number; toUnits: string; toCurrencyId: number }>;
  mergedTransactions?: Array<{
    absorbedTransactionId: number;
    originalDate: string;
    originalDescription: string | null;
    sourceSystem: string | null;
    sourceId: string | null;
    sourceFingerprint: string | null;
    mergedAt: string;
  }>;
};

export type CanonicalImportRecord = {
  transaction_external_id: string;
  line_external_id?: string | null;
  source_at?: string | null;
  transaction_date: string;
  transaction_at?: string | null;
  description?: string | null;
  valuation_currency_code: string;
  fee_account_full_name?: string | null;
  account_full_name: string;
  amount_decimal: string;
  value_decimal?: string | null;
  memo?: string | null;
};

export type TransactionImportProgress = {
  expected_source_records: number;
  newly_staged_records: number;
  previously_staged_or_reused_records: number;
  exception_records: number;
  remaining_records: number;
  equation: string;
  pending_commit_records: number;
  previously_committed_records: number;
  exception_record_totals: { unresolved: number; excluded: number };
  transaction_totals: {
    staged: number;
    pending_commit: number;
    previously_committed: number;
    reused: number;
    exceptions: number;
    unresolved_exceptions: number;
    excluded: number;
  };
};

export type TransactionImportJob = {
  import_job_id: string;
  source_system: string;
  source_file: { sha256: string; name: string | null };
  expected_record_count: number;
  job_status: "receiving" | "review_ready" | "committed";
  progress: TransactionImportProgress;
  preview_digest?: string | null;
  ready_to_commit?: boolean;
  created_at?: string | null;
  updated_at?: string | null;
  unresolved_exceptions?: number;
  excluded_exceptions?: number;
  commit_scope?: string;
};

export type TransactionImportException = {
  error_codes: string[];
  errors: Array<{ code: string; message: string; details?: unknown }>;
  resolution: { status: "unresolved" | "excluded"; reason: string | null; resolved_at: string | null };
  source_identity: {
    source_system: string;
    source_file: { sha256: string; name: string | null };
    transaction_external_id: string;
    line_external_ids: Array<string | null>;
  };
  canonical_records: CanonicalImportRecord[];
  transaction_context: {
    externalId: string;
    transactionDate: string;
    transactionAt: string | null;
    description: string | null;
    valuationCurrencyCode: string;
    lineItems: Array<{
      externalId: string | null;
      accountFullName: string;
      amountDecimal: string;
      valueDecimal: string | null;
      memo: string | null;
    }>;
  };
};
