import path from "node:path";
import { fileURLToPath } from "node:url";
import { pool, databaseName } from "../src/db.js";
import { pendingMigrations, readMigrationLedger, splitMariaDbStatements } from "./migrations.mjs";
import { migrateInvoiceLines } from "./migrate-invoice-lines.mjs";
import { signedPostingAmount, signedPostingValue } from "../src/posting-units.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const ledgerFilename = path.resolve(here, "../../db/migrations.sql");
const metadataTable = "accounting_schema_metadata";
const lockName = `cf-accounting:migrations:${databaseName}`;

async function currentVersion(connection) {
  const [tables] = await connection.query(
    `SELECT COUNT(*) AS count FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND TABLE_TYPE = 'BASE TABLE'`,
    [databaseName, metadataTable],
  );
  if (Number(tables[0].count) === 0) return 0;
  const [rows] = await connection.query(`SELECT singleton, schema_version FROM ${metadataTable}`);
  if (rows.length !== 1 || Number(rows[0].singleton) !== 1) throw new Error("Invalid accounting schema metadata");
  return Number(rows[0].schema_version);
}

async function assertCoreBaseline(connection) {
  const required = ["accounts", "currencies", "line_items", "lineitems_tags_join", "tags", "transactions", "xrates"];
  const [rows] = await connection.query(
    `SELECT TABLE_NAME FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME IN (${required.map(() => "?").join(",")})`,
    [databaseName, ...required],
  );
  const present = new Set(rows.map((row) => row.TABLE_NAME));
  const missing = required.filter((table) => !present.has(table));
  if (missing.length) throw new Error(`Import db/schema.sql before migrating; missing tables: ${missing.join(", ")}`);
}

async function assertInvoiceAccountBackfill(connection) {
  const [unsupported] = await connection.query("SELECT DISTINCT currency FROM accounting_invoices WHERE currency <> 'USD'");
  if (unsupported.length) {
    throw new Error(`Invoice backfill requires USD invoices. Choose accounts for these currencies first: ${unsupported.map(({ currency }) => currency).join(", ")}.`);
  }
  const [owners] = await connection.query(`SELECT DISTINCT invoice.owner_person_id,
    (SELECT COUNT(*) FROM accounts a JOIN currencies c ON c.currency_id = a.account_currency_id
      WHERE a.owner_person_id = invoice.owner_person_id AND a.is_suspense = 1 AND a.is_placeholder = 0
        AND a.archived_at IS NULL AND c.CurrencyAbbreviation = 'USD' AND c.currency_type = 'iso_4217') AS suspense_count,
    (SELECT COUNT(*) FROM accounts a JOIN currencies c ON c.currency_id = a.account_currency_id
      WHERE a.owner_person_id = invoice.owner_person_id AND a.AccountName = 'Accounts Receivable'
        AND a.AccountType = 'asset' AND a.is_suspense = 0 AND a.is_placeholder = 0
        AND a.archived_at IS NULL AND c.CurrencyAbbreviation = 'USD' AND c.currency_type = 'iso_4217') AS receivable_count
    FROM accounting_invoices invoice`);
  for (const owner of owners) {
    if (Number(owner.suspense_count) !== 1 || Number(owner.receivable_count) > 1) {
      throw new Error(`Invoice owner ${owner.owner_person_id} must have exactly one active USD suspense account and at most one active USD Accounts Receivable asset account.`);
    }
  }
}

async function migratePostingSides(connection, statements) {
  const [legacyColumns] = await connection.query(`SELECT COLUMN_NAME FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'line_items'
      AND COLUMN_NAME IN ('amount_units', 'value_units')`);
  // A retry can follow a successful final ALTER and a failed schema-version update.
  if (legacyColumns.length === 0) {
    const [columns] = await connection.query(`SELECT COLUMN_NAME FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'line_items'
        AND (COLUMN_NAME = 'value_magnitude_units'
          OR (COLUMN_NAME IN ('side', 'amount_magnitude_units') AND IS_NULLABLE = 'NO'))`);
    if (columns.length !== 3) throw new Error("Posting side migration found an incomplete line_items schema.");
    return;
  }
  if (legacyColumns.length !== 2) throw new Error("Posting side migration requires both legacy posting columns.");
  const [addColumns, backfill, finalize] = statements;
  await connection.query(addColumns);
  const [[firstPending]] = await connection.query(
    "SELECT MIN(line_item_id) AS first_id FROM line_items WHERE side IS NULL",
  );
  let firstId = firstPending.first_id;
  while (firstId != null) {
    const [batch] = await connection.query(
      "SELECT line_item_id FROM line_items WHERE line_item_id >= ? ORDER BY line_item_id LIMIT 10000",
      [firstId],
    );
    if (!batch.length) break;
    const lastId = batch.at(-1).line_item_id;
    await connection.query(backfill, [firstId, lastId]);
    firstId = String(BigInt(lastId) + 1n);
  }
  const [inexact] = await connection.query(`SELECT li.line_item_id FROM line_items li
    WHERE li.side IS NULL OR li.side NOT IN ('debit', 'credit')
      OR NOT (${signedPostingAmount("li")} <=> li.amount_units)
      OR NOT (${signedPostingValue("li")} <=> li.value_units)
    LIMIT 1`);
  if (inexact.length) {
    throw new Error(`Posting ${inexact[0].line_item_id} cannot be converted exactly to a shared debit or credit side. The legacy columns are intact.`);
  }
  await connection.query(finalize);
}

async function main() {
  const migrations = readMigrationLedger(ledgerFilename);
  const connection = await pool.getConnection();
  let locked = false;
  try {
    const [lockRows] = await connection.query("SELECT GET_LOCK(?, 10) AS acquired", [lockName]);
    if (Number(lockRows[0].acquired) !== 1) throw new Error("Could not acquire migration lock");
    locked = true;
    let version = await currentVersion(connection);
    const pending = pendingMigrations(migrations, version);
    if (!pending.length) {
      console.log(`Database already at schema version ${version}.`);
      return;
    }
    if (process.env.ACCOUNTING_MIGRATION_BACKUP_CONFIRMED !== "1") {
      throw new Error("Confirm a recoverable backup, then set ACCOUNTING_MIGRATION_BACKUP_CONFIRMED=1.");
    }
    if (version === 0) await assertCoreBaseline(connection);
    for (const migration of pending) {
      if (migration.version === 30) await assertInvoiceAccountBackfill(connection);
      console.log(`Applying ${migration.label}...`);
      const statements = splitMariaDbStatements(migration.sql, migration.label);
      if (migration.version === 44) {
        await migratePostingSides(connection, statements);
      } else {
        for (const statement of statements) {
          if (migration.version === 33 && statement === "DROP TABLE IF EXISTS accounting_invoice_lines;") {
            await migrateInvoiceLines(connection);
          }
          await connection.query(statement);
        }
      }
      const [result] = await connection.query(
        `UPDATE ${metadataTable}
            SET schema_version = ?, last_migration = ?, updated_at = CURRENT_TIMESTAMP(6)
          WHERE singleton = 1 AND schema_version = ?`,
        [migration.version, migration.label, version],
      );
      if (Number(result.affectedRows) !== 1) throw new Error(`Could not advance schema from ${version}`);
      version = migration.version;
    }
    console.log(`Database migrated to schema version ${version}.`);
  } finally {
    if (locked) await connection.query("SELECT RELEASE_LOCK(?)", [lockName]);
    connection.release();
    await pool.end();
  }
}

await main();

