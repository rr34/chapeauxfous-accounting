import { findOrCreateTag } from "./accounting.js";

export const workRoleTag = "accounting.invoice.work_role";
export const workMovedTag = "accounting.invoice.work_moved";
export const workBillTag = "accounting.invoice.work_bill";
export const workSourceTag = "accounting.invoice.work_source";
export const invoiceWorkStatuses = ["noted", "planned", "checklist", "complete"];

export function invoiceLineTagSql(key) {
  return `(SELECT tag.tag_value FROM lineitems_tags_join link JOIN tags tag USING (tag_id)
    WHERE link.tagged_line_item_id = li.line_item_id AND tag.owner_person_id = a.owner_person_id
      AND tag.tag_key = '${key}' LIMIT 1)`;
}

export function invoiceWorkTagSql(key, transaction = "transactions", idColumn = "transaction_id") {
  return `(SELECT tag.tag_value FROM transactions_tags_join link JOIN tags tag USING (tag_id)
    WHERE link.tagged_transaction_id = ${transaction}.${idColumn} AND tag.owner_person_id = ${transaction}.owner_person_id
      AND tag.tag_key = '${key}' LIMIT 1)`;
}

export async function setInvoiceWorkTag(db, owner, kind, id, key, value) {
  const table = kind === "transaction" ? "transactions_tags_join" : "lineitems_tags_join";
  const column = kind === "transaction" ? "tagged_transaction_id" : "tagged_line_item_id";
  await db.execute(`DELETE link FROM ${table} link JOIN tags tag USING (tag_id)
    WHERE link.${column} = ? AND tag.owner_person_id = ? AND tag.tag_key = ?`, [id, owner, key]);
  if (value == null) return;
  const tagId = await findOrCreateTag(db, owner, key, value);
  await db.execute(`INSERT INTO ${table} (${column}, tag_id) VALUES (?, ?)`, [id, tagId]);
}

export async function ensureInvoiceProject(db, row) {
  await db.execute(`INSERT INTO accounting_projects (project_id, owner_person_id)
    VALUES (?, ?)
    ON DUPLICATE KEY UPDATE project_id = VALUES(project_id)`,
  [row.invoice_id, row.owner_person_id]);
  return row.invoice_id;
}

export async function tagWorkInvoice(db, owner, transactionId, projectId, role) {
  const [result] = await db.execute(`UPDATE transactions t JOIN accounting_projects p ON p.project_id = ? AND p.owner_person_id = t.owner_person_id
    SET t.project_id = p.project_id WHERE t.transaction_id = ? AND t.owner_person_id = ?
      AND (t.project_id IS NULL OR t.project_id = p.project_id)`, [projectId, transactionId, owner]);
  if (!result.affectedRows) throw new Error("The transaction cannot be assigned to this project.");
  await setInvoiceWorkTag(db, owner, "transaction", transactionId, workRoleTag, role);
}
