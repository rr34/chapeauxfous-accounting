import { findOrCreateTag } from "./accounting.js";
import { withPoolTransaction } from "./db.js";

const editableTag = "tag.tag_key NOT LIKE 'accounting.question.%' AND tag.tag_key NOT LIKE 'accounting.invoice.work_%'";
export const recurrenceTagKey = "accounting.recurrence";
export const recurrenceScheduleSql = "tag.recurrence_cadence IS NOT NULL AND tag.recurrence_anchor_date IS NOT NULL";
const recurrenceSeriesTag = `(tag.tag_key <> '${recurrenceTagKey}' OR (${recurrenceScheduleSql}))`;

function tagError(message, status = 400, code = "INVALID_TRANSACTION_TAG") {
  return Object.assign(new Error(message), { status, code });
}

export function tagIdentifier(value, label = "Tag ID") {
  if ((typeof value !== "number" && typeof value !== "string")
    || !/^\d+$/u.test(String(value)) || !Number.isSafeInteger(Number(value)) || Number(value) < 1) {
    throw tagError(`${label} must be a positive integer.`);
  }
  return Number(value);
}

function mapTag(row) {
  return { id: Number(row.tag_id), key: row.tag_key, value: row.tag_value };
}

export async function listTransactionTagCatalog(pool, personId) {
  const [rows] = await pool.query(
    `SELECT tag.tag_id, tag.tag_key, tag.tag_value FROM tags tag
      WHERE tag.owner_person_id = ? AND ${editableTag} AND ${recurrenceSeriesTag}
      ORDER BY tag.tag_value, tag.tag_key, tag.tag_id`, [personId],
  );
  return rows.map(mapTag);
}

export async function getTransactionTag(pool, personId, tagId, { lock = false } = {}) {
  const [rows] = await pool.query(
    `SELECT tag.tag_id, tag.tag_key, tag.tag_value FROM tags tag
      WHERE tag.tag_id = ? AND tag.owner_person_id = ? AND ${editableTag} AND ${recurrenceSeriesTag}${lock ? " FOR UPDATE" : ""}`,
    [tagId, personId],
  );
  if (!rows.length) throw tagError("Tag not found.", 404, "TAG_NOT_FOUND");
  return mapTag(rows[0]);
}

export async function readTransactionTags(pool, personId, transactionId) {
  const [rows] = await pool.query(
    `SELECT tag.tag_id, tag.tag_key, tag.tag_value, NULL AS line_item_id
       FROM transactions_tags_join assignment JOIN tags tag ON tag.tag_id = assignment.tag_id
       JOIN transactions t ON t.transaction_id = assignment.tagged_transaction_id
      WHERE t.transaction_id = ? AND t.owner_person_id = ? AND tag.owner_person_id = t.owner_person_id
        AND ${editableTag} AND ${recurrenceSeriesTag}
      UNION ALL
     SELECT tag.tag_id, tag.tag_key, tag.tag_value, line.line_item_id
       FROM lineitems_tags_join assignment JOIN tags tag ON tag.tag_id = assignment.tag_id
       JOIN line_items line ON line.line_item_id = assignment.tagged_line_item_id
       JOIN transactions t ON t.transaction_id = line.transaction_id
      WHERE t.transaction_id = ? AND t.owner_person_id = ? AND tag.owner_person_id = t.owner_person_id AND ${editableTag}
        AND tag.tag_key <> '${recurrenceTagKey}'
      ORDER BY tag_value, tag_key, tag_id`, [transactionId, personId, transactionId, personId],
  );
  return rows.map((row) => ({ ...mapTag(row), lineItemId: row.line_item_id == null ? null : Number(row.line_item_id) }));
}

export async function changeTransactionTag({ pool, personId, transactionId, lineItemId, label, tagId, action }) {
  const transaction = tagIdentifier(transactionId, "Transaction ID");
  const line = lineItemId == null ? null : tagIdentifier(lineItemId, "Line item ID");
  const hasTagId = tagId != null;
  if ((action !== "add" && action !== "remove") || (hasTagId && label != null) || (action === "remove" && !hasTagId)) {
    throw tagError("Choose a tag and whether to add or remove it.");
  }
  const name = typeof label === "string" ? label.trim() : "";
  if (!hasTagId && (!name || [...name].length > 80)) throw tagError("Enter a tag of 1 to 80 characters.");
  const existingTagId = hasTagId ? tagIdentifier(tagId) : null;

  return withPoolTransaction(pool, async (connection) => {
    const [transactions] = await connection.query(
      "SELECT transaction_id FROM transactions WHERE transaction_id = ? AND owner_person_id = ? FOR UPDATE",
      [transaction, personId],
    );
    if (!transactions.length) throw tagError("Transaction not found.", 404, "TRANSACTION_NOT_FOUND");
    if (line != null) {
      const [lines] = await connection.query(
        "SELECT line_item_id FROM line_items WHERE line_item_id = ? AND transaction_id = ? FOR UPDATE",
        [line, transaction],
      );
      if (!lines.length) throw tagError("Line item not found in this transaction.", 404, "LINE_ITEM_NOT_FOUND");
    }
    if (existingTagId != null) {
      const [tags] = await connection.query(
        `SELECT tag.tag_id FROM tags tag
          WHERE tag.tag_id = ? AND tag.owner_person_id = ? AND ${editableTag}
            AND tag.tag_key <> '${recurrenceTagKey}' FOR UPDATE`,
        [existingTagId, personId],
      );
      if (!tags.length) throw tagError("Tag not found.", 404, "TAG_NOT_FOUND");
    }
    const id = existingTagId ?? await findOrCreateTag(connection, personId, "label", name);
    const table = line == null ? "transactions_tags_join" : "lineitems_tags_join";
    const column = line == null ? "tagged_transaction_id" : "tagged_line_item_id";
    const params = [line ?? transaction, id];
    if (action === "add") {
      await connection.query(
        `INSERT INTO ${table} (${column}, tag_id) VALUES (?, ?) ON DUPLICATE KEY UPDATE tag_id = VALUES(tag_id)`,
        params,
      );
    } else {
      await connection.query(`DELETE FROM ${table} WHERE ${column} = ? AND tag_id = ?`, params);
    }
    return readTransactionTags(connection, personId, transaction);
  });
}
