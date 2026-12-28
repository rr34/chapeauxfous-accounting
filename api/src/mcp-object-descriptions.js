// Each type is published on exactly one access-scoped, read-only object tool.
export const currencyObjectDescription = Object.freeze({
  protocol: "agent-slayer.object-description",
  version: 1,
  types: [{
    id: "accounting.currency",
    title: "Accounting currency or unit",
    summary: "One accessible currency, crypto asset, security, commodity, or custom accounting unit.",
    aliases: ["currency", "accounting unit", "crypto asset", "security", "commodity"],
    identity: { field: "id", summary: "Stable accessible accounting-unit ID." },
    reference: { field: "sourceRef", summary: "Stable accounting://currencies/{id} reference." },
    display: { field: "displayName", summary: "Unit code and human-facing name." },
    qualifiers: [
      { field: "code", summary: "Short code or ticker used in accounting records." },
      { field: "currencyType", summary: "ISO currency, crypto, security, commodity, or custom unit classification." },
      { field: "scale", summary: "Decimal places retained for native-unit amounts." },
      { field: "userDefined", summary: "Whether the unit belongs to the authenticated user's private catalog." },
    ],
  }],
});

export const accountObjectDescription = Object.freeze({
  protocol: "agent-slayer.object-description",
  version: 1,
  types: [{
    id: "accounting.account",
    title: "Accounting account",
    summary: "One owner-scoped ledger account that the user can name, inspect, or select for a statement.",
    aliases: ["ledger account", "bank account", "exchange account", "crypto account"],
    identity: { field: "id", summary: "Stable owner-scoped ledger account ID." },
    reference: { field: "sourceRef", summary: "Stable owner-scoped accounting://accounts/{id} reference." },
    display: { field: "displayName", summary: "Full account path in the user's chart of accounts." },
    qualifiers: [
      { field: "accountType", summary: "Asset, liability, equity, income, or expense classification." },
      { field: "currencyCode", summary: "Native currency or accounting unit code." },
      { field: "postable", summary: "Whether the account currently accepts postings." },
      { field: "suspense", summary: "Whether the owner designated this account for unresolved imported counterlines." },
      { field: "archived", summary: "Whether the account is archived." },
    ],
    relationships: [
      {
        name: "parent",
        targetType: "accounting.account",
        summary: "parentAccountId identifies this account's parent in the same owner-scoped chart.",
      },
      {
        name: "currency",
        targetType: "accounting.currency",
        summary: "currencyId identifies this account's native accounting unit.",
      },
    ],
  }],
});

export const lineItemObjectDescription = Object.freeze({
  protocol: "agent-slayer.object-description",
  version: 1,
  types: [{
    id: "accounting.line_item",
    title: "Accounting line item",
    summary: "One owner-scoped posting within a ledger transaction.",
    aliases: ["posting", "split", "transaction line", "ledger line"],
    identity: { field: "id", summary: "Stable owner-scoped line-item ID." },
    reference: { field: "sourceRef", summary: "Stable accounting://line-items/{id} reference." },
    display: { field: "displayName", summary: "Transaction date, account path, and compact line description." },
    qualifiers: [
      { field: "transactionDate", summary: "Accounting calendar date of the containing transaction." },
      { field: "accountFullName", summary: "Full current path of the posting account." },
      { field: "amountUnits", summary: "Signed amount in the account's native integer units." },
      { field: "currencyCode", summary: "Native accounting-unit code of the posting account." },
      { field: "reconciliationState", summary: "Unreconciled, cleared, or reconciled state." },
    ],
    relationships: [
      { name: "transaction", targetType: "accounting.transaction",
        summary: "transactionId identifies the transaction containing this line item." },
      { name: "account", targetType: "accounting.account",
        summary: "accountId identifies the account receiving this posting." },
    ],
  }],
});

export const transactionObjectDescription = Object.freeze({
  protocol: "agent-slayer.object-description",
  version: 1,
  types: [{
    id: "accounting.transaction",
    title: "Accounting transaction",
    summary: "One dated owner-scoped ledger event whose postings can be inspected as a unit.",
    aliases: ["ledger transaction", "journal entry", "payment", "transfer"],
    identity: { field: "id", summary: "Stable owner-scoped transaction ID." },
    reference: { field: "sourceRef", summary: "Stable accounting://transactions/{id} reference." },
    display: { field: "displayName", summary: "Accounting date and a compact transaction description." },
    qualifiers: [
      { field: "date", summary: "Accounting calendar date of this transaction." },
      { field: "state", summary: "Draft, posted, or voided lifecycle state." },
      { field: "valuationCurrencyCode", summary: "Currency in which transaction values balance." },
      { field: "accountIds", summary: "Owner-scoped account IDs receiving the transaction's postings." },
    ],
    relationships: [{
      name: "accounts",
      targetType: "accounting.account",
      summary: "accountIds identify the accounts with postings in this transaction.",
    }],
  }],
});

export const accountingQuestionObjectDescription = Object.freeze({
  protocol: "agent-slayer.object-description",
  version: 1,
  types: [{
    id: "accounting.question",
    title: "Accounting question",
    summary: "One owner-scoped suspense posting awaiting or recording a classification decision.",
    aliases: ["unresolved charge", "suspense question", "classification question"],
    identity: { field: "id", summary: "Stable suspense-posting line ID for this question." },
    reference: { field: "sourceRef", summary: "Stable accounting://questions/{lineItemId} reference." },
    display: { field: "displayName", summary: "Transaction date and a compact question prompt." },
    qualifiers: [
      { field: "status", summary: "Open or resolved question state." },
      { field: "audience", summary: "Person or role expected to answer the question." },
      { field: "transactionDate", summary: "Accounting date of the linked transaction." },
      { field: "accountFullName", summary: "Full current path of the posting account." },
      { field: "currencyCode", summary: "Native currency of the suspense posting." },
    ],
    relationships: [
      { name: "transaction", targetType: "accounting.transaction",
        summary: "transactionId identifies the transaction containing this question's posting." },
      { name: "account", targetType: "accounting.account",
        summary: "accountId identifies the account receiving this question's posting." },
    ],
  }],
});

export const transactionImportJobObjectDescription = Object.freeze({
  protocol: "agent-slayer.object-description",
  version: 1,
  types: [{
    id: "accounting.transaction_import_job",
    title: "Transaction import job",
    summary: "One durable owner-scoped source-file transaction import that can be resumed or inspected.",
    aliases: ["import job", "file import", "transaction import"],
    identity: { field: "id", summary: "Stable provider-owned import-job UUID." },
    reference: { field: "sourceRef", summary: "Stable accounting://transaction-import-jobs/{id} reference." },
    display: { field: "displayName", summary: "Source filename or system, creation date, and current job state." },
    qualifiers: [
      { field: "sourceSystem", summary: "External-system namespace of the source records." },
      { field: "fileName", summary: "Optional informational source filename." },
      { field: "jobStatus", summary: "Receiving, review-ready, or committed state." },
      { field: "createdAt", summary: "Creation time of this durable import job." },
      { field: "expectedRecordCount", summary: "Expected complete source-record count." },
    ],
  }],
});

export const statementImportJobObjectDescription = Object.freeze({
  protocol: "agent-slayer.object-description",
  version: 1,
  types: [{
    id: "accounting.statement_import_job",
    title: "Account evidence import job",
    summary: "One disposable owner-scoped processing run for immutable statement or transaction-list evidence bound to one anchor account and optional user-selected related accounts.",
    aliases: ["statement job", "pending statement", "statement import", "transaction list import", "related-accounts import"],
    identity: { field: "id", summary: "Disposable provider-owned statement-job UUID." },
    reference: { field: "sourceRef", summary: "Stable accounting://statement-import-jobs/{id} reference for this run." },
    display: { field: "displayName", summary: "Source filename, statement account, and current job state." },
    qualifiers: [
      { field: "status", summary: "Ready, processing, preview-ready, or committed state." },
      { field: "sourceDocumentId", summary: "SHA-256 identity of the immutable original evidence." },
      { field: "createdAt", summary: "Creation time of this disposable processing job." },
    ],
    relationships: [
      { name: "account", targetType: "accounting.account",
        summary: "account.id identifies the anchor account selected before upload." },
      { name: "evidence_file", targetType: "accounting.evidence_file",
        summary: "evidenceFile.id identifies the immutable original source evidence." },
    ],
  }],
});

export const purchaseEvidenceJobObjectDescription = Object.freeze({
  protocol: "agent-slayer.object-description",
  version: 1,
  types: [{
    id: "accounting.purchase_evidence_job",
    title: "Purchase evidence job",
    summary: "An owner-scoped temporary plan binding selected suspense postings to receipt evidence and one reviewable item split. Pending jobs expire 30 days after creation. Committed item breakdowns are available as ledger evidence after plan cleanup.",
    aliases: ["receipt job", "purchase evidence", "Amazon receipt batch", "item split job"],
    identity: { field: "id", summary: "Provider-owned purchase-evidence job UUID." },
    reference: { field: "sourceRef", summary: "Stable accounting://purchase-evidence-jobs/{id} reference." },
    display: { field: "displayName", summary: "Suspense account, selected target count, and current job state." },
    qualifiers: [
      { field: "status", summary: "Ready, processing, preview-ready, or committed workflow state." },
      { field: "targetCount", summary: "Exact number of selected suspense postings bound to the job." },
      { field: "matchedCount", summary: "Number of selected charges with reconciled canonical purchase evidence." },
      { field: "previewRevision", summary: "Exact revision of a prepared preview. A fresh submission after restart receives a new revision." },
      { field: "itemCount", summary: "Number of final-cost item lines prepared from matched receipts." },
      { field: "updatedAt", summary: "Time the workflow state last changed." },
    ],
    relationships: [{
      name: "suspense_account", targetType: "accounting.account",
      summary: "suspenseAccount.id identifies the exact account containing every selected posting.",
    }],
  }],
});

export const evidenceFileObjectDescription = Object.freeze({
  protocol: "agent-slayer.object-description",
  version: 1,
  types: [{
    id: "accounting.evidence_file",
    title: "Accounting evidence file",
    summary: "One immutable owner-scoped file retained as evidence for accounting records.",
    aliases: ["evidence", "statement PDF", "receipt image", "transaction list", "source document"],
    identity: { field: "id", summary: "Stable owner-scoped evidence-file ID." },
    reference: { field: "sourceRef", summary: "Stable accounting://evidence-files/{id} reference." },
    display: { field: "displayName", summary: "Safe original filename." },
    qualifiers: [
      { field: "mediaType", summary: "Verified PDF, UTF-8 plain text, CSV, PNG, JPEG, or WebP format; interpretation as a statement or transaction list is selected separately." },
      { field: "byteSize", summary: "Exact immutable byte count." },
      { field: "sha256", summary: "SHA-256 integrity identity of the complete bytes." },
      { field: "startDate", summary: "Optional first accounting-significant date, such as a receipt date or statement period start." },
      { field: "startAmountUnits", summary: "Optional first signed amount in native integer units, such as a receipt amount or statement opening balance." },
      { field: "endDate", summary: "Optional second accounting-significant date for evidence covering a period." },
      { field: "endAmountUnits", summary: "Optional second signed amount in native integer units, such as a statement closing balance." },
      { field: "currencyId", summary: "Optional applicable accounting currency or unit ID for both evidence amounts." },
      { field: "currencyCode", summary: "Optional applicable accounting currency or unit code." },
      { field: "scale", summary: "Decimal places used to interpret both evidence amounts." },
      { field: "createdAt", summary: "Time Accounting first accepted the immutable bytes." },
    ],
    relationships: [{
      name: "currency",
      targetType: "accounting.currency",
      summary: "currencyId identifies the optional accounting unit for startAmountUnits and endAmountUnits.",
    }],
  }],
});

export const balanceAssertionObjectDescription = Object.freeze({
  protocol: "agent-slayer.object-description",
  version: 1,
  types: [{
    id: "accounting.balance_assertion",
    title: "Balance assertion",
    summary: "One owner-entered end-of-day account balance used for reconciliation.",
    aliases: ["closing balance", "statement balance", "known balance"],
    identity: { field: "id", summary: "Stable owner-scoped balance-assertion ID." },
    reference: { field: "sourceRef", summary: "Stable accounting://balance-assertions/{id} reference." },
    display: { field: "displayName", summary: "Balance date, account name, and known native-currency amount." },
    qualifiers: [
      { field: "date", summary: "End-of-day accounting calendar date." },
      { field: "accountName", summary: "Current local name of the related ledger account." },
      { field: "knownBalanceUnits", summary: "Signed known balance in native units." },
      { field: "currencyCode", summary: "Native accounting-unit code of the balance." },
      { field: "matches", summary: "Whether the known balance matches the currently calculated ledger balance." },
    ],
    relationships: [{
      name: "account",
      targetType: "accounting.account",
      summary: "accountId identifies the account whose end-of-day balance was asserted.",
    }],
  }],
});
