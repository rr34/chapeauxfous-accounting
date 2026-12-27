import { postingStorageUnits, signedPostingAmount, signedPostingValue } from "./posting-units.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { findOrCreateTag, invoicePostingSource, validateTransaction } from "./accounting.js";
import { currentQuestionStatus, markAccountingQuestionResolved } from "./accounting-questions.js";
import { withPoolTransaction } from "./db.js";
import { rankRecurrenceCandidates, recurrenceMerchantSearchTerm } from "./recurrence-matching.js";
import { recurrenceTagKey, tagIdentifier } from "./transaction-tags.js";

const pinKey = "accounting.split-template";
const revision = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const previewRevision = z.string().regex(/^[0-9a-f]{64}$/);
const postingUnits = z.string().refine((value) => {
  if (!/^-?[0-9]{1,19}$/.test(value)) return false;
  const units = BigInt(value);
  return units !== 0n && units >= -(2n ** 63n) && units < 2n ** 63n;
});
const splitInput = z.object({
  targetRevision: previewRevision,
  sourceTransactionId: z.number().int().positive(),
  sourceRevision: previewRevision,
  lines: z.array(z.object({
    accountId: z.number().int().positive(),
    amountUnits: postingUnits,
    memo: z.string().trim().max(16000).nullable().optional(),
  })).min(1).max(100),
});

function splitError(message, code = "INVALID_PAST_SPLIT", status = 400) {
  return Object.assign(new Error(message), { code, status });
}

async function readTarget(db, personId, lineItemId, lock = false) {
  const [[row]] = await db.query(
    `SELECT li.line_item_id, li.transaction_id, li.account_id, ${signedPostingAmount("li")} AS amount_units, ${signedPostingValue("li")} AS value_units, li.memo,
            li.reconciliation_state, a.account_currency_id, a.is_suspense, c.CurrencyAbbreviation, c.scale,
            t.TransactionState, t.TransactionDate, t.description, t.source_system, t.valuation_currency_id,
            EXISTS (SELECT 1 FROM accounting_invoices i WHERE i.ledger_transaction_id = t.transaction_id) AS has_invoice,
            EXISTS (SELECT 1 FROM accounting_invoice_payments p WHERE p.line_item_id = li.line_item_id) AS has_payment,
            EXISTS (SELECT 1 FROM line_item_evidence_links e WHERE e.line_item_id = li.line_item_id) AS has_statement_line,
            EXISTS (SELECT 1 FROM accounting_purchase_evidence_items e WHERE e.resulting_line_item_id = li.line_item_id) AS has_item_evidence
       FROM line_items li JOIN transactions t ON t.transaction_id = li.transaction_id
       JOIN accounts a ON a.account_id = li.account_id AND a.owner_person_id = t.owner_person_id
       JOIN currencies c ON c.currency_id = a.account_currency_id
       WHERE li.line_item_id = ? AND t.owner_person_id = ?${lock ? " FOR UPDATE" : ""}`, [lineItemId, personId],
  );
  if (!row) throw splitError("Suspense split not found.", "LINE_ITEM_NOT_FOUND", 404);
  if (row.TransactionState !== "posted" || !Number(row.is_suspense) || row.reconciliation_state === "reconciled"
    || row.source_system === invoicePostingSource || Number(row.has_invoice) || Number(row.has_payment)
    || Number(row.has_statement_line) || Number(row.has_item_evidence)) {
    throw splitError("Choose an unreconciled suspense split that can be reclassified.", "PAST_SPLIT_TARGET_UNAVAILABLE", 409);
  }
  const amount = BigInt(row.amount_units);
  if (String(row.account_currency_id) !== String(row.valuation_currency_id) || amount === 0n
    || (row.value_units != null && BigInt(row.value_units) !== amount)) {
    throw splitError("The suspense split needs a nonzero amount in the transaction value currency.", "PAST_SPLIT_CURRENCY_MISMATCH");
  }
  const target = {
    lineItemId: Number(row.line_item_id), transactionId: Number(row.transaction_id), accountId: Number(row.account_id),
    date: row.TransactionDate, description: row.description, memo: row.memo, amountUnits: amount.toString(),
    currencyId: Number(row.account_currency_id), currencyCode: row.CurrencyAbbreviation.trim(), scale: Number(row.scale),
  };
  const [anchors] = await db.query(
    `SELECT li.account_id, ${signedPostingAmount("li")} AS amount_units, a.AccountName
       FROM line_items li JOIN accounts a ON a.account_id = li.account_id
       WHERE li.transaction_id = ? AND a.owner_person_id = ? AND a.account_currency_id = ?
         AND a.AccountType IN ('asset', 'liability') AND a.is_suspense = 0 AND SIGN(${signedPostingAmount("li")}) = ?
       ORDER BY li.line_item_id${lock ? " FOR UPDATE" : ""}`,
    [target.transactionId, personId, target.currencyId, amount < 0n ? 1 : -1],
  );
  const exact = anchors.filter((anchor) => BigInt(anchor.amount_units) === -amount);
  const anchor = anchors.length === 1 ? anchors[0] : exact.length === 1 ? exact[0] : null;
  if (!anchor) throw splitError("A past split needs one identifiable bank or payment-account posting on the suspense transaction.",
    "PAST_SPLIT_FUNDING_ACCOUNT_REQUIRED");
  const funding = { accountId: Number(anchor.account_id), accountName: anchor.AccountName, amountUnits: String(anchor.amount_units) };
  return { ...target, funding, revision: revision([target, funding]) };
}

async function readPastSplits(db, personId, target, { text = "", transactionId = null } = {}) {
  const term = recurrenceMerchantSearchTerm(target.description ?? target.memo ?? "");
  const [rows] = await db.query(
    `WITH candidates AS (
       SELECT t.transaction_id, t.TransactionDate, t.description, ${signedPostingAmount("funding")} AS funding_amount_units,
              EXISTS (SELECT 1 FROM transactions_tags_join j JOIN tags tag ON tag.tag_id = j.tag_id
                WHERE j.tagged_transaction_id = t.transaction_id AND tag.owner_person_id = t.owner_person_id
                  AND tag.tag_key = ?) AS pinned,
              EXISTS (SELECT 1 FROM tags tag WHERE tag.owner_person_id = t.owner_person_id AND tag.tag_key = ?
                AND tag.recurrence_active = 1 AND tag.recurrence_template_transaction_id = t.transaction_id) AS recurrence_template
         FROM transactions t JOIN line_items funding ON funding.transaction_id = t.transaction_id AND funding.account_id = ?
         WHERE t.owner_person_id = ? AND t.TransactionState = 'posted' AND t.valuation_currency_id = ?
           AND (t.TransactionDate < ? OR (t.TransactionDate = ? AND t.transaction_id < ?))
           AND SIGN(${signedPostingAmount("funding")}) = ?
           AND NOT EXISTS (SELECT 1 FROM line_items sibling WHERE sibling.transaction_id = t.transaction_id
                 AND sibling.account_id = funding.account_id AND sibling.line_item_id <> funding.line_item_id)
           AND (? IS NULL OR t.transaction_id = ?)
           AND (? = '' OR LOCATE(LOWER(?), LOWER(t.description)) > 0 OR CAST(t.transaction_id AS CHAR) = ?)
         ORDER BY (? <> '' AND LOCATE(?, LOWER(t.description)) > 0) DESC,
           pinned DESC, recurrence_template DESC, (${signedPostingAmount("funding")} = ?) DESC, t.TransactionDate DESC, t.transaction_id DESC
         LIMIT 200
     )
     SELECT c.*, li.line_item_id, li.account_id, ${signedPostingAmount("li")} AS amount_units, ${signedPostingValue("li")} AS value_units, li.memo,
            a.AccountName, a.account_currency_id, a.is_suspense, a.is_placeholder, a.archived_at
       FROM candidates c JOIN line_items li ON li.transaction_id = c.transaction_id
       JOIN accounts a ON a.account_id = li.account_id AND a.owner_person_id = ?
       WHERE li.account_id <> ?
       ORDER BY c.TransactionDate DESC, c.transaction_id DESC, li.line_item_id`,
    [pinKey, recurrenceTagKey, target.funding.accountId, personId, target.currencyId, target.date, target.date, target.transactionId,
      BigInt(target.funding.amountUnits) < 0n ? -1 : 1, transactionId, transactionId, text, text, text.replace(/^#/, ""),
      term, term, target.funding.amountUnits, personId, target.funding.accountId],
  );
  const candidates = new Map();
  for (const row of rows) {
    const id = Number(row.transaction_id);
    if (!candidates.has(id)) candidates.set(id, {
      id, date: row.TransactionDate, description: row.description, fundingAmountUnits: String(row.funding_amount_units),
      pinned: Boolean(Number(row.pinned)), recurrenceTemplate: Boolean(Number(row.recurrence_template)), lines: [], eligible: true,
    });
    const candidate = candidates.get(id);
    const amount = BigInt(row.amount_units);
    if (Number(row.is_suspense) || Number(row.is_placeholder) || row.archived_at || Number(row.account_currency_id) !== target.currencyId
      || (row.value_units != null && BigInt(row.value_units) !== amount)) candidate.eligible = false;
    if (amount !== 0n) candidate.lines.push({ lineItemId: Number(row.line_item_id), accountId: Number(row.account_id),
      accountName: row.AccountName, amountUnits: amount.toString(), memo: row.memo });
  }
  const eligible = [...candidates.values()].filter((candidate) => candidate.eligible
    && candidate.lines.length > 0 && candidate.lines.length <= 100
    && candidate.lines.reduce((sum, line) => sum + BigInt(line.amountUnits), BigInt(candidate.fundingAmountUnits)) === 0n);
  const fundingPosting = (amountUnits) => ({ accountId: target.funding.accountId, amountUnits, valueUnits: amountUnits });
  const ranked = rankRecurrenceCandidates({
    description: target.description ?? target.memo, date: target.date, valuationCurrencyId: target.currencyId,
    lineItems: [fundingPosting(target.funding.amountUnits)],
  }, eligible.map((candidate) => ({
    ...candidate, valuationCurrencyId: target.currencyId,
    postings: [fundingPosting(candidate.fundingAmountUnits), ...candidate.lines.map((line) => ({ ...line, valueUnits: line.amountUnits }))],
  })));
  const rank = new Map(ranked.map(({ id }, index) => [id, index]));
  const sameAmount = (candidate) => candidate.fundingAmountUnits === target.funding.amountUnits;
  return eligible.filter((candidate) => transactionId != null || text || candidate.pinned || rank.has(candidate.id) || sameAmount(candidate))
    .sort((left, right) => Number(right.pinned) - Number(left.pinned)
      || Number(right.recurrenceTemplate) - Number(left.recurrenceTemplate)
      || Number(sameAmount(right)) - Number(sameAmount(left))
      || (rank.get(left.id) ?? 500) - (rank.get(right.id) ?? 500) || right.date.localeCompare(left.date) || right.id - left.id)
    .slice(0, 20).map(({ eligible: _eligible, ...candidate }) => ({
      ...candidate, revision: revision([candidate.id, candidate.date, candidate.description, candidate.fundingAmountUnits, candidate.lines]),
    }));
}

export async function listPastSuspenseSplits(pool, personId, rawLineItemId, rawText) {
  const text = rawText == null ? "" : rawText;
  if (typeof text !== "string" || text.length > 255) throw splitError("Enter up to 255 characters to find a past transaction.");
  const target = await readTarget(pool, personId, tagIdentifier(rawLineItemId, "Line item ID"));
  return { target, candidates: await readPastSplits(pool, personId, target, { text: text.trim() }) };
}

export async function pinPastSuspenseSplit({ pool, personId, rawLineItemId, rawTransactionId, pinned }) {
  const lineItemId = tagIdentifier(rawLineItemId, "Line item ID");
  const transactionId = tagIdentifier(rawTransactionId, "Source transaction ID");
  if (typeof pinned !== "boolean") throw splitError("Choose whether to pin this split.");
  return withPoolTransaction(pool, async (db) => {
    const target = await readTarget(db, personId, lineItemId, true);
    if (!(await readPastSplits(db, personId, target, { transactionId })).length) {
      throw splitError("This past split is no longer available.", "PAST_SPLIT_SOURCE_CHANGED", 409);
    }
    if (pinned) {
      const tagId = await findOrCreateTag(db, personId, pinKey, "Pinned split template");
      await db.query(`INSERT INTO transactions_tags_join (tagged_transaction_id, tag_id) VALUES (?, ?)
        ON DUPLICATE KEY UPDATE tag_id = VALUES(tag_id)`, [transactionId, tagId]);
    } else {
      await db.query(`DELETE j FROM transactions_tags_join j JOIN tags tag ON tag.tag_id = j.tag_id
        WHERE j.tagged_transaction_id = ? AND tag.owner_person_id = ? AND tag.tag_key = ?`, [transactionId, personId, pinKey]);
    }
    return { transactionId, pinned };
  });
}

export async function applyPastSuspenseSplit({ pool, personId, rawLineItemId, input }) {
  const lineItemId = tagIdentifier(rawLineItemId, "Line item ID");
  const parsed = splitInput.safeParse(input);
  if (!parsed.success) throw splitError("Choose a past transaction and enter valid nonzero replacement split amounts.");
  const { targetRevision, sourceTransactionId, sourceRevision, lines } = parsed.data;
  return withPoolTransaction(pool, async (db) => {
    const target = await readTarget(db, personId, lineItemId, true);
    if (target.revision !== targetRevision) {
      throw splitError("The suspense transaction changed. Reload the split preview.", "PAST_SPLIT_TARGET_CHANGED", 409);
    }
    const [source] = await readPastSplits(db, personId, target, { transactionId: sourceTransactionId });
    if (!source || source.revision !== sourceRevision) {
      throw splitError("The past transaction changed. Reload the split preview.", "PAST_SPLIT_SOURCE_CHANGED", 409);
    }
    const total = lines.reduce((sum, line) => sum + BigInt(line.amountUnits), 0n);
    if (total !== BigInt(target.amountUnits)) {
      throw splitError("The replacement splits must add up to the original suspense amount.", "PAST_SPLIT_UNBALANCED");
    }
    const ids = [...new Set(lines.map(({ accountId }) => accountId))].sort((left, right) => left - right);
    const [accounts] = await db.query(
      `SELECT account_id FROM accounts WHERE owner_person_id = ? AND account_currency_id = ?
         AND is_suspense = 0 AND is_placeholder = 0 AND archived_at IS NULL
         AND account_id IN (${ids.map(() => "?").join(", ")}) ORDER BY account_id FOR UPDATE`,
      [personId, target.currencyId, ...ids],
    );
    if (accounts.length !== ids.length || ids.includes(target.funding.accountId)) {
      throw splitError("Choose active split accounts in the suspense currency outside the original payment account.",
        "PAST_SPLIT_ACCOUNT_UNAVAILABLE");
    }
    const question = await currentQuestionStatus(db, personId, lineItemId);
    const [first, ...rest] = lines;
    await db.query(`UPDATE line_items SET account_id = ?, side = ?, amount_magnitude_units = ?, value_magnitude_units = ?, memo = ?
      WHERE line_item_id = ? AND transaction_id = ?`,
    [first.accountId, ...postingStorageUnits(first.amountUnits, first.amountUnits), first.memo || null, lineItemId, target.transactionId]);
    const lineItemIds = [lineItemId];
    for (const line of rest) {
      const [inserted] = await db.query(`INSERT INTO line_items (transaction_id, account_id, side, amount_magnitude_units, value_magnitude_units, memo)
        VALUES (?, ?, ?, ?, ?, ?)`, [target.transactionId, line.accountId, ...postingStorageUnits(line.amountUnits, line.amountUnits), line.memo || null]);
      lineItemIds.push(Number(inserted.insertId));
    }
    if (question === "open") {
      await markAccountingQuestionResolved(db, { personId, lineItemId, targetAccountId: ids.length === 1 ? ids[0] : null,
        resolution: `Replaced suspense posting using past transaction #${source.id}. Resulting posting IDs ${lineItemIds.join(", ")}.` });
    }
    await validateTransaction(db, target.transactionId, personId, { lock: true });
    await db.query("UPDATE transactions SET UpdatedAt = CURRENT_TIMESTAMP() WHERE transaction_id = ? AND owner_person_id = ?",
      [target.transactionId, personId]);
    return { transactionId: target.transactionId, lineItemIds, sourceTransactionId };
  });
}
