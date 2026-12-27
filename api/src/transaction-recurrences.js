import { addDays, recurrenceCadences, recurrenceDate, recurrenceDates, validRecurrenceDate } from "../../shared/recurrence-calendar.mjs";
import { getTransaction, listTransactionsPage } from "./accounting.js";
import { withPoolTransaction } from "./db.js";
import { rankRecurrenceCandidates, recurrenceMerchantSearchTerm } from "./recurrence-matching.js";
import { getTransactionTag, recurrenceScheduleSql, recurrenceTagKey, tagIdentifier } from "./transaction-tags.js";

function recurrenceError(message, status = 400, code = "INVALID_RECURRENCE") {
  return Object.assign(new Error(message), { status, code });
}

function requireDate(value, name) {
  if (!validRecurrenceDate(value) || value >= "9999-01-01") throw recurrenceError(`${name} must be a valid date.`);
  return value;
}

function seriesFromRow(row) {
  return {
    tagId: Number(row.tag_id), label: row.tag_value, cadence: row.recurrence_cadence, anchorDate: row.recurrence_anchor_date,
    templateTransactionId: row.recurrence_template_transaction_id == null ? null : Number(row.recurrence_template_transaction_id),
    active: Number(row.recurrence_active) === 1,
  };
}

async function readSeriesRows(pool, personId, tagId = null, lock = false) {
  const [rows] = await pool.query(
    `SELECT tag.tag_id, tag.tag_value, tag.recurrence_cadence, tag.recurrence_anchor_date,
            tag.recurrence_template_transaction_id, tag.recurrence_active
       FROM tags tag
      WHERE tag.owner_person_id = ? AND tag.tag_key = ? AND ${recurrenceScheduleSql}
        ${tagId == null ? "" : "AND tag.tag_id = ?"}
      ORDER BY tag.tag_value, tag.tag_id${lock ? " FOR UPDATE" : ""}`,
    tagId == null ? [personId, recurrenceTagKey] : [personId, recurrenceTagKey, tagId],
  );
  return rows.map(seriesFromRow);
}

async function requireSeries(pool, personId, tagId, lock = false) {
  const [series] = await readSeriesRows(pool, personId, tagId, lock);
  if (!series) throw recurrenceError("Recurrence series not found.", 404, "RECURRENCE_NOT_FOUND");
  return series;
}

async function readOccurrences(pool, personId, tagId = null) {
  const [rows] = await pool.query(
    `SELECT tag.tag_id, t.transaction_id, t.TransactionDate, t.description, t.TransactionState
       FROM tags tag
       JOIN transactions_tags_join assignment ON assignment.tag_id = tag.tag_id
       JOIN transactions t ON t.transaction_id = assignment.tagged_transaction_id AND t.owner_person_id = tag.owner_person_id
      WHERE tag.owner_person_id = ? AND tag.tag_key = ? AND ${recurrenceScheduleSql}
        ${tagId == null ? "" : "AND tag.tag_id = ?"}
      ORDER BY t.TransactionDate DESC, t.transaction_id DESC`,
    tagId == null ? [personId, recurrenceTagKey] : [personId, recurrenceTagKey, tagId],
  );
  return rows.map((row) => ({ tagId: Number(row.tag_id), id: Number(row.transaction_id),
    date: row.TransactionDate, description: row.description, state: row.TransactionState }));
}

export async function getRecurrence(pool, personId, rawTagId) {
  const tagId = tagIdentifier(rawTagId);
  const series = await requireSeries(pool, personId, tagId);
  return { series, occurrences: await readOccurrences(pool, personId, tagId) };
}

async function requireConvertibleTag(pool, personId, tagId, lock = false) {
  const tag = await getTransactionTag(pool, personId, tagId, { lock });
  if (tag.key !== "label") throw recurrenceError("Choose a regular tag to make recurring.", 409);
  const [splitTags] = await pool.query("SELECT tag_id FROM lineitems_tags_join WHERE tag_id = ? LIMIT 1", [tagId]);
  if (splitTags.length) {
    throw recurrenceError("This tag is used on splits. Remove those assignments or use a new tag for the recurring series.", 409);
  }
  const [accountTags] = await pool.query("SELECT tag_id FROM accounts_tags_join WHERE tag_id = ? LIMIT 1", [tagId]);
  if (accountTags.length) {
    throw recurrenceError("This tag groups accounts. Use a new tag for the recurring series.", 409);
  }
  return tag;
}

export async function previewTagRecurrence(pool, personId, rawTagId) {
  const tagId = tagIdentifier(rawTagId);
  const tag = await requireConvertibleTag(pool, personId, tagId);
  const { transactions, nextCursor } = await listTransactionsPage(pool, personId, { tagId, limit: 500 });
  if (nextCursor) throw recurrenceError("A recurring series can have up to 500 past transactions. Use a tag with fewer assignments.", 409);
  const [claimed] = await pool.query(
    `SELECT series.tagged_transaction_id FROM transactions_tags_join current_tag
       JOIN transactions_tags_join series ON series.tagged_transaction_id = current_tag.tagged_transaction_id
       JOIN tags tag ON tag.tag_id = series.tag_id
      WHERE current_tag.tag_id = ? AND tag.owner_person_id = ? AND tag.tag_key = ? AND ${recurrenceScheduleSql}`,
    [tagId, personId, recurrenceTagKey],
  );
  const claimedIds = new Set(claimed.map((row) => Number(row.tagged_transaction_id)));
  return { tag, transactions: transactions.map((entry) => ({ ...entry, alreadyRecurring: claimedIds.has(entry.id) })) };
}

export async function recurrenceCandidates(pool, personId, asOf, seedId, rawTagId) {
  const date = requireDate(asOf, "Today");
  const seed = tagIdentifier(seedId, "Source transaction ID");
  const tagId = rawTagId == null ? null : (await requireSeries(pool, personId, tagIdentifier(rawTagId))).tagId;
  const source = await getTransaction(pool, personId, seed);
  const searchTerm = recurrenceMerchantSearchTerm(source.description);
  const [rows] = await pool.query(
    `WITH eligible AS (
         SELECT t.transaction_id, t.TransactionDate, t.description
           FROM transactions t
          WHERE t.owner_person_id = ? AND t.TransactionState = 'posted'
            AND t.TransactionDate <= ? AND t.transaction_id <> ?
            AND NOT EXISTS (
              SELECT 1 FROM transactions_tags_join assignment
                JOIN tags tag ON tag.tag_id = assignment.tag_id AND tag.owner_person_id = t.owner_person_id
               WHERE assignment.tagged_transaction_id = t.transaction_id
                 AND tag.tag_key = ? AND ${recurrenceScheduleSql}
                 AND (? IS NULL OR assignment.tag_id <> ?))
       ), recent AS (
         SELECT transaction_id FROM eligible
          WHERE TransactionDate >= DATE_SUB(?, INTERVAL 5 YEAR)
          ORDER BY TransactionDate DESC, transaction_id DESC LIMIT 2500
       ), selected AS (
         SELECT transaction_id FROM recent
         UNION DISTINCT
         SELECT transaction_id FROM eligible WHERE ? <> '' AND LOCATE(?, LOWER(description)) > 0
       )
       SELECT t.transaction_id, t.TransactionDate, t.description, t.valuation_currency_id,
              line.account_id, line.amount_units, line.value_units, account.account_currency_id
         FROM selected
         JOIN transactions t ON t.transaction_id = selected.transaction_id
         JOIN line_items line ON line.transaction_id = t.transaction_id
         JOIN accounts account ON account.account_id = line.account_id
        ORDER BY t.TransactionDate DESC, t.transaction_id DESC, line.line_item_id`,
    [personId, date, seed, recurrenceTagKey, tagId, tagId, date, searchTerm, searchTerm],
  );
  const candidates = new Map();
  for (const row of rows) {
    const id = Number(row.transaction_id);
    if (!candidates.has(id)) candidates.set(id, {
      id, date: row.TransactionDate, description: row.description,
      valuationCurrencyId: Number(row.valuation_currency_id), postings: [],
    });
    candidates.get(id).postings.push({
      accountId: Number(row.account_id), amountUnits: String(row.amount_units),
      valueUnits: row.value_units == null
        ? (Number(row.account_currency_id) === Number(row.valuation_currency_id) ? String(row.amount_units) : null)
        : String(row.value_units),
    });
  }
  return rankRecurrenceCandidates(source, [...candidates.values()]);
}

export async function saveRecurrence({ pool, personId, tagId: rawTagId, sourceTagId: rawSourceTagId, label, cadence, anchorDate,
  asOf, templateTransactionId, transactionIds, reviewedTagTransactionIds }) {
  const tagId = rawTagId == null ? null : tagIdentifier(rawTagId);
  const sourceTagId = rawSourceTagId == null ? null : tagIdentifier(rawSourceTagId);
  if (tagId != null && sourceTagId != null) throw recurrenceError("Choose one tag for this series.");
  const name = typeof label === "string" ? label.trim() : "";
  if (!name || [...name].length > 80) throw recurrenceError("Enter a series name of 1 to 80 characters.");
  if (typeof cadence !== "string" || !Object.hasOwn(recurrenceCadences, cadence)) {
    throw recurrenceError("Choose a recurrence frequency.");
  }
  const anchor = requireDate(anchorDate, "The first expected date");
  const today = requireDate(asOf, "Today");
  if (!Array.isArray(transactionIds) || transactionIds.length === 0 || transactionIds.length > 500) {
    throw recurrenceError("Choose between 1 and 500 past transactions.");
  }
  const ids = [...new Set(transactionIds.map((id) => tagIdentifier(id, "Transaction ID")))].sort((a, b) => a - b);
  let reviewed;
  if (sourceTagId != null) {
    if (!Array.isArray(reviewedTagTransactionIds) || reviewedTagTransactionIds.length > 500) {
      throw recurrenceError("Review the existing tag assignments before confirming.");
    }
    reviewed = new Set(reviewedTagTransactionIds.map((id) => tagIdentifier(id, "Transaction ID")));
  }
  const template = tagIdentifier(templateTransactionId, "Template transaction ID");
  if (!ids.includes(template)) throw recurrenceError("Choose a template from the selected transactions.");
  const placeholders = ids.map(() => "?").join(", ");
  return withPoolTransaction(pool, async (connection) => {
    if (tagId != null) await requireSeries(connection, personId, tagId, true);
    const [transactions] = await connection.query(
      `SELECT transaction_id, TransactionDate, TransactionState FROM transactions
        WHERE owner_person_id = ? AND transaction_id IN (${placeholders}) ORDER BY transaction_id FOR UPDATE`,
      [personId, ...ids],
    );
    if (transactions.length !== ids.length || transactions.some((row) =>
      row.TransactionState !== "posted" || row.TransactionDate > today)) {
      throw recurrenceError("Choose posted transactions dated today or earlier in your ledger.");
    }
    if (tagId == null && transactions.some((row) => row.TransactionDate >= anchor)) {
      throw recurrenceError("The first expected date must follow the selected transactions.");
    }
    if (sourceTagId != null) {
      await requireConvertibleTag(connection, personId, sourceTagId, true);
      const [assignments] = await connection.query(
        "SELECT tagged_transaction_id FROM transactions_tags_join WHERE tag_id = ?", [sourceTagId],
      );
      if (assignments.length !== reviewed.size || assignments.some((row) => !reviewed.has(Number(row.tagged_transaction_id)))) {
        throw recurrenceError("The tag assignments changed. Reopen recurrence setup to review them.", 409);
      }
    }
    const [claimed] = await connection.query(
      `SELECT assignment.tagged_transaction_id FROM transactions_tags_join assignment
         JOIN tags tag ON tag.tag_id = assignment.tag_id
        WHERE assignment.tagged_transaction_id IN (${placeholders})
          AND tag.owner_person_id = ? AND tag.tag_key = ? AND ${recurrenceScheduleSql}
          AND (? IS NULL OR assignment.tag_id <> ?) LIMIT 1`, [...ids, personId, recurrenceTagKey, tagId, tagId],
    );
    if (claimed.length) throw recurrenceError("A selected transaction already belongs to another recurrence series.", 409);
    try {
      let id = tagId ?? sourceTagId;
      if (id != null) {
        const configureSeries = sourceTagId == null ? "" : ", tag_key = ?, recurrence_active = 1";
        const typeParams = sourceTagId == null ? [] : [recurrenceTagKey];
        await connection.query(
          `UPDATE tags
              SET tag_value = ?, recurrence_cadence = ?, recurrence_anchor_date = ?, recurrence_template_transaction_id = ?${configureSeries}
            WHERE tag_id = ? AND owner_person_id = ?`,
          [name, cadence, anchor, template, ...typeParams, id, personId],
        );
        await connection.query(
          `DELETE FROM transactions_tags_join WHERE tag_id = ? AND tagged_transaction_id NOT IN (${placeholders})`,
          [id, ...ids],
        );
      } else {
        const [result] = await connection.query(
          `INSERT INTO tags (owner_person_id, tag_key, tag_value, recurrence_cadence,
                             recurrence_anchor_date, recurrence_template_transaction_id, recurrence_active)
           VALUES (?, ?, ?, ?, ?, ?, 1)`,
          [personId, recurrenceTagKey, name, cadence, anchor, template],
        );
        id = Number(result.insertId);
      }
      await connection.query(
        `INSERT INTO transactions_tags_join (tag_id, tagged_transaction_id) VALUES ${ids.map(() => "(?, ?)").join(", ")}
         ON DUPLICATE KEY UPDATE tag_id = VALUES(tag_id)`, ids.flatMap((transactionId) => [id, transactionId]),
      );
      return { tagId: id };
    } catch (error) {
      if (error?.code === "ER_DUP_ENTRY") throw recurrenceError("A recurrence series already has this name.", 409);
      throw error;
    }
  });
}

export async function setRecurrenceActive(pool, personId, rawTagId, active) {
  const tagId = tagIdentifier(rawTagId);
  if (typeof active !== "boolean") throw recurrenceError("Choose whether the series is active.");
  return withPoolTransaction(pool, async (connection) => {
    await requireSeries(connection, personId, tagId, true);
    await connection.query("UPDATE tags SET recurrence_active = ? WHERE tag_id = ? AND owner_person_id = ?", [active, tagId, personId]);
    return { tagId, active };
  });
}

function expectedDates(rule, lastConfirmed, through) {
  if (!rule.active || !lastConfirmed) return [];
  const nextFromHistory = recurrenceDate(lastConfirmed, rule.cadence, 1);
  // Older setup could advance the saved date by whole cycles past the first expected payment.
  const savedDateIsLaterCycle = nextFromHistory < rule.anchorDate
    && recurrenceDates(nextFromHistory, rule.cadence, rule.anchorDate, rule.anchorDate).length > 0;
  const anchor = savedDateIsLaterCycle ? nextFromHistory : rule.anchorDate;
  return recurrenceDates(anchor, rule.cadence, addDays(lastConfirmed, 1), through);
}

export async function dismissRecurrenceProjection(pool, personId, rawTagId, rawDate, rawAsOf) {
  const tagId = tagIdentifier(rawTagId);
  const date = requireDate(rawDate, "Expected date");
  const asOf = requireDate(rawAsOf, "Forecast date");
  if (date >= asOf) throw recurrenceError("Only overdue projections can be dismissed.");
  return withPoolTransaction(pool, async (connection) => {
    const rule = await requireSeries(connection, personId, tagId, true);
    const history = await readOccurrences(connection, personId, tagId);
    const lastConfirmed = history.find(({ state }) => state === "posted")?.date;
    if (expectedDates(rule, lastConfirmed, date).includes(date)) {
      await connection.query(
        `INSERT INTO recurrence_projection_dismissals (tag_id, expected_date) VALUES (?, ?)
         ON DUPLICATE KEY UPDATE expected_date = VALUES(expected_date)`, [tagId, date],
      );
    }
    return { tagId, date };
  });
}

export async function forecastRecurrences(pool, personId, start, range) {
  const asOf = requireDate(start, "Forecast date");
  const days = Number(range ?? 30);
  if (![30, 90, 365].includes(days)) throw recurrenceError("Choose a forecast of 30, 90, or 365 days.");
  const through = addDays(asOf, days - 1);
  const [series, occurrences, [dismissals]] = await Promise.all([
    readSeriesRows(pool, personId),
    readOccurrences(pool, personId),
    pool.query(
      `SELECT d.tag_id, d.expected_date FROM recurrence_projection_dismissals d
         JOIN tags tag ON tag.tag_id = d.tag_id WHERE tag.owner_person_id = ?`, [personId],
    ),
  ]);
  const dismissed = new Set(dismissals.map(({ tag_id, expected_date }) => `${tag_id}:${expected_date}`));
  const historyByTag = new Map();
  for (const occurrence of occurrences) {
    if (occurrence.state !== "posted") continue;
    if (!historyByTag.has(occurrence.tagId)) historyByTag.set(occurrence.tagId, []);
    historyByTag.get(occurrence.tagId).push(occurrence);
  }
  const projected = await Promise.all(series.map(async (rule) => {
    const history = historyByTag.get(rule.tagId) ?? [];
    const template = history.find((occurrence) => occurrence.id === rule.templateTransactionId) ?? history[0];
    if (!template) return [];
    const dates = expectedDates(rule, history[0].date, through).filter((date) => !dismissed.has(`${rule.tagId}:${date}`));
    if (dates.length === 0) return [];
    try {
      const { description, lineItems, state } = await getTransaction(pool, personId, template.id);
      if (state !== "posted" || !lineItems.length) return [];
      const transaction = { description,
        lineItems: lineItems.map(({ id, accountId, accountName, amountUnits, memo, currencyCode, scale }) =>
          ({ id, accountId, accountName, amountUnits, memo, currencyCode, scale })) };
      return dates.map((date) => ({ tagId: rule.tagId, date, overdue: date < asOf, transaction }));
    } catch (error) {
      if (error?.code === "TRANSACTION_NOT_FOUND") return [];
      throw error;
    }
  }));
  return { series, through, projected: projected.flat().sort((a, b) => a.date.localeCompare(b.date) || a.tagId - b.tagId) };
}
