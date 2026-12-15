import { addFractions, fraction } from "./money.js";
import { withTransaction } from "./db.js";
import { requireAccessibleCurrency } from "./currencies.js";
import { normalBalanceSign, normalBalanceUnits } from "./account-balances.js";
import { normalizeTransactionAt, transactionAtForDatabase, transactionAtFromDatabase } from "./transaction-time.js";

export const invoicePostingSource = "accounting_invoice";

function applicationError(message, status = 400, code = "INVALID_ACCOUNTING_OPERATION", details = undefined) {
  return Object.assign(new Error(message), { status, code, details });
}

function integerString(value, field) {
  const normalized = String(value ?? "").trim();
  if (!/^-?\d+$/.test(normalized)) throw applicationError(`${field} must be an integer string.`);
  return normalized;
}

function calendarDate(value, field = "Transaction date") {
  const normalized = String(value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
    throw applicationError(`${field} must be YYYY-MM-DD.`, 400, "INVALID_TRANSACTION_DATE");
  }
  const parsed = new Date(`${normalized}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== normalized) {
    throw applicationError(`${field} is not a valid calendar date.`, 400, "INVALID_TRANSACTION_DATE");
  }
  return normalized;
}

function timestampFromDatabase(value) {
  if (value instanceof Date) return value.toISOString();
  const normalized = String(value).trim().replace(" ", "T")
    .replace(/(\.\d{3})\d+/u, "$1");
  return new Date(normalized.endsWith("Z") ? normalized : `${normalized}Z`).toISOString();
}

function optionalBoundedText(value, field, maximum) {
  if (value == null) return null;
  const normalized = String(value).trim();
  if (!normalized) return null;
  if ([...normalized].length > maximum) {
    throw applicationError(`${field} cannot exceed ${maximum} characters.`, 400, `INVALID_${field.toUpperCase().replaceAll(" ", "_")}`);
  }
  return normalized;
}

function mapAccount(row) {
  return {
    id: Number(row.account_id), name: row.AccountName, description: row.description,
    placeholder: Boolean(row.is_placeholder), suspense: Boolean(row.is_suspense),
    ...(row.is_receivable != null ? { receivable: Boolean(row.is_receivable) } : {}),
    parentAccountId: row.parent_account_id == null ? null : Number(row.parent_account_id),
    type: row.AccountType, currencyId: Number(row.account_currency_id), currencyCode: row.CurrencyAbbreviation.trim(),
    scale: Number(row.scale), balanceUnits: normalBalanceUnits(row.AccountType, row.balance_units),
    latestReconciledDate: row.latest_reconciled_date == null ? null : String(row.latest_reconciled_date),
    archivedAt: row.archived_at,
    lastViewedAt: row.last_viewed_at == null ? null : timestampFromDatabase(row.last_viewed_at),
  };
}

export async function listAccounts(pool, personId) {
  const [rows] = await pool.query(
    `SELECT a.account_id, a.AccountName, a.description, a.is_placeholder, a.is_suspense, a.is_receivable,
            a.parent_account_id, a.AccountType,
            a.account_currency_id, c.CurrencyAbbreviation, c.scale,
            COALESCE(SUM(CASE WHEN t.TransactionState = 'posted' THEN li.amount_units ELSE 0 END), 0) AS balance_units,
            MAX(CASE WHEN t.TransactionState = 'posted' AND li.reconciliation_state = 'reconciled'
                     THEN li.reconciled_at END) AS latest_reconciled_date,
            a.archived_at, a.last_viewed_at
       FROM accounts a
       JOIN currencies c ON c.currency_id = a.account_currency_id
       LEFT JOIN line_items li ON li.account_id = a.account_id
       LEFT JOIN transactions t ON t.transaction_id = li.transaction_id AND t.owner_person_id = a.owner_person_id
      WHERE a.owner_person_id = ?
      GROUP BY a.account_id, a.AccountName, a.description, a.is_placeholder, a.is_suspense, a.is_receivable,
               a.parent_account_id, a.AccountType,
               a.account_currency_id, c.CurrencyAbbreviation, c.scale, a.archived_at, a.last_viewed_at
      ORDER BY a.account_id`,
    [personId],
  );
  return rows.map(mapAccount);
}

export async function listAccountsPage(pool, personId, { limit = 100, afterAccountId = null } = {}) {
  const resolvedLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const cursor = afterAccountId == null ? 0 : Number(afterAccountId);
  if (!Number.isInteger(cursor) || cursor < 0) throw applicationError("Account cursor is invalid.", 400, "INVALID_CURSOR");
  const [rows] = await pool.query(
    `SELECT a.account_id, a.AccountName, a.description, a.is_placeholder, a.is_suspense, a.is_receivable,
            a.parent_account_id, a.AccountType,
            a.account_currency_id, c.CurrencyAbbreviation, c.scale,
            COALESCE(SUM(CASE WHEN t.TransactionState = 'posted' THEN li.amount_units ELSE 0 END), 0) AS balance_units,
            MAX(CASE WHEN t.TransactionState = 'posted' AND li.reconciliation_state = 'reconciled'
                     THEN li.reconciled_at END) AS latest_reconciled_date,
            a.archived_at, a.last_viewed_at
       FROM accounts a
       JOIN currencies c ON c.currency_id = a.account_currency_id
       LEFT JOIN line_items li ON li.account_id = a.account_id
       LEFT JOIN transactions t ON t.transaction_id = li.transaction_id AND t.owner_person_id = a.owner_person_id
      WHERE a.owner_person_id = ? AND a.account_id > ?
      GROUP BY a.account_id, a.AccountName, a.description, a.is_placeholder, a.is_suspense, a.is_receivable,
               a.parent_account_id, a.AccountType,
               a.account_currency_id, c.CurrencyAbbreviation, c.scale, a.archived_at, a.last_viewed_at
      ORDER BY a.account_id
      LIMIT ?`,
    [personId, cursor, resolvedLimit + 1],
  );
  const hasMore = rows.length > resolvedLimit;
  const pageRows = rows.slice(0, resolvedLimit);
  const accounts = pageRows.map(mapAccount);
  return { accounts, nextCursor: hasMore ? String(accounts.at(-1).id) : null };
}

export async function getAccount(pool, personId, accountId) {
  const resolvedAccountId = Number(accountId);
  if (!Number.isInteger(resolvedAccountId) || resolvedAccountId <= 0) {
    throw applicationError("Account not found.", 404, "ACCOUNT_NOT_FOUND");
  }
  const page = await listAccountsPage(pool, personId, { limit: 1, afterAccountId: resolvedAccountId - 1 });
  const account = page.accounts[0];
  if (!account || account.id !== resolvedAccountId) {
    throw applicationError("Account not found.", 404, "ACCOUNT_NOT_FOUND");
  }
  return account;
}

export async function recordAccountView(pool, personId, accountId) {
  const resolvedAccountId = Number(accountId);
  if (!Number.isInteger(resolvedAccountId) || resolvedAccountId <= 0) {
    throw applicationError("Account not found.", 404, "ACCOUNT_NOT_FOUND");
  }
  const [result] = await pool.query(
    "UPDATE accounts SET last_viewed_at = UTC_TIMESTAMP(6) WHERE account_id = ? AND owner_person_id = ?",
    [resolvedAccountId, personId],
  );
  if (Number(result.affectedRows) !== 1) {
    throw applicationError("Account not found.", 404, "ACCOUNT_NOT_FOUND");
  }
  const [rows] = await pool.query(
    "SELECT last_viewed_at FROM accounts WHERE account_id = ? AND owner_person_id = ?",
    [resolvedAccountId, personId],
  );
  return {
    accountId: resolvedAccountId,
    lastViewedAt: timestampFromDatabase(rows[0].last_viewed_at),
  };
}

export async function listAccountLedger(pool, personId, accountId) {
  const account = await getAccount(pool, personId, accountId);
  const [rows] = await pool.query(
    `SELECT li.line_item_id, li.amount_units, li.memo,
            li.reconciliation_state, li.reconciled_at,
            t.transaction_id, t.TransactionDate, t.description,
            split_line.line_item_id AS split_line_item_id,
            split_line.amount_units AS split_amount_units,
            split_line.memo AS split_memo,
            split_account.account_id AS split_account_id,
            split_account.AccountName AS split_account_name,
            split_account.account_currency_id AS split_currency_id,
            split_currency.CurrencyAbbreviation AS split_currency_code,
            split_currency.scale AS split_scale
       FROM line_items li
       JOIN transactions t ON t.transaction_id = li.transaction_id
       LEFT JOIN line_items split_line
         ON split_line.transaction_id = t.transaction_id
       LEFT JOIN accounts split_account ON split_account.account_id = split_line.account_id
       LEFT JOIN currencies split_currency ON split_currency.currency_id = split_account.account_currency_id
      WHERE li.account_id = ?
        AND t.owner_person_id = ?
        AND t.TransactionState = 'posted'
      ORDER BY t.TransactionDate, t.transaction_id, li.line_item_id, split_line.line_item_id`,
    [account.id, personId],
  );

  const entriesByLineItemId = new Map();
  for (const row of rows) {
    const lineItemId = Number(row.line_item_id);
    let entry = entriesByLineItemId.get(lineItemId);
    if (!entry) {
      entry = {
        lineItemId,
        transactionId: Number(row.transaction_id),
        date: row.TransactionDate,
        description: row.description,
        memo: row.memo,
        amountUnits: String(row.amount_units),
        reconciliationState: String(row.reconciliation_state),
        reconciledAt: row.reconciled_at == null ? null : String(row.reconciled_at),
        splitAccounts: new Map(),
        splits: new Map(),
      };
      entriesByLineItemId.set(lineItemId, entry);
    }
    if (row.split_account_id != null) {
      const splitLineItemId = Number(row.split_line_item_id);
      if (splitLineItemId !== lineItemId) {
        entry.splitAccounts.set(Number(row.split_account_id), row.split_account_name);
      }
      entry.splits.set(splitLineItemId, {
        lineItemId: splitLineItemId,
        accountId: Number(row.split_account_id),
        accountName: row.split_account_name,
        memo: row.split_memo,
        amountUnits: String(row.split_amount_units),
        currencyId: Number(row.split_currency_id),
        currencyCode: row.split_currency_code.trim(),
        scale: Number(row.split_scale),
      });
    }
  }

  const evidenceByLineItemId = new Map();
  const purchaseEvidenceByLineItemId = new Map();
  const lineItemIds = [...entriesByLineItemId.keys()];
  if (lineItemIds.length) {
    const [evidenceRows] = await pool.query(
      `SELECT liel.line_item_id, ef.evidence_file_id, ef.original_file_name,
              ef.media_type, ef.byte_size, ef.sha256,
              ef.start_date, ef.start_amount_units, ef.end_date, ef.end_amount_units,
              ef.currency_id, ec.CurrencyAbbreviation AS evidence_currency_code,
              ec.scale AS evidence_currency_scale,
              liel.evidence_role, liel.source_record_id
         FROM line_item_evidence_links liel
         JOIN accounting_evidence_files ef ON ef.evidence_file_id = liel.evidence_file_id
         LEFT JOIN currencies ec ON ec.currency_id = ef.currency_id
        WHERE ef.owner_person_id = ?
          AND liel.line_item_id IN (${lineItemIds.map(() => "?").join(", ")})
        ORDER BY liel.line_item_id, ef.evidence_file_id`,
      [personId, ...lineItemIds],
    );
    for (const evidence of evidenceRows) {
      const id = Number(evidence.line_item_id);
      if (!evidenceByLineItemId.has(id)) evidenceByLineItemId.set(id, []);
      evidenceByLineItemId.get(id).push({
        id: Number(evidence.evidence_file_id), fileName: String(evidence.original_file_name),
        mediaType: String(evidence.media_type), byteSize: Number(evidence.byte_size),
        sha256: `sha256:${String(evidence.sha256)}`, role: String(evidence.evidence_role),
        startDate: evidence.start_date == null ? null : String(evidence.start_date),
        startAmountUnits: evidence.start_amount_units == null ? null : String(evidence.start_amount_units),
        endDate: evidence.end_date == null ? null : String(evidence.end_date),
        endAmountUnits: evidence.end_amount_units == null ? null : String(evidence.end_amount_units),
        currencyId: evidence.currency_id == null ? null : Number(evidence.currency_id),
        currencyCode: evidence.evidence_currency_code == null
          ? null : String(evidence.evidence_currency_code).trim(),
        scale: evidence.evidence_currency_scale == null ? null : Number(evidence.evidence_currency_scale),
        sourceRecordId: evidence.source_record_id == null ? null : String(evidence.source_record_id),
        downloadPath: `/api/evidence-files/${evidence.evidence_file_id}/content`,
      });
    }
    const [purchaseRows] = await pool.query(
      `SELECT pei.resulting_line_item_id, pei.purchase_evidence_item_id, pei.description,
              pei.quantity_decimal, pei.source_pre_tax_amount_units, pei.allocated_tax_amount_units,
              pei.allocated_adjustment_amount_units, pei.final_amount_units, per.merchant, per.purchase_date,
              pej.purchase_evidence_job_id, pes.source_ref, pes.display_name, pes.source_ordinal
         FROM accounting_purchase_evidence_items pei
         JOIN accounting_purchase_evidence_records per
           ON per.purchase_evidence_record_id = pei.purchase_evidence_record_id
         JOIN accounting_purchase_evidence_jobs pej
           ON pej.purchase_evidence_job_id = per.purchase_evidence_job_id
         LEFT JOIN accounting_purchase_evidence_sources pes
           ON pes.purchase_evidence_record_id = per.purchase_evidence_record_id
        WHERE pej.owner_person_id = ?
          AND pei.resulting_line_item_id IN (${lineItemIds.map(() => "?").join(", ")})
        ORDER BY pei.resulting_line_item_id, pes.source_ordinal`,
      [personId, ...lineItemIds],
    );
    for (const purchase of purchaseRows) {
      const lineItemId = Number(purchase.resulting_line_item_id);
      const existing = purchaseEvidenceByLineItemId.get(lineItemId);
      if (existing) {
        if (purchase.source_ref != null) existing.sourceRefs.push(String(purchase.source_ref));
        if (purchase.display_name != null) existing.sourceNames.push(String(purchase.display_name));
        continue;
      }
      purchaseEvidenceByLineItemId.set(lineItemId, {
        purchaseEvidenceItemId: Number(purchase.purchase_evidence_item_id),
        jobId: String(purchase.purchase_evidence_job_id), description: String(purchase.description),
        merchant: purchase.merchant == null ? null : String(purchase.merchant),
        purchaseDate: purchase.purchase_date == null ? null : String(purchase.purchase_date),
        quantityDecimal: purchase.quantity_decimal == null ? null : String(purchase.quantity_decimal),
        preTaxAmountUnits: String(purchase.source_pre_tax_amount_units),
        allocatedTaxAmountUnits: String(purchase.allocated_tax_amount_units),
        allocatedAdjustmentAmountUnits: String(purchase.allocated_adjustment_amount_units),
        finalAmountUnits: String(purchase.final_amount_units),
        sourceRefs: purchase.source_ref == null ? [] : [String(purchase.source_ref)],
        sourceNames: purchase.display_name == null ? [] : [String(purchase.display_name)],
      });
    }
  }

  let runningBalance = 0n;
  const balanceSign = normalBalanceSign(account.type);
  const entries = [...entriesByLineItemId.values()].map((entry) => {
    const amount = BigInt(entry.amountUnits);
    runningBalance += amount * balanceSign;
    return {
      lineItemId: entry.lineItemId,
      transactionId: entry.transactionId,
      date: entry.date,
      description: entry.description,
      memo: entry.memo,
      splitAccountNames: [...entry.splitAccounts.values()],
      splits: [...entry.splits.values()],
      evidenceFiles: evidenceByLineItemId.get(entry.lineItemId) ?? [],
      purchaseEvidence: purchaseEvidenceByLineItemId.get(entry.lineItemId) ?? null,
      reconciliationState: entry.reconciliationState,
      reconciledAt: entry.reconciledAt,
      debitUnits: amount > 0n ? amount.toString() : null,
      creditUnits: amount < 0n ? (-amount).toString() : null,
      runningBalanceUnits: runningBalance.toString(),
    };
  });

  return { account, entries };
}

async function requireAvailableSuspenseDesignation(connection, personId, currencyId, excludingAccountId = null) {
  const [rows] = await connection.query(
    `SELECT account_id FROM accounts
      WHERE owner_person_id = ? AND account_currency_id = ? AND is_suspense = 1
        AND archived_at IS NULL AND account_id <> ? LIMIT 1 FOR UPDATE`,
    [personId, currencyId, excludingAccountId ?? 0],
  );
  if (rows.length) throw applicationError(
    "This currency already has a designated suspense account. Clear that designation before choosing another.",
    409, "SUSPENSE_ACCOUNT_ALREADY_DESIGNATED", { accountId: Number(rows[0].account_id), currencyId });
}

function validateReceivableDesignation(receivable, type, placeholder, suspense) {
  if (receivable !== undefined && typeof receivable !== "boolean") {
    throw applicationError("Receivable designation must be true or false.", 400, "INVALID_RECEIVABLE_DESIGNATION");
  }
  if (receivable && (type !== "asset" || placeholder || suspense)) {
    throw applicationError("A receivable must be a postable asset account without a suspense designation.",
      400, "INVALID_RECEIVABLE_ACCOUNT");
  }
}

function requireReceivableCurrency(currency) {
  if (currency.type !== "iso_4217") {
    throw applicationError("A receivable account must use an ISO currency.", 400, "INVALID_RECEIVABLE_CURRENCY");
  }
}

export async function createAccount({ personId, name, description, placeholder = false, suspense = false, receivable,
  parentAccountId, type, currencyId }, runInTransaction = withTransaction) {
  const accountName = String(name ?? "").trim();
  const accountDescription = String(description ?? "").trim() || null;
  const isPlaceholder = placeholder === true;
  const resolvedCurrencyId = Number(currencyId);
  const allowedTypes = new Set(["asset", "liability", "equity", "income", "expense"]);
  if (!accountName) throw applicationError("Account name is required.");
  if (!allowedTypes.has(type)) throw applicationError("Invalid account type.");
  if (!Number.isInteger(resolvedCurrencyId) || resolvedCurrencyId <= 0) throw applicationError("Currency is required.");
  if (typeof suspense !== "boolean") throw applicationError("Suspense designation must be true or false.",
    400, "INVALID_SUSPENSE_DESIGNATION");
  if (suspense === true && isPlaceholder) throw applicationError(
    "A suspense account must be postable.", 400, "SUSPENSE_ACCOUNT_NOT_POSTABLE");
  validateReceivableDesignation(receivable, type, isPlaceholder, suspense);
  const isReceivable = receivable ?? (type === "asset" && !isPlaceholder && !suspense && accountName.toLowerCase() === "accounts receivable");
  return runInTransaction(async (connection) => {
    if (suspense === true) {
      await connection.query("SELECT person_id FROM people2_people WHERE person_id = ? FOR UPDATE", [personId]);
      await requireAvailableSuspenseDesignation(connection, personId, resolvedCurrencyId);
    }
    if (parentAccountId != null) {
      const [parentRows] = await connection.query(
        "SELECT account_id FROM accounts WHERE account_id = ? AND owner_person_id = ? AND archived_at IS NULL",
        [parentAccountId, personId],
      );
      if (!parentRows.length) throw applicationError("Parent account not found.", 404, "PARENT_ACCOUNT_NOT_FOUND");
    }
    const currency = await requireAccessibleCurrency(connection, personId, resolvedCurrencyId);
    if (isReceivable) requireReceivableCurrency(currency);
    const [result] = await connection.query(
      `INSERT INTO accounts
        (owner_person_id, AccountName, description, is_placeholder, is_suspense, parent_account_id, AccountType, account_currency_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [personId, accountName, accountDescription, isPlaceholder, suspense === true,
        parentAccountId ?? null, type, resolvedCurrencyId],
    );
    const id = Number(result.insertId);
    if (isReceivable) await connection.query("UPDATE accounts SET is_receivable = 1 WHERE account_id = ?", [id]);
    return { id };
  });
}

export async function updateAccount({ personId, accountId, name, description, placeholder = false,
  suspense, receivable, parentAccountId, type, currencyId }, runInTransaction = withTransaction) {
  const resolvedAccountId = Number(accountId);
  const accountName = String(name ?? "").trim();
  const accountDescription = String(description ?? "").trim() || null;
  const isPlaceholder = placeholder === true;
  const resolvedParentId = parentAccountId == null ? null : Number(parentAccountId);
  const resolvedCurrencyId = Number(currencyId);
  const allowedTypes = new Set(["asset", "liability", "equity", "income", "expense"]);
  if (!Number.isInteger(resolvedAccountId) || resolvedAccountId <= 0) throw applicationError("Account not found.", 404, "ACCOUNT_NOT_FOUND");
  if (!accountName) throw applicationError("Account name is required.");
  if (!allowedTypes.has(type)) throw applicationError("Invalid account type.");
  if (!Number.isInteger(resolvedCurrencyId) || resolvedCurrencyId <= 0) throw applicationError("Currency is required.");
  if (suspense != null && typeof suspense !== "boolean") throw applicationError(
    "Suspense designation must be true or false.", 400, "INVALID_SUSPENSE_DESIGNATION");
  if (resolvedParentId != null && (!Number.isInteger(resolvedParentId) || resolvedParentId <= 0)) {
    throw applicationError("Parent account not found.", 404, "PARENT_ACCOUNT_NOT_FOUND");
  }
  if (resolvedParentId === resolvedAccountId) throw applicationError("An account cannot be its own parent.", 409, "ACCOUNT_PARENT_CYCLE");

  return runInTransaction(async (connection) => {
    await connection.query("SELECT person_id FROM people2_people WHERE person_id = ? FOR UPDATE", [personId]);
    const [accountRows] = await connection.query(
      `SELECT account_id, AccountName, description, is_placeholder, is_suspense, parent_account_id,
              AccountType, account_currency_id, is_receivable
         FROM accounts
        WHERE account_id = ? AND owner_person_id = ?
        FOR UPDATE`,
      [resolvedAccountId, personId],
    );
    const account = accountRows[0];
    if (!account) throw applicationError("Account not found.", 404, "ACCOUNT_NOT_FOUND");
    const isSuspense = suspense == null ? Boolean(account.is_suspense) : suspense === true;
    const isReceivable = receivable === undefined ? Boolean(account.is_receivable) : receivable;
    validateReceivableDesignation(isReceivable, type, isPlaceholder, isSuspense);
    if (isSuspense && isPlaceholder) throw applicationError(
      "A suspense account must be postable.", 400, "SUSPENSE_ACCOUNT_NOT_POSTABLE");

    if (resolvedParentId != null && Number(account.parent_account_id) !== resolvedParentId) {
      const visited = new Set([resolvedAccountId]);
      let ancestorId = resolvedParentId;
      while (ancestorId != null) {
        if (visited.has(ancestorId)) throw applicationError("An account cannot be moved beneath itself.", 409, "ACCOUNT_PARENT_CYCLE");
        visited.add(ancestorId);
        const [parentRows] = await connection.query(
          `SELECT account_id, parent_account_id
             FROM accounts
            WHERE account_id = ? AND owner_person_id = ? AND archived_at IS NULL
            FOR UPDATE`,
          [ancestorId, personId],
        );
        const parent = parentRows[0];
        if (!parent) throw applicationError("Parent account not found.", 404, "PARENT_ACCOUNT_NOT_FOUND");
        ancestorId = parent.parent_account_id == null ? null : Number(parent.parent_account_id);
      }
    }

    const currencyChanged = Number(account.account_currency_id) !== resolvedCurrencyId;
    const becomingPlaceholder = !Boolean(account.is_placeholder) && isPlaceholder;
    if (currencyChanged || becomingPlaceholder || type !== account.AccountType || (isSuspense && !Boolean(account.is_suspense))) {
      const [invoices] = await connection.query(
        `SELECT i.invoice_id FROM accounting_invoices i
          LEFT JOIN line_items advance ON advance.line_item_id = i.advance_source_line_item_id
          WHERE ? IN (i.receivable_account_id, advance.account_id) LIMIT 1`,
        [resolvedAccountId],
      );
      if (invoices.length) {
        throw applicationError("Reassign this account's invoice links before changing its posting role.", 409, "ACCOUNT_HAS_INVOICES");
      }
    }
    if (currencyChanged || becomingPlaceholder) {
      const [lineItems] = await connection.query(
        "SELECT line_item_id FROM line_items WHERE account_id = ? LIMIT 1 FOR UPDATE",
        [resolvedAccountId],
      );
      if (lineItems.length) {
        const message = currencyChanged
          ? "Account currency cannot change after transactions reference it."
          : "An account with transactions cannot become a placeholder.";
        throw applicationError(message, 409, currencyChanged ? "ACCOUNT_CURRENCY_IN_USE" : "ACCOUNT_HAS_TRANSACTIONS");
      }
      const [assertions] = await connection.query(
        "SELECT account_balance_assertion_id FROM account_balance_assertions WHERE account_id = ? LIMIT 1 FOR UPDATE",
        [resolvedAccountId],
      );
      if (assertions.length) {
        const message = currencyChanged
          ? "Account currency cannot change after balance assertions reference it."
          : "An account with balance assertions cannot become a placeholder.";
        throw applicationError(message, 409, currencyChanged ? "ACCOUNT_CURRENCY_IN_USE" : "ACCOUNT_HAS_BALANCE_ASSERTIONS");
      }
    }

    if (currencyChanged || (isReceivable && !Boolean(account.is_receivable))) {
      const currency = await requireAccessibleCurrency(connection, personId, resolvedCurrencyId);
      if (isReceivable) requireReceivableCurrency(currency);
    }
    if (isSuspense) await requireAvailableSuspenseDesignation(connection, personId, resolvedCurrencyId, resolvedAccountId);
    const [result] = await connection.query(
      `UPDATE accounts
          SET AccountName = ?, description = ?, is_placeholder = ?, is_suspense = ?, parent_account_id = ?,
              AccountType = ?, account_currency_id = ?
        WHERE account_id = ? AND owner_person_id = ?`,
      [accountName, accountDescription, isPlaceholder, isSuspense, resolvedParentId,
        type, resolvedCurrencyId, resolvedAccountId, personId],
    );
    if (Number(result.affectedRows) !== 1) throw applicationError("Account not found.", 404, "ACCOUNT_NOT_FOUND");
    if (isReceivable !== Boolean(account.is_receivable)) {
      await connection.query("UPDATE accounts SET is_receivable = ? WHERE account_id = ? AND owner_person_id = ?",
        [isReceivable, resolvedAccountId, personId]);
    }
    return { updated: true, accountId: resolvedAccountId };
  });
}

async function requireDeletableAccount(connection, personId, resolvedAccountId, { lock = true } = {}) {
  const lockSql = lock ? " FOR UPDATE" : "";
  const [accountRows] = await connection.query(
    `SELECT account_id, AccountName
       FROM accounts
      WHERE account_id = ? AND owner_person_id = ?${lockSql}`,
    [resolvedAccountId, personId],
  );
  const account = accountRows[0];
  if (!account) throw applicationError("Account not found.", 404, "ACCOUNT_NOT_FOUND");

  const [children] = await connection.query(
    `SELECT account_id FROM accounts WHERE parent_account_id = ? LIMIT 1${lockSql}`,
    [resolvedAccountId],
  );
  if (children.length) throw applicationError("Move or delete this account's child accounts first.", 409, "ACCOUNT_HAS_CHILDREN");

  const [lineItems] = await connection.query(
    `SELECT line_item_id FROM line_items WHERE account_id = ? LIMIT 1${lockSql}`,
    [resolvedAccountId],
  );
  if (lineItems.length) throw applicationError("Account cannot be deleted because transactions reference it.", 409, "ACCOUNT_HAS_TRANSACTIONS");

  const [assertions] = await connection.query(
    `SELECT account_balance_assertion_id FROM account_balance_assertions WHERE account_id = ? LIMIT 1${lockSql}`,
    [resolvedAccountId],
  );
  if (assertions.length) {
    throw applicationError("Delete this account's balance assertions before deleting the account.", 409, "ACCOUNT_HAS_BALANCE_ASSERTIONS");
  }
  const [invoices] = await connection.query(
    "SELECT 1 FROM accounting_invoices WHERE receivable_account_id = ? LIMIT 1",
    [resolvedAccountId],
  );
  if (invoices.length) throw applicationError("Reassign the linked invoices before deleting this account.", 409, "ACCOUNT_HAS_INVOICES");
  return { accountId: resolvedAccountId, name: account.AccountName };
}

export async function inspectAccountDeletion({ personId, accountId }, runInTransaction = withTransaction) {
  const resolvedAccountId = Number(accountId);
  if (!Number.isInteger(resolvedAccountId) || resolvedAccountId <= 0) {
    throw applicationError("Account not found.", 404, "ACCOUNT_NOT_FOUND");
  }
  return runInTransaction((connection) => requireDeletableAccount(connection, personId, resolvedAccountId, { lock: false }));
}

export async function deleteAccount({ personId, accountId }, runInTransaction = withTransaction) {
  const resolvedAccountId = Number(accountId);
  if (!Number.isInteger(resolvedAccountId) || resolvedAccountId <= 0) {
    throw applicationError("Account not found.", 404, "ACCOUNT_NOT_FOUND");
  }

  return runInTransaction(async (connection) => {
    const account = await requireDeletableAccount(connection, personId, resolvedAccountId);

    try {
      const [result] = await connection.query(
        "DELETE FROM accounts WHERE account_id = ? AND owner_person_id = ?",
        [resolvedAccountId, personId],
      );
      if (Number(result.affectedRows) !== 1) {
        throw applicationError("Account not found.", 404, "ACCOUNT_NOT_FOUND");
      }
    } catch (error) {
      if (error?.code === "ER_ROW_IS_REFERENCED_2") {
        throw applicationError("Account is still referenced and cannot be deleted.", 409, "ACCOUNT_IN_USE");
      }
      throw error;
    }

    return { deleted: true, accountId: resolvedAccountId, name: account.name };
  });
}

export async function findOrCreateTag(connection, personId, key, value) {
  const [result] = await connection.query(
    `INSERT INTO tags (owner_person_id, tag_key, tag_value)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE tag_id = LAST_INSERT_ID(tag_id)`,
    [personId, key, value],
  );
  return Number(result.insertId);
}

export async function attachTags(connection, personId, lineItemId, tags) {
  for (const input of Array.isArray(tags) ? tags : []) {
    const key = String(input?.key ?? "").trim().toLowerCase();
    const value = String(input?.value ?? "").trim();
    if (!key || !value || key.length > 50) throw applicationError("Tags require a key and value; keys are limited to 50 characters.");
    const tagId = await findOrCreateTag(connection, personId, key, value);
    await connection.query(
      "INSERT INTO lineitems_tags_join (tagged_line_item_id, tag_id) VALUES (?, ?)",
      [lineItemId, tagId],
    );
  }
}

export async function validateTransaction(connection, transactionId, personId, { lock = false } = {}) {
  const lockSql = lock ? " FOR UPDATE" : "";
  const [transactionRows] = await connection.query(
    `SELECT transaction_id, owner_person_id, valuation_currency_id, TransactionState
       FROM transactions WHERE transaction_id = ? AND owner_person_id = ?${lockSql}`,
    [transactionId, personId],
  );
  const transaction = transactionRows[0];
  if (!transaction) throw applicationError("Transaction not found.", 404, "TRANSACTION_NOT_FOUND");

  const [lines] = await connection.query(
    `SELECT li.line_item_id, li.amount_units, li.value_units, li.account_id,
            a.owner_person_id AS account_owner_person_id, a.account_currency_id, a.is_placeholder
       FROM line_items li
       JOIN accounts a ON a.account_id = li.account_id
      WHERE li.transaction_id = ?
      ORDER BY li.line_item_id${lockSql}`,
    [transactionId],
  );
  const valuationCurrencyId = Number(transaction.valuation_currency_id);
  const isSingleLineQuantityAdjustment = lines.length === 1
    && Number(lines[0].account_currency_id) !== valuationCurrencyId
    && BigInt(lines[0].amount_units) !== 0n
    && lines[0].value_units != null
    && BigInt(lines[0].value_units) === 0n;
  if (lines.length === 0 || (lines.length === 1 && !isSingleLineQuantityAdjustment)) {
    throw applicationError("A transaction requires at least two line items unless it is a single-line zero-value quantity adjustment.",
      400, "TOO_FEW_LINE_ITEMS");
  }
  if (lines.some((line) => Number(line.account_owner_person_id) !== Number(personId))) {
    throw applicationError("A transaction cannot use another user's account.", 403, "CROSS_USER_ACCOUNT");
  }
  if (lines.some((line) => Boolean(line.is_placeholder))) {
    throw applicationError("A transaction cannot post to a placeholder account.", 400, "PLACEHOLDER_ACCOUNT");
  }

  const [rates] = await connection.query(
    `SELECT xrate_id, from_units, from_currency_id, to_units, to_currency_id
       FROM xrates
      WHERE transaction_id = ? AND owner_person_id = ? AND xrate_type = 'transaction'
      ORDER BY xrate_id${lockSql}`,
    [transactionId, personId],
  );
  const usedForeignCurrencies = new Set(
    lines.map((line) => Number(line.account_currency_id)).filter((currencyId) => currencyId !== valuationCurrencyId),
  );
  if (lines.every((line) => line.value_units != null)) {
    let valueTotal = 0n;
    for (const line of lines) {
      const amount = BigInt(line.amount_units);
      const value = BigInt(line.value_units);
      const currencyId = Number(line.account_currency_id);
      if (currencyId === valuationCurrencyId && value !== amount) {
        throw applicationError("A native-currency line's amount and value must match.", 400, "NATIVE_VALUE_MISMATCH", {
          lineItemId: Number(line.line_item_id), amountUnits: amount.toString(), valueUnits: value.toString(),
        });
      }
      if (currencyId !== valuationCurrencyId && amount === 0n && value !== 0n) {
        throw applicationError("A foreign line cannot carry valuation value without an account-currency amount.",
          400, "VALUE_WITHOUT_AMOUNT", { lineItemId: Number(line.line_item_id) });
      }
      if (amount !== 0n && value !== 0n && (amount < 0n) !== (value < 0n)) {
        throw applicationError("A line's amount and valuation value must have the same sign.",
          400, "INVALID_EXCHANGE_RATE_SIGN", { lineItemId: Number(line.line_item_id) });
      }
      valueTotal += value;
    }
    if (valueTotal !== 0n) {
      throw applicationError("Transaction values do not balance.", 400, "UNBALANCED_TRANSACTION", {
        imbalanceUnits: valueTotal.toString(), valuationCurrencyId,
      });
    }
    return { valid: true, lineItemCount: lines.length, valuationCurrencyId,
      foreignCurrencyIds: [...usedForeignCurrencies] };
  }
  const rateByCurrency = new Map();
  for (const rate of rates) {
    const fromCurrencyId = Number(rate.from_currency_id);
    const toCurrencyId = Number(rate.to_currency_id);
    if (toCurrencyId !== valuationCurrencyId) throw applicationError("Every transaction rate must convert to the valuation currency.", 400, "RATE_TARGET_MISMATCH");
    if (!usedForeignCurrencies.has(fromCurrencyId)) throw applicationError("Transaction contains an unnecessary exchange rate.", 400, "UNUSED_RATE");
    if (rateByCurrency.has(fromCurrencyId)) throw applicationError("Transaction has duplicate exchange rates.", 400, "DUPLICATE_RATE");
    const fromUnits = BigInt(rate.from_units);
    const toUnits = BigInt(rate.to_units);
    if (fromUnits <= 0n || toUnits <= 0n || fromCurrencyId === toCurrencyId) {
      throw applicationError("Exchange-rate units must be positive and currencies must differ.", 400, "INVALID_RATE");
    }
    rateByCurrency.set(fromCurrencyId, { fromUnits, toUnits });
  }
  for (const currencyId of usedForeignCurrencies) {
    if (!rateByCurrency.has(currencyId)) throw applicationError(`Missing exchange rate for currency ${currencyId}.`, 400, "MISSING_RATE");
  }

  let total = fraction(0n);
  for (const line of lines) {
    const amount = BigInt(line.amount_units);
    const currencyId = Number(line.account_currency_id);
    const value = currencyId === valuationCurrencyId
      ? fraction(amount)
      : fraction(amount * rateByCurrency.get(currencyId).toUnits, rateByCurrency.get(currencyId).fromUnits);
    total = addFractions(total, value);
  }
  if (total.numerator !== 0n) {
    throw applicationError("Transaction values do not balance.", 400, "UNBALANCED_TRANSACTION", {
      numerator: total.numerator.toString(), denominator: total.denominator.toString(), valuationCurrencyId,
    });
  }
  return { valid: true, lineItemCount: lines.length, valuationCurrencyId, foreignCurrencyIds: [...usedForeignCurrencies] };
}

export async function createTransaction({ personId, description, transactionDate, transactionAt = null,
  valuationCurrencyId, lineItems, rates, post = true, sourceSystem, sourceId }, runInTransaction = withTransaction) {
  const resolvedTransactionDate = calendarDate(transactionDate);
  const resolvedTransactionAt = normalizeTransactionAt(transactionAt);
  if (!Array.isArray(lineItems) || lineItems.length === 0) throw applicationError("At least one line item is required.");
  const resolvedDescription = optionalBoundedText(description, "transaction description", 16000);
  const resolvedSourceSystem = optionalBoundedText(sourceSystem, "source system", 32);
  const resolvedSourceId = optionalBoundedText(sourceId, "source id", 128);
  if ((resolvedSourceSystem == null) !== (resolvedSourceId == null)) {
    throw applicationError("sourceSystem and sourceId must be supplied together.", 400, "INCOMPLETE_SOURCE_IDENTITY");
  }
  try {
    return await runInTransaction(async (connection) => {
      await requireAccessibleCurrency(connection, personId, valuationCurrencyId);
      const [result] = await connection.query(
        `INSERT INTO transactions
          (owner_person_id, description, valuation_currency_id, TransactionState, TransactionDate,
           TransactionAtUtc, source_system, source_id)
         VALUES (?, ?, ?, 'draft', ?, ?, ?, ?)`,
        [personId, resolvedDescription, valuationCurrencyId, resolvedTransactionDate,
          transactionAtForDatabase(resolvedTransactionAt), resolvedSourceSystem, resolvedSourceId],
      );
      const transactionId = Number(result.insertId);
      for (const line of lineItems) {
        const accountId = Number(line.accountId);
        const amountUnits = integerString(line.amountUnits, "amountUnits");
        const [accountRows] = await connection.query(
          "SELECT account_id, account_currency_id, is_placeholder FROM accounts WHERE account_id = ? AND owner_person_id = ? AND archived_at IS NULL",
          [accountId, personId],
        );
        if (!accountRows.length) throw applicationError("Account not found.", 404, "ACCOUNT_NOT_FOUND");
        if (Boolean(accountRows[0].is_placeholder)) {
          throw applicationError("A transaction cannot post to a placeholder account.", 400, "PLACEHOLDER_ACCOUNT");
        }
        const valueUnits = line.valueUnits != null
          ? integerString(line.valueUnits, "valueUnits")
          : Number(accountRows[0].account_currency_id) === Number(valuationCurrencyId) ? amountUnits : null;
        const [lineResult] = await connection.query(
          `INSERT INTO line_items (transaction_id, amount_units, value_units, memo, account_id, source_id)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [transactionId, amountUnits, valueUnits, optionalBoundedText(line.memo, "line memo", 16000), accountId,
            optionalBoundedText(line.sourceId, "line source id", 128)],
        );
        await attachTags(connection, personId, Number(lineResult.insertId), line.tags);
      }
      for (const rate of Array.isArray(rates) ? rates : []) {
        await connection.query(
          `INSERT INTO xrates
            (owner_person_id, xrate_type, ValidAt, transaction_id, from_units, from_currency_id, to_units, to_currency_id)
           VALUES (?, 'transaction', NULL, ?, ?, ?, ?, ?)`,
          [personId, transactionId, integerString(rate.fromUnits, "fromUnits"), Number(rate.fromCurrencyId),
            integerString(rate.toUnits, "toUnits"), Number(rate.toCurrencyId)],
        );
      }
      const validation = await validateTransaction(connection, transactionId, personId, { lock: true });
      if (post) {
        await connection.query(
          "UPDATE transactions SET TransactionState = 'posted', UpdatedAt = CURRENT_TIMESTAMP() WHERE transaction_id = ? AND owner_person_id = ?",
          [transactionId, personId],
        );
      }
      return { transactionId, state: post ? "posted" : "draft", validation };
    });
  } catch (error) {
    if (error?.code === "ER_DUP_ENTRY" && resolvedSourceSystem && resolvedSourceId) {
      throw applicationError("A transaction with this source identity already exists.", 409, "SOURCE_TRANSACTION_CONFLICT", {
        sourceSystem: resolvedSourceSystem,
        sourceId: resolvedSourceId,
      });
    }
    throw error;
  }
}

export async function updateTransaction({ personId, transactionId, description, transactionDate, transactionAt,
  valuationCurrencyId, lineItems, rates }, runInTransaction = withTransaction) {
  const resolvedTransactionId = Number(transactionId);
  if (!Number.isInteger(resolvedTransactionId) || resolvedTransactionId <= 0) {
    throw applicationError("Transaction not found.", 404, "TRANSACTION_NOT_FOUND");
  }
  const resolvedTransactionDate = calendarDate(transactionDate);
  const normalizedTransactionAt = transactionAt === undefined ? undefined : normalizeTransactionAt(transactionAt);
  if (!Array.isArray(lineItems) || lineItems.length === 0) throw applicationError("At least one line item is required.");
  const resolvedDescription = optionalBoundedText(description, "transaction description", 16000);

  return runInTransaction(async (connection) => {
    const [transactionRows] = await connection.query(
      `SELECT transaction_id, TransactionState, TransactionDate, TransactionAtUtc, valuation_currency_id, source_system,
              EXISTS (SELECT 1 FROM accounting_invoices i WHERE i.ledger_transaction_id = transactions.transaction_id) AS has_invoice
         FROM transactions
        WHERE transaction_id = ? AND owner_person_id = ?
        FOR UPDATE`,
      [resolvedTransactionId, personId],
    );
    if (!transactionRows.length) throw applicationError("Transaction not found.", 404, "TRANSACTION_NOT_FOUND");
    if (transactionRows[0].source_system === invoicePostingSource || Number(transactionRows[0].has_invoice)) {
      throw applicationError("Edit this transaction through its invoice.", 409, "INVOICE_POSTING_LOCKED");
    }
    await requireAccessibleCurrency(connection, personId, valuationCurrencyId);

    const [existingRows] = await connection.query(
      `SELECT line_item_id, account_id, amount_units, value_units, reconciliation_state, memo,
              EXISTS (SELECT 1 FROM accounting_invoice_payments p WHERE p.line_item_id = line_items.line_item_id) AS has_invoice_payment
         FROM line_items
        WHERE transaction_id = ?
        ORDER BY line_item_id
        FOR UPDATE`,
      [resolvedTransactionId],
    );
    const existingIds = new Set(existingRows.map((row) => Number(row.line_item_id)));
    const existingAccountByLineId = new Map(existingRows.map((row) =>
      [Number(row.line_item_id), Number(row.account_id)]));
    const retainedIds = new Set();
    for (const line of lineItems) {
      if (line.id == null) continue;
      const lineItemId = Number(line.id);
      if (!Number.isInteger(lineItemId) || lineItemId <= 0 || !existingIds.has(lineItemId)) {
        throw applicationError("A line item does not belong to this transaction.", 400, "INVALID_LINE_ITEM");
      }
      if (retainedIds.has(lineItemId)) {
        throw applicationError("A line item cannot appear twice.", 400, "DUPLICATE_LINE_ITEM");
      }
      retainedIds.add(lineItemId);
    }

    const reconciledRows = existingRows.filter((row) => row.reconciliation_state === "reconciled");
    const invoicePayments = existingRows.filter((row) => Number(row.has_invoice_payment));
    const protectedPaymentIds = new Set(invoicePayments.map((row) => Number(row.line_item_id)));
    if (invoicePayments.length && Number(transactionRows[0].valuation_currency_id) !== Number(valuationCurrencyId)) {
      throw applicationError("A transaction applied to an invoice must keep its valuation currency.", 409, "INVOICE_PAYMENT_LINE_LOCKED");
    }
    for (const existing of invoicePayments) {
      const submitted = lineItems.find((line) => Number(line.id) === Number(existing.line_item_id));
      if (!submitted || Number(submitted.accountId) !== Number(existing.account_id)
        || integerString(submitted.amountUnits, "amountUnits") !== String(existing.amount_units)
        || (Object.hasOwn(submitted, "memo") && optionalBoundedText(submitted.memo, "line memo", 16000) !== (existing.memo?.trim() || null))
        || (submitted.valueUnits != null && integerString(submitted.valueUnits, "valueUnits")
          !== String(existing.value_units ?? existing.amount_units))) {
        throw applicationError("Edit the applied payment through its invoice.", 409, "INVOICE_PAYMENT_LINE_LOCKED");
      }
    }
    if (reconciledRows.length) {
      const transaction = transactionRows[0];
      if (String(transaction.TransactionDate) !== resolvedTransactionDate
          || Number(transaction.valuation_currency_id) !== Number(valuationCurrencyId)) {
        throw applicationError("A transaction containing reconciled lines cannot change date or valuation currency.",
          409, "RECONCILED_LINE_IMMUTABLE");
      }
      const submittedById = new Map(lineItems.filter((line) => line.id != null)
        .map((line) => [Number(line.id), line]));
      for (const existing of reconciledRows) {
        const submitted = submittedById.get(Number(existing.line_item_id));
        if (!submitted || Number(submitted.accountId) !== Number(existing.account_id)
            || integerString(submitted.amountUnits, "amountUnits") !== String(existing.amount_units)
            || (submitted.valueUnits != null
              && integerString(submitted.valueUnits, "valueUnits") !== String(existing.value_units))) {
          throw applicationError("Reconciled account lines cannot be removed, moved, or have their amount or value changed.",
            409, "RECONCILED_LINE_IMMUTABLE", { lineItemId: Number(existing.line_item_id) });
        }
      }
    }

    await connection.query(
      `UPDATE transactions
          SET description = ?, valuation_currency_id = ?, TransactionDate = ?, TransactionAtUtc = ?,
              UpdatedAt = CURRENT_TIMESTAMP()
        WHERE transaction_id = ? AND owner_person_id = ?`,
      [resolvedDescription, Number(valuationCurrencyId), resolvedTransactionDate,
        normalizedTransactionAt === undefined ? transactionRows[0].TransactionAtUtc
          : transactionAtForDatabase(normalizedTransactionAt), resolvedTransactionId, personId],
    );

    for (const line of lineItems) {
      if (line.id != null && protectedPaymentIds.has(Number(line.id))) continue;
      const accountId = Number(line.accountId);
      const amountUnits = integerString(line.amountUnits, "amountUnits");
      const [accountRows] = await connection.query(
        `SELECT account_id, account_currency_id, is_placeholder, archived_at
           FROM accounts
          WHERE account_id = ? AND owner_person_id = ?`,
        [accountId, personId],
      );
      if (!accountRows.length) throw applicationError("Account not found.", 404, "ACCOUNT_NOT_FOUND");
      const retainsArchivedAccount = line.id != null
        && existingAccountByLineId.get(Number(line.id)) === accountId;
      if (accountRows[0].archived_at != null && !retainsArchivedAccount) {
        throw applicationError("An archived account cannot receive a new posting.", 400, "ARCHIVED_ACCOUNT");
      }
      if (Boolean(accountRows[0].is_placeholder)) {
        throw applicationError("A transaction cannot post to a placeholder account.", 400, "PLACEHOLDER_ACCOUNT");
      }
      const valueUnits = line.valueUnits != null
        ? integerString(line.valueUnits, "valueUnits")
        : Number(accountRows[0].account_currency_id) === Number(valuationCurrencyId) ? amountUnits : null;
      const memo = optionalBoundedText(line.memo, "line memo", 16000);
      if (line.id == null) {
        const [lineResult] = await connection.query(
          `INSERT INTO line_items (transaction_id, amount_units, value_units, memo, account_id, source_id)
           VALUES (?, ?, ?, ?, ?, NULL)`,
          [resolvedTransactionId, amountUnits, valueUnits, memo, accountId],
        );
        await attachTags(connection, personId, Number(lineResult.insertId), line.tags);
      } else {
        await connection.query(
          `UPDATE line_items
              SET amount_units = ?, value_units = ?, memo = ?, account_id = ?
            WHERE line_item_id = ? AND transaction_id = ?`,
          [amountUnits, valueUnits, memo, accountId, Number(line.id), resolvedTransactionId],
        );
      }
    }

    for (const lineItemId of existingIds) {
      if (retainedIds.has(lineItemId)) continue;
      await connection.query(
        "DELETE FROM line_items WHERE line_item_id = ? AND transaction_id = ?",
        [lineItemId, resolvedTransactionId],
      );
    }

    await connection.query(
      "DELETE FROM xrates WHERE transaction_id = ? AND owner_person_id = ? AND xrate_type = 'transaction'",
      [resolvedTransactionId, personId],
    );
    for (const rate of Array.isArray(rates) ? rates : []) {
      await connection.query(
        `INSERT INTO xrates
          (owner_person_id, xrate_type, ValidAt, transaction_id, from_units, from_currency_id, to_units, to_currency_id)
         VALUES (?, 'transaction', NULL, ?, ?, ?, ?, ?)`,
        [personId, resolvedTransactionId, integerString(rate.fromUnits, "fromUnits"), Number(rate.fromCurrencyId),
          integerString(rate.toUnits, "toUnits"), Number(rate.toCurrencyId)],
      );
    }
    const validation = await validateTransaction(connection, resolvedTransactionId, personId, { lock: true });
    return { transactionId: resolvedTransactionId, state: transactionRows[0].TransactionState, validation };
  });
}

export async function listTransactionsPage(pool, personId, { limit = 100, beforeTransactionId = null, tagId = null } = {}) {
  const resolvedLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const cursor = beforeTransactionId == null ? null : Number(beforeTransactionId);
  if (cursor != null && (!Number.isInteger(cursor) || cursor <= 0)) {
    throw applicationError("Transaction cursor is invalid.", 400, "INVALID_CURSOR");
  }
  const cursorSql = cursor == null ? "" : ` AND (
        t.TransactionDate < (SELECT TransactionDate FROM transactions WHERE transaction_id = ? AND owner_person_id = ?)
        OR (t.TransactionDate = (SELECT TransactionDate FROM transactions WHERE transaction_id = ? AND owner_person_id = ?)
            AND t.transaction_id < ?))`;
  const tagSql = tagId == null ? "" : ` AND EXISTS (
        SELECT 1 FROM tags tag
         WHERE tag.tag_id = ? AND tag.owner_person_id = t.owner_person_id
           AND tag.tag_key NOT LIKE 'accounting.question.%'
           AND (EXISTS (SELECT 1 FROM transactions_tags_join assignment
                         WHERE assignment.tag_id = tag.tag_id AND assignment.tagged_transaction_id = t.transaction_id)
             OR EXISTS (SELECT 1 FROM line_items posting
                         JOIN lineitems_tags_join assignment ON assignment.tagged_line_item_id = posting.line_item_id
                        WHERE posting.transaction_id = t.transaction_id AND assignment.tag_id = tag.tag_id
                          AND tag.tag_key <> 'accounting.recurrence')))`;
  const params = [personId];
  if (tagId != null) params.push(tagId);
  if (cursor != null) params.push(cursor, personId, cursor, personId, cursor);
  params.push(resolvedLimit + 1);
  const [rows] = await pool.query(
    `SELECT t.transaction_id, t.TransactionDate, t.TransactionAtUtc, t.description, t.TransactionState,
            t.valuation_currency_id, c.CurrencyAbbreviation, c.scale,
            COUNT(li.line_item_id) AS line_item_count
       FROM transactions t
       JOIN currencies c ON c.currency_id = t.valuation_currency_id
       LEFT JOIN line_items li ON li.transaction_id = t.transaction_id
      WHERE t.owner_person_id = ?${tagSql}${cursorSql}
      GROUP BY t.transaction_id, t.TransactionDate, t.TransactionAtUtc, t.description, t.TransactionState,
               t.valuation_currency_id, c.CurrencyAbbreviation, c.scale
      ORDER BY t.TransactionDate DESC, t.transaction_id DESC
      LIMIT ?`,
    params,
  );
  const hasMore = rows.length > resolvedLimit;
  const transactions = rows.slice(0, resolvedLimit).map((row) => ({
    id: Number(row.transaction_id), date: row.TransactionDate,
    transactionAt: transactionAtFromDatabase(row.TransactionAtUtc),
    description: row.description, state: row.TransactionState,
    valuationCurrencyId: Number(row.valuation_currency_id), valuationCurrencyCode: row.CurrencyAbbreviation.trim(),
    scale: Number(row.scale), lineItemCount: Number(row.line_item_count),
  }));
  return { transactions, nextCursor: hasMore ? String(transactions.at(-1).id) : null };
}

export async function listTransactions(pool, personId, limit = 100) {
  return (await listTransactionsPage(pool, personId, { limit })).transactions;
}

export async function getTransaction(pool, personId, transactionId) {
  const [transactions] = await pool.query(
    `SELECT t.transaction_id, t.TransactionDate, t.TransactionAtUtc, t.description,
            t.TransactionState, t.valuation_currency_id
       FROM transactions t WHERE t.transaction_id = ? AND t.owner_person_id = ?`,
    [transactionId, personId],
  );
  if (!transactions.length) throw applicationError("Transaction not found.", 404, "TRANSACTION_NOT_FOUND");
  const [lines] = await pool.query(
    `SELECT li.line_item_id, li.amount_units, li.value_units, li.reconciliation_state, li.reconciled_at,
            li.memo, li.account_id, a.AccountName,
            a.account_currency_id, c.CurrencyAbbreviation, c.scale
       FROM line_items li JOIN accounts a ON a.account_id = li.account_id
       JOIN currencies c ON c.currency_id = a.account_currency_id
      WHERE li.transaction_id = ? ORDER BY li.line_item_id`, [transactionId],
  );
  const [tags] = await pool.query(
    `SELECT j.tagged_line_item_id, t.tag_key, t.tag_value
       FROM lineitems_tags_join j JOIN tags t ON t.tag_id = j.tag_id
      WHERE t.owner_person_id = ? AND j.tagged_line_item_id IN
        (SELECT line_item_id FROM line_items WHERE transaction_id = ?)
      ORDER BY j.tagged_line_item_id, t.tag_key, t.tag_value`, [personId, transactionId],
  );
  const [rates] = await pool.query(
    `SELECT xrate_id, from_units, from_currency_id, to_units, to_currency_id
       FROM xrates WHERE transaction_id = ? AND owner_person_id = ? AND xrate_type = 'transaction'`,
    [transactionId, personId],
  );
  const [mergedTransactions] = await pool.query(
    `SELECT absorbed_transaction_id, absorbed_transaction_date, absorbed_description,
            absorbed_source_system, absorbed_source_id, absorbed_source_fingerprint, created_at
       FROM accounting_transaction_merges
      WHERE retained_transaction_id = ? AND owner_person_id = ?
      ORDER BY created_at, transaction_merge_id`,
    [transactionId, personId],
  );
  const tagsByLine = new Map();
  for (const tag of tags) {
    const key = Number(tag.tagged_line_item_id);
    if (!tagsByLine.has(key)) tagsByLine.set(key, []);
    tagsByLine.get(key).push({ key: tag.tag_key, value: tag.tag_value });
  }
  return {
    id: Number(transactions[0].transaction_id), date: transactions[0].TransactionDate,
    transactionAt: transactionAtFromDatabase(transactions[0].TransactionAtUtc),
    description: transactions[0].description, state: transactions[0].TransactionState,
    valuationCurrencyId: Number(transactions[0].valuation_currency_id),
    lineItems: lines.map((line) => ({ id: Number(line.line_item_id), amountUnits: String(line.amount_units),
      valueUnits: line.value_units == null ? null : String(line.value_units), memo: line.memo,
      reconciliationState: line.reconciliation_state,
      reconciledAt: line.reconciled_at == null ? null : String(line.reconciled_at).slice(0, 10),
      accountId: Number(line.account_id), accountName: line.AccountName, currencyId: Number(line.account_currency_id),
      currencyCode: line.CurrencyAbbreviation.trim(), scale: Number(line.scale), tags: tagsByLine.get(Number(line.line_item_id)) ?? [] })),
    rates: rates.map((rate) => ({ id: Number(rate.xrate_id), fromUnits: String(rate.from_units),
      fromCurrencyId: Number(rate.from_currency_id), toUnits: String(rate.to_units), toCurrencyId: Number(rate.to_currency_id) })),
    mergedTransactions: mergedTransactions.map((merged) => ({
      absorbedTransactionId: Number(merged.absorbed_transaction_id),
      originalDate: String(merged.absorbed_transaction_date).slice(0, 10),
      originalDescription: merged.absorbed_description == null ? null : String(merged.absorbed_description),
      sourceSystem: merged.absorbed_source_system == null ? null : String(merged.absorbed_source_system),
      sourceId: merged.absorbed_source_id == null ? null : String(merged.absorbed_source_id),
      sourceFingerprint: merged.absorbed_source_fingerprint == null ? null : String(merged.absorbed_source_fingerprint),
      mergedAt: timestampFromDatabase(merged.created_at),
    })),
  };
}

export async function verifyAllPostedTransactions(pool, personId = null) {
  const params = [];
  const where = personId == null ? "" : " AND owner_person_id = ?";
  if (personId != null) params.push(personId);
  const [rows] = await pool.query(
    `SELECT transaction_id, owner_person_id FROM transactions WHERE TransactionState = 'posted'${where} ORDER BY transaction_id`, params,
  );
  const failures = [];
  const connection = await pool.getConnection();
  try {
    for (const row of rows) {
      try {
        await validateTransaction(connection, Number(row.transaction_id), Number(row.owner_person_id));
      } catch (error) {
        failures.push({ transactionId: Number(row.transaction_id), code: error.code ?? "VALIDATION_ERROR", message: error.message, details: error.details });
      }
    }
  } finally {
    connection.release();
  }
  return { valid: failures.length === 0, checked: rows.length, failures };
}

export async function verifyPostedTransactionsPage(pool, personId, { limit = 100, afterTransactionId = null } = {}) {
  const resolvedLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const cursor = afterTransactionId == null ? 0 : Number(afterTransactionId);
  if (!Number.isInteger(cursor) || cursor < 0) throw applicationError("Verification cursor is invalid.", 400, "INVALID_CURSOR");
  const [rows] = await pool.query(
    `SELECT transaction_id, owner_person_id
       FROM transactions
      WHERE TransactionState = 'posted' AND owner_person_id = ? AND transaction_id > ?
      ORDER BY transaction_id
      LIMIT ?`,
    [personId, cursor, resolvedLimit + 1],
  );
  const hasMore = rows.length > resolvedLimit;
  const pageRows = rows.slice(0, resolvedLimit);
  const failures = [];
  const connection = await pool.getConnection();
  try {
    for (const row of pageRows) {
      try {
        await validateTransaction(connection, Number(row.transaction_id), personId);
      } catch (error) {
        failures.push({ transactionId: Number(row.transaction_id), code: error.code ?? "VALIDATION_ERROR",
          message: error.message, details: error.details });
      }
    }
  } finally {
    connection.release();
  }
  return {
    valid: failures.length === 0,
    checked: pageRows.length,
    checkedTransactionIds: pageRows.map((row) => Number(row.transaction_id)),
    failures,
    nextCursor: hasMore ? String(pageRows.at(-1).transaction_id) : null,
  };
}
