import { postingStorageUnits, signedPostingAmount, signedPostingValue } from "./posting-units.js";
import { withPoolTransaction } from "./db.js";
import { findActivePurchaseEvidenceSelections } from "./purchase-evidence-jobs.js";
import { getTransaction, validateTransaction } from "./accounting.js";
import { accountingQuestionTagKeys } from "./accounting-questions.js";
import { valueAtReferenceRate } from "./reference-valuation.js";

export const SUSPENSE_TRANSFER_MAX_DATE_GAP_DAYS = 3;
const LINE_MEMO_MAX_LENGTH = 16000;

function mergeError(message, code, details = undefined, status = 400) {
  return Object.assign(new Error(message), { message, code, details, status });
}

function positiveId(value, label) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw mergeError(`${label} is invalid.`,
    "INVALID_SUSPENSE_TRANSFER_MERGE");
  return id;
}

function calendarDayNumber(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(String(value).slice(0, 10));
  if (!match) throw mergeError("A transfer transaction has an invalid accounting date.",
    "INVALID_SUSPENSE_TRANSFER_DATE", undefined, 409);
  return Math.floor(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / 86400000);
}

function appendAbsorbedHeaderToMemo(memo, description) {
  const existingMemo = memo == null ? "" : String(memo);
  const absorbedHeader = description == null ? "" : String(description);
  if (!absorbedHeader.trim() || existingMemo === absorbedHeader
    || existingMemo.endsWith(`\n${absorbedHeader}`)) return existingMemo || null;
  const mergedMemo = existingMemo ? `${existingMemo}\n${absorbedHeader}` : absorbedHeader;
  if (mergedMemo.length > LINE_MEMO_MAX_LENGTH) throw mergeError(
    "The absorbed transaction header cannot fit in the statement posting memo.",
    "SUSPENSE_TRANSFER_MEMO_TOO_LONG", { maximumLength: LINE_MEMO_MAX_LENGTH }, 409);
  return mergedMemo;
}

function exactValue(numerator, denominator) {
  if (denominator === 0n || numerator % denominator !== 0n) {
    throw mergeError("The exchange values cannot be combined exactly at the ledger's precision.",
      "SUSPENSE_TRANSFER_VALUE_MISMATCH", undefined, 409);
  }
  const value = numerator / denominator;
  if (value < -(2n ** 63n) || value >= 2n ** 63n) {
    throw mergeError("An exchange value is outside the ledger's supported range.",
      "SUSPENSE_TRANSFER_VALUE_MISMATCH", undefined, 409);
  }
  return value;
}

function planTransferValuation(sides, rates, suspenseCurrencyId, keepResidual) {
  const [retained, absorbed] = sides;
  const valuationId = (side) => Number(side.selected.valuation_currency_id);
  const isNativeSuspenseSide = (side) => valuationId(side) === suspenseCurrencyId
    && side.lines.every((line) => Number(line.account_currency_id) === suspenseCurrencyId);
  // A cash-only import can take the exchange side's basis while retaining its chosen header.
  const basis = valuationId(retained) !== valuationId(absorbed) && isNativeSuspenseSide(retained)
    ? absorbed : retained;
  const valuationCurrencyId = valuationId(basis);
  const values = new Map();
  const ratesToMove = [];
  const ratesByCurrency = new Map();

  for (const side of sides) {
    const currencyId = valuationId(side);
    const sideRates = rates.filter((rate) => Number(rate.transaction_id) === Number(side.selected.transaction_id));
    if (currencyId !== valuationCurrencyId && (!isNativeSuspenseSide(side) || sideRates.length)) {
      throw mergeError("The merge requires a common valuation currency or one side posted entirely in the suspense currency.",
        "SUSPENSE_TRANSFER_UNSUPPORTED_TRANSACTION", undefined, 409);
    }
    const sourceRatesByCurrency = new Map();
    for (const rate of sideRates) {
      const fromCurrencyId = Number(rate.from_currency_id);
      const fromUnits = BigInt(rate.from_units);
      const toUnits = BigInt(rate.to_units);
      if (rate.xrate_type !== "transaction" || Number(rate.to_currency_id) !== valuationCurrencyId
        || fromCurrencyId === valuationCurrencyId || fromUnits <= 0n || toUnits <= 0n) {
        throw mergeError("The selected transactions have an attached rate that cannot be carried into the transfer.",
          "SUSPENSE_TRANSFER_UNSUPPORTED_TRANSACTION", undefined, 409);
      }
      sourceRatesByCurrency.set(fromCurrencyId, rate);
      const existing = ratesByCurrency.get(fromCurrencyId);
      if (existing && BigInt(existing.from_units) * toUnits !== fromUnits * BigInt(existing.to_units)) {
        throw mergeError("The selected transactions have conflicting exchange rates for the same currency.",
          "SUSPENSE_TRANSFER_VALUE_MISMATCH", undefined, 409);
      }
      if (!existing) {
        ratesByCurrency.set(fromCurrencyId, rate);
        if (side === absorbed) ratesToMove.push(rate.xrate_id);
      }
    }

    const usesStoredValues = side.lines.every((line) => line.value_units != null);
    for (const line of side.lines) {
      const amount = BigInt(line.amount_units);
      const lineCurrencyId = Number(line.account_currency_id);
      let value = amount;
      if (usesStoredValues) {
        value = BigInt(line.value_units);
      } else if (lineCurrencyId !== currencyId) {
        const rate = sourceRatesByCurrency.get(lineCurrencyId);
        if (!rate) throw mergeError("A posting is missing its exchange value and transaction rate.",
          "SUSPENSE_TRANSFER_VALUE_MISMATCH", undefined, 409);
        value = exactValue(amount * BigInt(rate.to_units), BigInt(rate.from_units));
      }
      values.set(Number(line.line_item_id), value);
    }
  }

  for (const side of sides) {
    if (valuationId(side) === valuationCurrencyId) continue;
    const basisValue = values.get(Number(basis.selected.line_item_id));
    const basisAmount = BigInt(basis.selected.amount_units);
    if (basisValue === 0n || (basisValue < 0n) !== (basisAmount < 0n)) {
      throw mergeError("The matching suspense line does not have a usable exchange value.",
        "SUSPENSE_TRANSFER_VALUE_MISMATCH", undefined, 409);
    }
    if (keepResidual) {
      const selectedLineId = Number(side.selected.line_item_id);
      const selection = {
        direct: true,
        rate: { from_units: basisAmount < 0n ? -basisAmount : basisAmount, to_units: basisValue < 0n ? -basisValue : basisValue },
      };
      let counterpartTotal = 0n;
      for (const line of side.lines) {
        const lineId = Number(line.line_item_id);
        if (lineId === selectedLineId) continue;
        const value = BigInt(valueAtReferenceRate(values.get(lineId), selection));
        values.set(lineId, value);
        counterpartTotal += value;
      }
      // The suspense line also absorbs any rounding from valuing this side's native postings.
      values.set(selectedLineId, -counterpartTotal);
      continue;
    }
    for (const line of side.lines) {
      const lineId = Number(line.line_item_id);
      values.set(lineId, exactValue(values.get(lineId) * basisValue, basisAmount));
    }
  }

  return { valuationCurrencyId, valuationCurrencyCode: basis.selected.valuation_currency_code.trim(), values, ratesToMove };
}

export async function mergeSuspenseTransferPair({
  pool, personId, lineItemIds, retainedTransactionId, reviewedSuspenseLines,
}) {
  if (!Array.isArray(lineItemIds) || lineItemIds.length !== 2) throw mergeError(
    "Choose exactly two opposite suspense questions to merge.", "INVALID_SUSPENSE_TRANSFER_MERGE");
  const ids = [...new Set(lineItemIds.map((id) => positiveId(id, "Suspense line item ID")))];
  if (ids.length !== 2) throw mergeError("Choose two different suspense questions.",
    "INVALID_SUSPENSE_TRANSFER_MERGE");
  const retainedId = positiveId(retainedTransactionId, "Retained transaction ID");
  const ownerId = positiveId(personId, "Owner ID");
  const manuallyReviewed = reviewedSuspenseLines !== undefined;
  if (manuallyReviewed && (!Array.isArray(reviewedSuspenseLines)
    || reviewedSuspenseLines.length !== 2 || ids.some((id) =>
      !reviewedSuspenseLines.some((line) => line?.lineItemId === id
        && typeof line.amountUnits === "string" && /^-?\d+$/u.test(line.amountUnits)
        && typeof line.date === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(line.date))))) {
    throw mergeError("Review both selected suspense lines before merging.", "INVALID_SUSPENSE_TRANSFER_MERGE");
  }

  const result = await withPoolTransaction(pool, async (connection) => {
    const placeholders = ids.map(() => "?").join(", ");
    const [selected] = await connection.query(
      `SELECT li.line_item_id, li.transaction_id, ${signedPostingAmount("li")} AS amount_units, li.account_id,
              li.reconciliation_state, a.account_currency_id, a.is_suspense,
              t.TransactionDate, t.description, t.valuation_currency_id, c.CurrencyAbbreviation AS valuation_currency_code,
              t.TransactionState,
              t.reversal_of_transaction_id, t.source_system, t.source_id, t.source_fingerprint,
              EXISTS (SELECT 1 FROM line_item_evidence_links e WHERE e.line_item_id = li.line_item_id
                AND e.evidence_role = 'purchase_breakdown') AS has_purchase_breakdown,
              EXISTS (SELECT 1 FROM accounting_invoices i WHERE i.ledger_transaction_id = t.transaction_id) AS has_invoice,
              EXISTS (SELECT 1 FROM accounting_invoice_payments p
                JOIN line_items payment_line ON payment_line.line_item_id = p.line_item_id
                WHERE payment_line.transaction_id = t.transaction_id) AS has_invoice_payment,
              EXISTS (
                SELECT 1 FROM lineitems_tags_join tagged
                JOIN tags tag ON tag.tag_id = tagged.tag_id
                WHERE tagged.tagged_line_item_id = li.line_item_id AND tag.owner_person_id = ?
                  AND tag.tag_key = ? AND tag.tag_value = 'open') AS is_open
         FROM line_items li
         JOIN transactions t ON t.transaction_id = li.transaction_id
         JOIN accounts a ON a.account_id = li.account_id
         JOIN currencies c ON c.currency_id = t.valuation_currency_id
        WHERE t.owner_person_id = ? AND li.line_item_id IN (${placeholders})
        ORDER BY li.line_item_id FOR UPDATE`,
      [ownerId, accountingQuestionTagKeys.status, ownerId, ...ids],
    );
    if (selected.length !== 2) throw mergeError("Both suspense questions must still exist.",
      "SUSPENSE_TRANSFER_PAIR_NOT_FOUND", undefined, 404);
    if (selected.some((line) => line.TransactionState !== "posted" || !Boolean(line.is_open)
      || !Boolean(line.is_suspense))) throw mergeError(
      "Both lines must still be open questions in a designated suspense account.",
      "SUSPENSE_TRANSFER_PAIR_NOT_OPEN", undefined, 409);
    if (Number(selected[0].account_id) !== Number(selected[1].account_id)
      || Number(selected[0].account_currency_id) !== Number(selected[1].account_currency_id)) {
      throw mergeError("Both lines must use the same designated suspense account and currency.",
        "SUSPENSE_TRANSFER_SCOPE_MISMATCH");
    }
    if (manuallyReviewed && selected.some((line) => {
      const reviewed = reviewedSuspenseLines.find((item) => item.lineItemId === Number(line.line_item_id));
      return reviewed.amountUnits !== String(line.amount_units) || reviewed.date !== String(line.TransactionDate).slice(0, 10);
    })) throw mergeError("A selected line changed. Refresh the register and review the pair again.",
      "SUSPENSE_TRANSFER_REVIEW_CHANGED", undefined, 409);
    const [firstAmount, secondAmount] = selected.map((line) => BigInt(line.amount_units));
    const residualAmount = firstAmount + secondAmount;
    if (Number(selected[0].transaction_id) === Number(selected[1].transaction_id)
      || firstAmount === 0n || secondAmount === 0n || (firstAmount < 0n) === (secondAmount < 0n)
      || (!manuallyReviewed && residualAmount !== 0n)) {
      throw mergeError(manuallyReviewed ? "Choose suspense lines from two different transactions with opposite signs."
        : "The two suspense lines must come from different transactions with exact opposite amounts.",
        "SUSPENSE_TRANSFER_AMOUNT_MISMATCH");
    }
    if (manuallyReviewed && selected.some((line) => line.reconciliation_state === "reconciled")) {
      throw mergeError("A reconciled suspense line cannot be merged.", "RECONCILED_LINE_IMMUTABLE", undefined, 409);
    }
    const gapDays = Math.abs(calendarDayNumber(selected[0].TransactionDate)
      - calendarDayNumber(selected[1].TransactionDate));
    if (gapDays > SUSPENSE_TRANSFER_MAX_DATE_GAP_DAYS) throw mergeError(
      `The transaction dates must be within ${SUSPENSE_TRANSFER_MAX_DATE_GAP_DAYS} calendar days.`,
      "SUSPENSE_TRANSFER_DATE_GAP", { gapDays, maximumDays: SUSPENSE_TRANSFER_MAX_DATE_GAP_DAYS });
    const transactionIds = selected.map((line) => Number(line.transaction_id));
    if (!transactionIds.includes(retainedId)) throw mergeError(
      "The retained transaction must be one of the selected pair.", "INVALID_SUSPENSE_TRANSFER_RETAINED_TRANSACTION");
    if (selected.some((line) => Number(line.has_invoice) || Number(line.has_invoice_payment))) throw mergeError(
      "An invoice posting cannot be merged as a transfer.", "INVOICE_POSTING_LOCKED", undefined, 409);
    if (selected.some((line) => line.reversal_of_transaction_id != null)) throw mergeError(
      "A reversal transaction cannot be merged as a transfer.",
      "SUSPENSE_TRANSFER_UNSUPPORTED_TRANSACTION");

    const evidenceJobs = await findActivePurchaseEvidenceSelections(
      connection, ownerId, Number(selected[0].account_id), ids);
    if (evidenceJobs.length || selected.some((line) => Number(line.has_purchase_breakdown))) throw mergeError(
      "A selected line belongs to a purchase-evidence workflow and cannot be merged as a transfer.",
      "SUSPENSE_TRANSFER_PURCHASE_EVIDENCE_CONFLICT", {
        purchaseEvidenceJobIds: [...new Set(evidenceJobs.map((row) => row.jobId))],
      }, 409);

    const txPlaceholders = transactionIds.map(() => "?").join(", ");
    const [lines] = await connection.query(
      `SELECT li.line_item_id, li.transaction_id, li.account_id, ${signedPostingAmount("li")} AS amount_units, ${signedPostingValue("li")} AS value_units, li.memo,
              li.reconciliation_state,
              a.account_currency_id, a.AccountName, a.is_suspense
         FROM line_items li
         JOIN accounts a ON a.account_id = li.account_id
        WHERE li.transaction_id IN (${txPlaceholders})
        ORDER BY li.transaction_id, li.line_item_id FOR UPDATE`,
      transactionIds,
    );
    const byTransaction = new Map(transactionIds.map((id) => [id, []]));
    for (const line of lines) byTransaction.get(Number(line.transaction_id))?.push(line);
    const [rates] = await connection.query(
      `SELECT xrate_id, transaction_id, xrate_type, from_units, from_currency_id, to_units, to_currency_id
         FROM xrates WHERE owner_person_id = ? AND transaction_id IN (${txPlaceholders})
         ORDER BY xrate_id FOR UPDATE`,
      [ownerId, ...transactionIds],
    );
    const [externalReversals] = await connection.query(
      `SELECT transaction_id FROM transactions WHERE owner_person_id = ?
        AND reversal_of_transaction_id IN (${txPlaceholders}) LIMIT 1 FOR UPDATE`,
      [ownerId, ...transactionIds],
    );
    if (externalReversals.length) throw mergeError("A reversal transaction depends on one selected transaction.",
      "SUSPENSE_TRANSFER_UNSUPPORTED_TRANSACTION", undefined, 409);

    const retainedSelected = selected.find((line) => Number(line.transaction_id) === retainedId);
    const absorbedSelected = selected.find((line) => Number(line.transaction_id) !== retainedId);
    const absorbedId = Number(absorbedSelected.transaction_id);
    const remainingLines = (transactionId) => byTransaction.get(transactionId)
      .filter((line) => !ids.includes(Number(line.line_item_id)));
    const retainedLines = remainingLines(retainedId);
    const absorbedLines = remainingLines(absorbedId);
    const retainedAccounts = new Set(retainedLines.filter((line) => !Number(line.is_suspense))
      .map((line) => Number(line.account_id)));
    const absorbedAccounts = absorbedLines.filter((line) => !Number(line.is_suspense));
    if (!retainedAccounts.size || !absorbedAccounts.length
      || absorbedAccounts.some((line) => retainedAccounts.has(Number(line.account_id)))) {
      throw mergeError("The transfer sides must post to different accounts outside suspense.",
        "SUSPENSE_TRANSFER_COUNTERPART_MISMATCH");
    }
    const retainedOther = retainedLines.find((line) => !Number(line.is_suspense));
    const absorbedOther = absorbedAccounts[0];
    const { valuationCurrencyId, valuationCurrencyCode, values, ratesToMove } = planTransferValuation([
      { selected: retainedSelected, lines: byTransaction.get(retainedId) },
      { selected: absorbedSelected, lines: byTransaction.get(absorbedId) },
    ], rates, Number(retainedSelected.account_currency_id), residualAmount !== 0n);
    const residualValue = values.get(Number(retainedSelected.line_item_id)) + values.get(Number(absorbedSelected.line_item_id));
    if (residualAmount === 0n && residualValue !== 0n) throw mergeError(
      "The cancelling suspense lines must also balance in the merged transaction's valuation currency.",
      "SUSPENSE_TRANSFER_VALUE_MISMATCH", undefined, 409);
    if (manuallyReviewed && [
      { selectedLine: retainedSelected, postings: retainedLines },
      { selectedLine: absorbedSelected, postings: absorbedLines },
    ].some(({ selectedLine, postings }) => postings.some((line) => line.reconciliation_state === "reconciled")
      && (String(selectedLine.TransactionDate) !== String(retainedSelected.TransactionDate)
        || Number(selectedLine.valuation_currency_id) !== valuationCurrencyId))) {
      throw mergeError("The chosen header would change the date or valuation currency of a reconciled posting.",
        "RECONCILED_LINE_IMMUTABLE", undefined, 409);
    }
    const residualPosting = residualAmount === 0n ? null : postingStorageUnits(residualAmount, residualValue);

    await connection.query(
      `INSERT INTO accounting_transaction_merges
        (owner_person_id, retained_transaction_id, absorbed_transaction_id,
         retained_suspense_line_item_id, absorbed_suspense_line_item_id,
         absorbed_transaction_date, absorbed_description, absorbed_valuation_currency_id,
         absorbed_source_system, absorbed_source_id, absorbed_source_fingerprint)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [ownerId, retainedId, absorbedId, Number(retainedSelected.line_item_id),
        Number(absorbedSelected.line_item_id), String(absorbedSelected.TransactionDate).slice(0, 10),
        absorbedSelected.description, Number(absorbedSelected.valuation_currency_id),
        absorbedSelected.source_system, absorbedSelected.source_id, absorbedSelected.source_fingerprint],
    );
    await connection.query(
      "UPDATE accounting_transaction_merges SET retained_transaction_id = ? WHERE retained_transaction_id = ? AND owner_person_id = ?",
      [retainedId, absorbedId, ownerId],
    );
    await connection.query(
      "UPDATE accounting_transaction_import_items SET ledger_transaction_id = ? WHERE ledger_transaction_id = ?",
      [retainedId, absorbedId],
    );
    await connection.query(
      `INSERT INTO transactions_tags_join (tagged_transaction_id, tag_id)
       SELECT ?, assignment.tag_id FROM transactions_tags_join assignment
         JOIN tags tag ON tag.tag_id = assignment.tag_id
        WHERE assignment.tagged_transaction_id = ? AND tag.owner_person_id = ?
       ON DUPLICATE KEY UPDATE tagged_transaction_id = VALUES(tagged_transaction_id)`,
      [retainedId, absorbedId, ownerId],
    );
    for (const line of retainedLines) {
      const lineId = Number(line.line_item_id);
      const value = values.get(lineId).toString();
      if (line.value_units == null || String(line.value_units) !== value) {
        const [side, , magnitude] = postingStorageUnits(line.amount_units, value);
        await connection.query("UPDATE line_items SET side = ?, value_magnitude_units = ? WHERE line_item_id = ?",
          [side, magnitude, lineId]);
      }
    }
    for (const line of absorbedLines) {
      const lineId = Number(line.line_item_id);
      const memo = line === absorbedOther ? appendAbsorbedHeaderToMemo(line.memo, absorbedSelected.description) : line.memo;
      const [side, , magnitude] = postingStorageUnits(line.amount_units, values.get(lineId));
      await connection.query("UPDATE line_items SET transaction_id = ?, memo = ?, side = ?, value_magnitude_units = ? WHERE line_item_id = ?",
        [retainedId, memo, side, magnitude, lineId]);
    }
    if (ratesToMove.length) {
      await connection.query("UPDATE xrates SET transaction_id = ? WHERE owner_person_id = ? AND xrate_id IN (?)",
        [retainedId, ownerId, ratesToMove]);
    }
    if (residualPosting) {
      // Keep this line's open question and its identity so the difference can be classified later.
      await connection.query(
        "UPDATE line_items SET side = ?, amount_magnitude_units = ?, value_magnitude_units = ? WHERE line_item_id = ?",
        [...residualPosting, Number(retainedSelected.line_item_id)],
      );
      await connection.query("DELETE FROM line_items WHERE line_item_id = ?", [Number(absorbedSelected.line_item_id)]);
    } else {
      await connection.query(`DELETE FROM line_items WHERE line_item_id IN (${placeholders})`, ids);
    }
    await connection.query("DELETE FROM transactions WHERE transaction_id = ? AND owner_person_id = ?",
      [absorbedId, ownerId]);
    await connection.query(
      "UPDATE transactions SET valuation_currency_id = ?, UpdatedAt = CURRENT_TIMESTAMP() WHERE transaction_id = ? AND owner_person_id = ?",
      [valuationCurrencyId, retainedId, ownerId],
    );
    await validateTransaction(connection, retainedId, ownerId, { lock: true });
    return {
      retainedTransactionId: retainedId,
      absorbedTransactionId: absorbedId,
      retainedDate: String(retainedSelected.TransactionDate).slice(0, 10),
      absorbedDate: String(absorbedSelected.TransactionDate).slice(0, 10),
      dateGapDays: gapDays,
      amountUnits: String(retainedSelected.amount_units),
      valuationCurrencyCode,
      movedLineItemId: Number(absorbedOther.line_item_id),
      movedLineItemIds: absorbedLines.map((line) => Number(line.line_item_id)),
      retainedAccountId: Number(retainedOther.account_id),
      retainedAccountName: String(retainedOther.AccountName),
      absorbedAccountId: Number(absorbedOther.account_id),
      absorbedAccountName: String(absorbedOther.AccountName),
      ...(manuallyReviewed ? { residualAmountUnits: residualAmount.toString() } : {}),
    };
  });
  return { ...result, transaction: await getTransaction(pool, ownerId, result.retainedTransactionId) };
}
