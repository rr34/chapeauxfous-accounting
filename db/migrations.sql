-- Chapeaux Fous Accounting MariaDB migration ledger.
--
-- Add new migrations directly below this header, newest first. The runner
-- validates newest-first file order and applies pending migrations oldest first.
-- Marker format:
--   -- migration 0006: short-description
--   <schema and data SQL>
--   -- end migration 0006

-- migration 0049: standard-import-exchange-settings
ALTER TABLE accounting_statement_import_jobs
  ADD COLUMN IF NOT EXISTS exchange_import_json JSON NULL
    COMMENT 'Selected independent reference source and fee account for exchanges in this standard import.';
-- end migration 0049

-- migration 0048: related-accounts-imports
ALTER TABLE accounting_statement_import_jobs
  ADD COLUMN IF NOT EXISTS anchored_import_json JSON NULL
    COMMENT 'User-selected roles, instructions, and reference source for an import centered on this account.';

CREATE TABLE IF NOT EXISTS accounting_anchored_import_matches (
  anchored_import_match_id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Stable identity of this source-to-existing-transaction match.',
  owner_person_id INT NOT NULL COMMENT 'Owner whose import completed this existing transaction.',
  transaction_id BIGINT NOT NULL COMMENT 'Existing transaction completed by the import.',
  source_system VARCHAR(32) NOT NULL COMMENT 'Stable source namespace for retry and duplicate detection.',
  source_id VARCHAR(128) NOT NULL COMMENT 'External transaction or grouped-source identifier.',
  source_fingerprint CHAR(64) NOT NULL COMMENT 'Digest of the exact transaction proposed by the import.',
  original_suspense_line_item_id BIGINT NOT NULL COMMENT 'ID of the original suspense posting replaced by the import.',
  original_suspense_memo TEXT NULL COMMENT 'Original suspense memo preserved for review.',
  UNIQUE KEY accounting_anchored_import_match_source_UQ (owner_person_id, source_system, source_id),
  CONSTRAINT accounting_anchored_import_match_owner_FK FOREIGN KEY (owner_person_id)
    REFERENCES people2_people (person_id) ON DELETE CASCADE,
  CONSTRAINT accounting_anchored_import_match_transaction_FK FOREIGN KEY (transaction_id)
    REFERENCES transactions (transaction_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='Source identity and original suspense memo for an existing transaction completed by a related-accounts import.';
-- end migration 0048

-- migration 0047: move-source-timestamps-to-postings
-- Stop Accounting writers before applying this migration.
ALTER TABLE line_items
  ADD COLUMN IF NOT EXISTS source_at_utc DATETIME(3) NULL DEFAULT NULL
    COMMENT 'Optional UTC source instant for this posting. The transaction date controls ledger ordering and reconciliation.';

SET @accounting_move_source_time_sql = IF(
  EXISTS (SELECT 1 FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'transactions' AND COLUMN_NAME = 'TransactionAtUtc'),
  'UPDATE line_items li JOIN transactions t ON t.transaction_id = li.transaction_id
       SET li.source_at_utc = t.TransactionAtUtc WHERE NOT (li.source_at_utc <=> t.TransactionAtUtc)',
  'DO 0'
);
PREPARE accounting_move_source_time FROM @accounting_move_source_time_sql;
EXECUTE accounting_move_source_time;
DEALLOCATE PREPARE accounting_move_source_time;

SET @accounting_verify_source_time_sql = IF(
  EXISTS (SELECT 1 FROM information_schema.COLUMNS
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'transactions' AND COLUMN_NAME = 'TransactionAtUtc'),
  'SELECT EXISTS (
     SELECT 1 FROM transactions t LEFT JOIN line_items li ON li.transaction_id = t.transaction_id
      WHERE NOT (li.source_at_utc <=> t.TransactionAtUtc)
   ) INTO @accounting_source_time_mismatch',
  'SET @accounting_source_time_mismatch = 0'
);
PREPARE accounting_verify_source_time FROM @accounting_verify_source_time_sql;
EXECUTE accounting_verify_source_time;
DEALLOCATE PREPARE accounting_verify_source_time;
SET @accounting_verify_source_time_sql = IF(
  @accounting_source_time_mismatch,
  'SIGNAL SQLSTATE ''45000'' SET MESSAGE_TEXT = ''Transaction source timestamp could not be preserved on its postings''',
  'DO 0'
);
PREPARE accounting_verify_source_time FROM @accounting_verify_source_time_sql;
EXECUTE accounting_verify_source_time;
DEALLOCATE PREPARE accounting_verify_source_time;

ALTER TABLE transactions DROP COLUMN IF EXISTS TransactionAtUtc;
-- end migration 0047

-- migration 0046: retain-reported-invoice-payments
ALTER TABLE accounting_invoices
  ADD COLUMN IF NOT EXISTS legacy_reported_paid_minor BIGINT UNSIGNED NULL DEFAULT NULL
    COMMENT 'Paid amount reported by Agent, preserved as historical evidence when ledger payments replace the reported balance. Can be removed once all Agent-reported payments are resolved and the app no longer uses this field.';
-- end migration 0046

-- migration 0045: reuse-plans-and-evidence-for-receipt-splits
-- Stop Accounting writers before applying. Refuse to drop any saved legacy jobs.
SET @accounting_receipt_guard_sql = IF(
  EXISTS (SELECT 1 FROM information_schema.TABLES
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'accounting_purchase_evidence_jobs'),
  'SELECT EXISTS (SELECT 1 FROM accounting_purchase_evidence_jobs) INTO @accounting_has_legacy_receipts',
  'SET @accounting_has_legacy_receipts = 0'
);
PREPARE accounting_receipt_guard FROM @accounting_receipt_guard_sql;
EXECUTE accounting_receipt_guard;
DEALLOCATE PREPARE accounting_receipt_guard;
SET @accounting_receipt_guard_sql = IF(
  @accounting_has_legacy_receipts,
  'SIGNAL SQLSTATE ''45000'' SET MESSAGE_TEXT = ''Cannot retire purchase evidence tables with saved jobs''',
  'DO 0'
);
PREPARE accounting_receipt_guard FROM @accounting_receipt_guard_sql;
EXECUTE accounting_receipt_guard;
DEALLOCATE PREPARE accounting_receipt_guard;

ALTER TABLE accounting_import_plans
  MODIFY COLUMN import_kind
    ENUM('account_tree','transactions','account_delete','transaction_delete','import_restart','user_delete','purchase_evidence')
    NOT NULL COMMENT 'Owning plan workflow for import, deletion, restart, or purchase-evidence matching and splitting. Only the matching owner-scoped workflow can consume the plan.';

ALTER TABLE line_item_evidence_links
  MODIFY COLUMN line_item_id BIGINT(20) NOT NULL
    COMMENT 'Ledger posting supported by the evidence file.',
  MODIFY COLUMN evidence_role ENUM('source_statement','source_receipt','purchase_breakdown') NOT NULL
    COMMENT 'source_statement reports the account movement. source_receipt is an original receipt file. purchase_breakdown is an Accounting report of the applied receipt-item split.';

DROP TABLE IF EXISTS accounting_purchase_evidence_adjustments;
DROP TABLE IF EXISTS accounting_purchase_evidence_items;
DROP TABLE IF EXISTS accounting_purchase_evidence_sources;
DROP TABLE IF EXISTS accounting_purchase_evidence_records;
DROP TABLE IF EXISTS accounting_purchase_evidence_job_lines;
DROP TABLE IF EXISTS accounting_purchase_evidence_jobs;
-- end migration 0045

-- migration 0044: explicit-posting-side
ALTER TABLE line_items
  ADD COLUMN IF NOT EXISTS side ENUM('debit','credit') NULL DEFAULT NULL
    COMMENT 'Debit or credit direction shared by the posting amount and valuation. Use debit when both magnitudes are zero or the amount is zero and value is absent.',
  ADD COLUMN IF NOT EXISTS amount_magnitude_units BIGINT UNSIGNED NULL DEFAULT NULL
    COMMENT 'Nonnegative amount in the smallest units of the account currency. The side supplies its direction.',
  ADD COLUMN IF NOT EXISTS value_magnitude_units BIGINT UNSIGNED NULL DEFAULT NULL
    COMMENT 'Nonnegative value in the smallest units of the transaction valuation currency. Explicit zero can represent a quantity-only adjustment. NULL preserves legacy valuation by transaction rates.';

UPDATE line_items
   SET side = CASE WHEN amount_units < 0 OR (amount_units = 0 AND value_units < 0)
                   THEN 'credit' ELSE 'debit' END,
       amount_magnitude_units = ABS(CAST(amount_units AS DECIMAL(20,0))),
       value_magnitude_units = ABS(CAST(value_units AS DECIMAL(20,0)))
 WHERE line_item_id BETWEEN ? AND ? AND side IS NULL
   AND (amount_units = 0 OR value_units IS NULL OR value_units = 0
        OR SIGN(amount_units) = SIGN(value_units));

ALTER TABLE line_items
  MODIFY COLUMN side ENUM('debit','credit') NOT NULL
    COMMENT 'Debit or credit direction shared by the posting amount and valuation. Use debit when both magnitudes are zero or the amount is zero and value is absent.',
  MODIFY COLUMN amount_magnitude_units BIGINT UNSIGNED NOT NULL
    COMMENT 'Nonnegative amount in the smallest units of the account currency. The side supplies its direction.',
  DROP COLUMN amount_units,
  DROP COLUMN value_units,
  COMMENT='Postings that make up double-entry transactions. Each row stores one debit or credit side and magnitudes in account and transaction valuation units. The application validates that total debit value equals total credit value in the transaction valuation currency.';
-- end migration 0044

-- migration 0043: recurrence-dismissal-cutoff
ALTER TABLE tags
  ADD COLUMN IF NOT EXISTS recurrence_dismissed_through DATE NULL DEFAULT NULL
    COMMENT 'Last expected date excluded from the forecast for this recurrence tag.';

-- On retry the old table may already have been dropped after copying the cutoffs.
SET @accounting_copy_dismissals = IF(
  EXISTS (SELECT 1 FROM information_schema.TABLES
           WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'recurrence_projection_dismissals'),
  'UPDATE tags tag
     JOIN (SELECT tag_id, MAX(expected_date) AS cutoff
             FROM recurrence_projection_dismissals GROUP BY tag_id) d ON d.tag_id = tag.tag_id
      SET tag.recurrence_dismissed_through = d.cutoff
    WHERE tag.tag_key = ''accounting.recurrence''
      AND (tag.recurrence_dismissed_through IS NULL OR tag.recurrence_dismissed_through < d.cutoff)',
  'DO 0'
);
PREPARE accounting_copy_dismissals FROM @accounting_copy_dismissals;
EXECUTE accounting_copy_dismissals;
DEALLOCATE PREPARE accounting_copy_dismissals;
DROP TABLE IF EXISTS recurrence_projection_dismissals;
-- end migration 0043

-- migration 0042: recurrence-projection-dismissals
CREATE TABLE IF NOT EXISTS recurrence_projection_dismissals (
  tag_id INT NOT NULL,
  expected_date DATE NOT NULL,
  PRIMARY KEY (tag_id, expected_date),
  FOREIGN KEY (tag_id) REFERENCES tags (tag_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  COMMENT='Expected dates hidden by the owner of a recurring transaction series.';
-- end migration 0042

-- migration 0041: account-tags
CREATE TABLE IF NOT EXISTS accounts_tags_join (
  tagged_account_id INT NOT NULL,
  tag_id INT NOT NULL,
  PRIMARY KEY (tag_id, tagged_account_id),
  KEY accounts_tags_join_account (tagged_account_id),
  FOREIGN KEY (tagged_account_id) REFERENCES accounts (account_id) ON DELETE CASCADE,
  FOREIGN KEY (tag_id) REFERENCES tags (tag_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  COMMENT='Assignments of shared tags to accounts.';
-- end migration 0041

-- migration 0040: remove-project-log-and-add-invoice-contact-reference
-- Stop Accounting writers before applying. Keep existing invoices, ledger
-- transactions, lines, and payment allocations, including unposted drafts.
ALTER TABLE accounting_invoices
  ADD COLUMN IF NOT EXISTS payer_contact_ref VARCHAR(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NULL
    COMMENT 'Optional opaque reference to the invoice payer in an external contact provider.';

ALTER TABLE transactions
  DROP FOREIGN KEY IF EXISTS transactions_project_fk,
  DROP COLUMN IF EXISTS project_id;

ALTER TABLE line_items DROP COLUMN IF EXISTS work_status;
DROP TABLE IF EXISTS accounting_projects;

DELETE FROM tags
WHERE BINARY tag_key IN ('accounting.invoice.work_list', 'accounting.invoice.work_role',
  'accounting.invoice.work_status', 'accounting.invoice.work_bill', 'accounting.invoice.work_source',
  'accounting.invoice.work_moved');
-- end migration 0040

-- migration 0039: project-transaction-membership
CREATE TABLE IF NOT EXISTS accounting_projects (
  project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY COMMENT 'Stable project ID.',
  owner_person_id INT NOT NULL COMMENT 'Ledger owner of this project.',
  FOREIGN KEY (owner_person_id) REFERENCES people2_people (person_id) ON DELETE CASCADE
) ENGINE=InnoDB COMMENT='Owner-scoped group of work and billing transactions.';

ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS project_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL
    COMMENT 'Project grouping for this transaction and its ledger lines.',
  ADD CONSTRAINT transactions_project_fk FOREIGN KEY IF NOT EXISTS transactions_project_fk
    (project_id) REFERENCES accounting_projects (project_id) ON DELETE SET NULL;

ALTER TABLE line_items
  ADD COLUMN IF NOT EXISTS work_status ENUM('noted','planned','checklist','complete') NULL
    COMMENT 'Progress of a project work line. Null on ordinary ledger postings.';

-- Existing group tags identify the exact invoice that anchored each project.
INSERT INTO accounting_projects (project_id, owner_person_id)
SELECT DISTINCT i.invoice_id, i.owner_person_id
FROM tags tag JOIN accounting_invoices i ON i.invoice_id = tag.tag_value AND i.owner_person_id = tag.owner_person_id
WHERE tag.tag_key = 'accounting.invoice.work_list'
ON DUPLICATE KEY UPDATE project_id = VALUES(project_id);

UPDATE transactions t
JOIN transactions_tags_join link ON link.tagged_transaction_id = t.transaction_id
JOIN tags tag ON tag.tag_id = link.tag_id AND tag.owner_person_id = t.owner_person_id
JOIN accounting_projects p ON p.project_id = tag.tag_value AND p.owner_person_id = t.owner_person_id
SET t.project_id = p.project_id
WHERE tag.tag_key = 'accounting.invoice.work_list' AND t.project_id IS NULL;

UPDATE line_items li JOIN transactions t ON t.transaction_id = li.transaction_id
JOIN lineitems_tags_join link ON link.tagged_line_item_id = li.line_item_id
JOIN tags tag ON tag.tag_id = link.tag_id AND tag.owner_person_id = t.owner_person_id
SET li.work_status = tag.tag_value
WHERE li.work_status IS NULL AND tag.tag_key = 'accounting.invoice.work_status'
  AND tag.tag_value IN ('noted', 'planned', 'checklist', 'complete');
-- end migration 0039

-- migration 0038: invoice-line-order-and-pricing
ALTER TABLE line_items
  ADD COLUMN IF NOT EXISTS invoice_position INT UNSIGNED NULL COMMENT 'Explicit presentation order of the invoice billing line.',
  ADD COLUMN IF NOT EXISTS invoice_quantity_millionths BIGINT UNSIGNED NULL COMMENT 'Optional invoice line quantity in millionths.',
  ADD COLUMN IF NOT EXISTS invoice_unit_price_minor BIGINT NULL COMMENT 'Optional invoice line unit price in minor currency units.';
-- end migration 0038

-- migration 0037: invoice-advance-applications
ALTER TABLE accounting_invoices
  ADD COLUMN IF NOT EXISTS advance_source_line_item_id BIGINT NULL
    COMMENT 'Deferred revenue credit line on the original paid invoice used by this work invoice.',
  ADD COLUMN IF NOT EXISTS advance_amount_minor BIGINT UNSIGNED NOT NULL DEFAULT 0
    COMMENT 'Minor units of deferred revenue applied on this work invoice posting.',
  ADD COLUMN IF NOT EXISTS advance_drawn_minor BIGINT UNSIGNED NOT NULL DEFAULT 0
    COMMENT 'Total minor units drawn from this advance invoice by posted work invoices.',
  ADD CONSTRAINT accounting_invoice_advance_source_fk FOREIGN KEY IF NOT EXISTS accounting_invoice_advance_source_fk
    (advance_source_line_item_id) REFERENCES line_items (line_item_id);
-- end migration 0037

-- migration 0036: exchange-rate-import-sources
CREATE TABLE IF NOT EXISTS xrate_sources (
  xrate_source_id INT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT 'Stable identifier for one saved reference price feed and CSV mapping.',
  owner_person_id INT NOT NULL COMMENT 'Ledger that owns the source.',
  source_name VARCHAR(120) NOT NULL COMMENT 'User-facing name of the price feed.',
  source_url VARCHAR(2048) NULL COMMENT 'Optional provider or download URL supplied by the ledger owner.',
  source_notes VARCHAR(2000) NULL COMMENT 'Optional provenance, download instructions, or price and timestamp conventions.',
  from_currency_id INT NOT NULL COMMENT 'Currency or security priced by this feed.',
  to_currency_id INT NOT NULL COMMENT 'Currency in which the price of one source unit is quoted.',
  timestamp_column VARCHAR(120) NOT NULL COMMENT 'Exact CSV header for the observation timestamp.',
  price_column VARCHAR(120) NOT NULL COMMENT 'Exact CSV header for the price of one source unit.',
  timestamp_format ENUM('iso','utc','unix_seconds','unix_milliseconds') NOT NULL COMMENT 'Interpretation of the timestamp column, before normalization to UTC.',
  interval_minutes INT NULL COMMENT 'Optional expected interval in minutes between observations, used to identify gaps in an import preview.',
  FOREIGN KEY (owner_person_id) REFERENCES people2_people (person_id),
  FOREIGN KEY (from_currency_id) REFERENCES currencies (currency_id),
  FOREIGN KEY (to_currency_id) REFERENCES currencies (currency_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  COMMENT='Owner-managed provenance and reusable CSV mappings for reference exchange rates.';

ALTER TABLE xrates
  ADD COLUMN IF NOT EXISTS xrate_source_id INT NULL COMMENT 'Saved source that supplied this imported reference rate, when recorded.',
  ADD KEY IF NOT EXISTS xrates_source_date_IDX (xrate_source_id, ValidAt),
  ADD CONSTRAINT xrates_source_FK FOREIGN KEY IF NOT EXISTS xrates_source_FK
    (xrate_source_id) REFERENCES xrate_sources (xrate_source_id);
-- end migration 0036

-- migration 0035: recurrence-tag-schedules
ALTER TABLE tags
  ADD COLUMN IF NOT EXISTS recurrence_cadence ENUM('weekly','monthly','quarterly','semiannual','annual') NULL DEFAULT NULL
    COMMENT 'Interval between expected transactions for a recurrence tag.',
  ADD COLUMN IF NOT EXISTS recurrence_anchor_date DATE NULL DEFAULT NULL
    COMMENT 'First expected date used to calculate the recurrence calendar.',
  ADD COLUMN IF NOT EXISTS recurrence_template_transaction_id BIGINT NULL DEFAULT NULL
    COMMENT 'Confirmed transaction whose postings supply expected amounts and accounts.',
  ADD COLUMN IF NOT EXISTS recurrence_active TINYINT(1) NOT NULL DEFAULT 0
    COMMENT 'Whether the recurrence tag generates projected transactions.',
  ADD CONSTRAINT tags_recurrence_template_transaction_fk FOREIGN KEY IF NOT EXISTS tags_recurrence_template_transaction_fk
    (recurrence_template_transaction_id) REFERENCES transactions (transaction_id) ON DELETE SET NULL,
  COMMENT='Owner-scoped reusable tags for ledger transactions and lines, including recurring transaction series.';
-- end migration 0035

-- migration 0034: transaction-tags
CREATE TABLE IF NOT EXISTS transactions_tags_join (
  tagged_transaction_id BIGINT NOT NULL COMMENT 'Transaction that carries the tag.',
  tag_id INT NOT NULL COMMENT 'Tag from the shared Accounting catalog.',
  PRIMARY KEY (tag_id, tagged_transaction_id),
  KEY transactions_tags_join_transaction (tagged_transaction_id),
  FOREIGN KEY (tagged_transaction_id) REFERENCES transactions (transaction_id) ON DELETE CASCADE,
  FOREIGN KEY (tag_id) REFERENCES tags (tag_id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  COMMENT='Assignments of shared tags to whole transactions.';
-- end migration 0034

-- migration 0033: ledger-backed-invoice-lines
-- Stop Accounting writers. The migration runner moves and verifies invoice lines
-- before dropping the old table. Recovery after a drop requires a verified backup.
ALTER TABLE accounting_invoices
  ADD COLUMN IF NOT EXISTS ledger_transaction_id BIGINT NULL
    COMMENT 'Ledger transaction containing the invoice charge and billing lines, including unposted drafts.',
  ADD UNIQUE KEY IF NOT EXISTS accounting_invoice_ledger_transaction (ledger_transaction_id),
  ADD CONSTRAINT accounting_invoice_ledger_fk FOREIGN KEY IF NOT EXISTS accounting_invoice_ledger_fk
    (ledger_transaction_id) REFERENCES transactions (transaction_id),
  COMMENT='Customer invoice metadata and collection state with billing lines in the ledger.';

ALTER TABLE line_items
  ADD COLUMN IF NOT EXISTS invoice_receipt_ref VARCHAR(512) NULL
    COMMENT 'Optional supporting evidence reference for an invoice billing line.';

DROP TABLE IF EXISTS accounting_invoice_lines;
-- end migration 0033

-- migration 0032: invoice-payment-allocations
CREATE TABLE IF NOT EXISTS accounting_invoice_payments (
  payment_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY COMMENT 'Stable request ID for one payment allocation.',
  invoice_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Accounting invoice whose receivable is reduced.',
  line_item_id BIGINT NOT NULL COMMENT 'Posted A/R credit line that funds the allocation.',
  amount_minor BIGINT UNSIGNED NOT NULL COMMENT 'Exact amount applied in invoice minor units.',
  request_sha256 BINARY(32) NOT NULL COMMENT 'Binds the request ID to its original payment parameters.',
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Time Accounting recorded the allocation.',
  FOREIGN KEY (invoice_id) REFERENCES accounting_invoices (invoice_id) ON DELETE CASCADE,
  FOREIGN KEY (line_item_id) REFERENCES line_items (line_item_id)
) ENGINE=InnoDB COMMENT='Allocation of a posted ledger receipt to a locally issued Accounting invoice. One receipt can cover multiple invoices.';

ALTER TABLE accounting_invoices
  MODIFY COLUMN amount_paid_minor BIGINT UNSIGNED NOT NULL DEFAULT 0
    COMMENT 'Amount paid in minor units from local allocations or the connected Stripe invoice.',
  MODIFY COLUMN amount_remaining_minor BIGINT UNSIGNED NULL DEFAULT NULL
    COMMENT 'Outstanding amount in minor units from local allocations or the connected Stripe invoice.';
-- end migration 0032

-- migration 0031: remove-invoice-todo-references
-- Stop Accounting writers before applying. Deploy the matching API afterward.
-- The Agent invoice line description snapshot was copied into description at import.
ALTER TABLE accounting_invoice_lines DROP COLUMN IF EXISTS todo_ref;
-- end migration 0031

-- migration 0030: require-invoice-account-assignments
-- Stop Accounting writers. The runner verifies one active USD suspense account
-- per owner with invoices before applying this migration.
ALTER TABLE accounting_invoices
  ADD COLUMN IF NOT EXISTS receivable_account_id INT NULL
    COMMENT 'Owner-selected same-currency asset account assigned to the invoice total.';

ALTER TABLE accounting_invoice_lines
  ADD COLUMN IF NOT EXISTS account_id INT NULL
    COMMENT 'Owner-selected same-currency ledger account assigned to this invoice line.';

INSERT INTO accounts
  (owner_person_id, AccountName, description, AccountType, account_currency_id)
SELECT DISTINCT invoice.owner_person_id, 'Accounts Receivable',
       'Receivable account assigned to invoices.', 'asset', suspense.account_currency_id
  FROM accounting_invoices AS invoice
  JOIN accounts AS suspense ON suspense.owner_person_id = invoice.owner_person_id
  JOIN currencies AS unit ON unit.currency_id = suspense.account_currency_id
 WHERE invoice.currency = 'USD' AND suspense.is_suspense = 1
   AND suspense.archived_at IS NULL AND suspense.is_placeholder = 0
   AND unit.CurrencyAbbreviation = 'USD' AND unit.currency_type = 'iso_4217'
   AND NOT EXISTS (
     SELECT 1 FROM accounts AS receivable
      WHERE receivable.owner_person_id = invoice.owner_person_id
        AND receivable.AccountName = 'Accounts Receivable' AND receivable.AccountType = 'asset'
        AND receivable.account_currency_id = suspense.account_currency_id AND receivable.is_suspense = 0
        AND receivable.archived_at IS NULL AND receivable.is_placeholder = 0
   );

UPDATE accounting_invoices AS invoice
JOIN accounts AS suspense ON suspense.owner_person_id = invoice.owner_person_id
JOIN currencies AS unit ON unit.currency_id = suspense.account_currency_id
JOIN accounts AS receivable ON receivable.owner_person_id = invoice.owner_person_id
 AND receivable.account_currency_id = suspense.account_currency_id
 SET invoice.receivable_account_id = receivable.account_id
 WHERE invoice.receivable_account_id IS NULL AND invoice.currency = 'USD'
   AND suspense.is_suspense = 1 AND suspense.archived_at IS NULL
   AND suspense.is_placeholder = 0 AND unit.CurrencyAbbreviation = 'USD' AND unit.currency_type = 'iso_4217'
   AND receivable.AccountName = 'Accounts Receivable' AND receivable.AccountType = 'asset'
   AND receivable.is_suspense = 0 AND receivable.archived_at IS NULL AND receivable.is_placeholder = 0;

UPDATE accounting_invoice_lines AS line
JOIN accounting_invoices AS invoice ON invoice.invoice_id = line.invoice_id
JOIN accounts AS receivable ON receivable.account_id = invoice.receivable_account_id
JOIN accounts AS suspense ON suspense.owner_person_id = invoice.owner_person_id
 AND suspense.account_currency_id = receivable.account_currency_id
 SET line.account_id = suspense.account_id
 WHERE line.account_id IS NULL AND suspense.is_suspense = 1
   AND suspense.archived_at IS NULL AND suspense.is_placeholder = 0;

ALTER TABLE accounting_invoices
  MODIFY COLUMN receivable_account_id INT NOT NULL
    COMMENT 'Owner-selected same-currency asset account assigned to the invoice total.',
  ADD CONSTRAINT accounting_invoice_receivable_fk FOREIGN KEY IF NOT EXISTS accounting_invoice_receivable_fk (receivable_account_id) REFERENCES accounts (account_id);

ALTER TABLE accounting_invoice_lines
  MODIFY COLUMN account_id INT NOT NULL
    COMMENT 'Owner-selected same-currency ledger account assigned to this invoice line.',
  ADD CONSTRAINT accounting_invoice_line_account_fk FOREIGN KEY IF NOT EXISTS accounting_invoice_line_account_fk (account_id) REFERENCES accounts (account_id);

-- end migration 0030

-- migration 0029: simplify-accounting-invoice-status
-- Stop Accounting writers before applying. Deploy the matching invoice API after verification.
ALTER TABLE accounting_invoices
  ADD COLUMN IF NOT EXISTS send_review_required TINYINT(1) NOT NULL DEFAULT 0
    COMMENT 'An imported delivery attempt must be reviewed before this invoice can be edited or sent.',
  MODIFY COLUMN invoice_status VARCHAR(40) NOT NULL DEFAULT 'draft'
    COMMENT 'Accounting invoice lifecycle status.';

UPDATE accounting_invoices
   SET send_review_required = IF(invoice_status = 'needs_review', 1, send_review_required),
       invoice_status = CASE
         WHEN stripe_invoice_id IS NOT NULL AND stripe_status IN ('draft','open','paid','void','uncollectible')
           THEN stripe_status
         WHEN invoice_status = 'issued' THEN 'open'
         WHEN invoice_status IN ('sending','needs_review') THEN 'draft'
         ELSE invoice_status
       END;

ALTER TABLE accounting_invoices
  MODIFY COLUMN invoice_status ENUM('draft','open','paid','void','uncollectible') NOT NULL DEFAULT 'draft'
    COMMENT 'Accounting invoice lifecycle status, updated from Stripe for Stripe-hosted invoices.';

-- end migration 0029

-- migration 0028: accounting-invoice-number-and-status
-- Stop Accounting writers before applying. Deploy the matching invoice API after verification.
-- Imported invoice numbers are preserved. Existing unnumbered invoices are assigned
-- numbers after the highest preserved number for their owner, in creation order.
ALTER TABLE accounting_invoices
  DROP INDEX IF EXISTS accounting_invoice_agent_identity,
  CHANGE COLUMN IF EXISTS agent_invoice_id invoice_number BIGINT UNSIGNED NULL
    COMMENT 'Customer-facing invoice number, unique within the Accounting owner.',
  CHANGE COLUMN IF EXISTS agent_invoice_status invoice_status VARCHAR(40) NULL
    COMMENT 'Accounting-owned invoice lifecycle; exact provider status is kept separately.';

UPDATE accounting_invoices
   SET invoice_status = CASE
     WHEN stripe_invoice_id IS NOT NULL AND (adopted_at IS NOT NULL OR sent_at IS NOT NULL) THEN 'issued'
     WHEN send_started_at IS NOT NULL THEN 'sending'
     WHEN stripe_invoice_id IS NOT NULL THEN 'issued'
     WHEN invoice_status = 'voided' THEN 'void'
     WHEN invoice_status IN ('paid', 'void', 'uncollectible', 'needs_review') THEN invoice_status
     WHEN invoice_status IN ('sending', 'open', 'processing', 'failed') THEN 'needs_review'
     ELSE 'draft'
   END;

UPDATE accounting_invoices AS invoice
JOIN (
  SELECT unnumbered.invoice_id,
         COALESCE(numbered.highest, 0) + ROW_NUMBER() OVER (
           PARTITION BY unnumbered.owner_person_id ORDER BY unnumbered.created_at, unnumbered.invoice_id
         ) AS allocated
    FROM accounting_invoices AS unnumbered
    LEFT JOIN (
      SELECT owner_person_id, MAX(invoice_number) AS highest FROM accounting_invoices GROUP BY owner_person_id
    ) AS numbered ON numbered.owner_person_id = unnumbered.owner_person_id
   WHERE unnumbered.invoice_number IS NULL
) AS backfill ON backfill.invoice_id = invoice.invoice_id
   SET invoice.invoice_number = backfill.allocated
 WHERE invoice.invoice_number IS NULL;

ALTER TABLE accounting_invoices
  ADD UNIQUE KEY IF NOT EXISTS accounting_invoice_owner_number (owner_person_id, invoice_number),
  MODIFY COLUMN invoice_number BIGINT UNSIGNED NOT NULL COMMENT 'Customer-facing invoice number, unique within the Accounting owner.',
  MODIFY COLUMN invoice_status ENUM('draft','sending','issued','paid','void','uncollectible','needs_review') NOT NULL DEFAULT 'draft'
    COMMENT 'Accounting-owned invoice lifecycle; exact provider status is kept separately.';

-- end migration 0028

-- migration 0027: retain-agent-invoice-history
-- Apply before running the Agent invoice transfer. Additive and replayable.
ALTER TABLE accounting_invoices
  ADD COLUMN IF NOT EXISTS agent_invoice_id BIGINT UNSIGNED NULL COMMENT 'Original invoice ID from the legacy Agent payment store.',
  ADD COLUMN IF NOT EXISTS agent_invoice_status VARCHAR(40) NULL COMMENT 'Original Agent collection or delivery status at import time.',
  ADD UNIQUE KEY IF NOT EXISTS accounting_invoice_agent_identity (agent_invoice_id);

-- end migration 0027

-- migration 0026: stripe-invoices
-- Apply before enabling the invoice API. Roll back by restoring a verified backup.
CREATE TABLE IF NOT EXISTS accounting_stripe_accounts (
  owner_person_id INT NOT NULL PRIMARY KEY COMMENT 'Accounting owner authorized to use this Stripe account.',
  stripe_account_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Authorized Stripe connected account ID.',
  UNIQUE KEY accounting_stripe_account_identity (stripe_account_id),
  FOREIGN KEY (owner_person_id) REFERENCES people2_people (person_id) ON DELETE CASCADE
) ENGINE=InnoDB COMMENT='Owner-scoped Stripe Connect authorizations used by Accounting invoices.';

CREATE TABLE IF NOT EXISTS accounting_invoices (
  invoice_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY COMMENT 'Stable Accounting invoice UUID.',
  owner_person_id INT NOT NULL COMMENT 'Accounting person who owns the invoice.',
  payer_name VARCHAR(500) NULL COMMENT 'Customer name captured for this invoice.',
  payer_email VARCHAR(320) NULL COMMENT 'Customer email captured for this invoice.',
  description VARCHAR(1000) NULL COMMENT 'Customer-facing description.',
  currency CHAR(3) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'ISO currency code for the invoice amounts.',
  due_on DATE NULL COMMENT 'Customer-facing due date.',
  payment_methods ENUM('ach_only','card_only','card_and_ach') NOT NULL COMMENT 'Collection options for locally issued invoices.',
  amount_minor BIGINT UNSIGNED NOT NULL COMMENT 'Billed total in the smallest currency unit.',
  amount_paid_minor BIGINT UNSIGNED NOT NULL DEFAULT 0 COMMENT 'Most recently observed Stripe paid amount in minor units.',
  amount_remaining_minor BIGINT UNSIGNED NULL COMMENT 'Most recently observed Stripe outstanding amount in minor units.',
  stripe_status VARCHAR(40) NULL COMMENT 'Most recently observed Stripe invoice lifecycle status.',
  revision CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Draft revision used for concurrency and send confirmation.',
  stripe_account_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT 'Stripe account that owns the provider invoice.',
  stripe_customer_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT 'Stripe customer ID within the connected account.',
  stripe_invoice_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NULL COMMENT 'Exact Stripe invoice ID within the connected account.',
  stripe_hosted_url VARCHAR(2048) NULL COMMENT 'Most recently observed Stripe-hosted payment URL.',
  stripe_pdf_url VARCHAR(2048) NULL COMMENT 'Most recently observed Stripe invoice PDF URL.',
  send_started_at DATETIME(6) NULL COMMENT 'First Stripe send attempt, stored before any external call for retry safety.',
  sent_at DATETIME(6) NULL COMMENT 'Observed successful app send; Stripe-adopted invoices can have no app send timestamp.',
  adopted_at DATETIME(6) NULL COMMENT 'UTC instant when Accounting adopted an existing Stripe invoice.',
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) COMMENT 'Creation time of the local invoice row.',
  KEY accounting_invoice_owner (owner_person_id, created_at, invoice_id),
  UNIQUE KEY accounting_invoice_provider (stripe_account_id, stripe_invoice_id),
  FOREIGN KEY (owner_person_id) REFERENCES people2_people (person_id) ON DELETE CASCADE
) ENGINE=InnoDB COMMENT='Customer invoice subledger, independent of general-ledger postings and chart of accounts.';

CREATE TABLE IF NOT EXISTS accounting_invoice_lines (
  invoice_line_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY COMMENT 'Stable Accounting invoice line UUID.',
  invoice_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL COMMENT 'Parent customer invoice.',
  position SMALLINT UNSIGNED NOT NULL COMMENT 'One-based position in the invoice.',
  description VARCHAR(1000) NOT NULL COMMENT 'Customer-facing line description snapshot.',
  amount_minor BIGINT NOT NULL COMMENT 'Line amount in minor units; imported Stripe lines may include credits.',
  todo_ref VARCHAR(512) NULL COMMENT 'Optional source to-do reference.',
  receipt_ref VARCHAR(512) NULL COMMENT 'Optional supporting file reference.',
  UNIQUE KEY accounting_invoice_line_position (invoice_id, position),
  FOREIGN KEY (invoice_id) REFERENCES accounting_invoices (invoice_id) ON DELETE CASCADE
) ENGINE=InnoDB COMMENT='Customer-facing invoice lines with optional references to externally owned work and files.';

-- end migration 0026

-- migration 0025: remember-account-views
-- writer downtime: schedule maintenance; ADD COLUMN takes a metadata lock on accounts.
-- deployment order: apply before deploying API and client code that reads or records account views.
-- recovery: restore the verified pre-migration backup if rollback is required.

ALTER TABLE `accounts`
  ADD COLUMN `last_viewed_at` datetime(6) NULL DEFAULT NULL
    COMMENT 'UTC instant when the owner most recently opened this account in the interactive application; null means no durable view has been recorded.'
    AFTER `archived_at`;

-- end migration 0025

-- migration 0024: generalize-one-account-import-evidence-comments
-- writer downtime: schedule maintenance; MODIFY COLUMN and table COMMENT operations take metadata locks.
-- deployment order: apply before advertising format-independent statement and transaction-list interpretations.
-- recovery: comments are metadata-only; restore the verified pre-migration backup if rollback is required.

ALTER TABLE `accounting_evidence_files`
  MODIFY COLUMN `media_type` varchar(255) NOT NULL
    COMMENT 'Verified media type of immutable one-account evidence bytes. Intake accepts application/pdf or normalized text/plain; the selected workflow, not this format, determines statement or transaction-list interpretation.';

ALTER TABLE `accounting_statement_import_jobs`
  MODIFY COLUMN `statement_import_job_id` char(36) NOT NULL
    COMMENT 'Opaque disposable UUID for one processing run against immutable one-account source evidence.',
  MODIFY COLUMN `owner_person_id` int(11) NOT NULL
    COMMENT 'Person whose ledger and immutable source evidence own this import job.',
  MODIFY COLUMN `account_id` int(11) NOT NULL
    COMMENT 'Exact destination account selected before the statement or transaction-list evidence was saved.',
  MODIFY COLUMN `evidence_file_id` bigint(20) NOT NULL
    COMMENT 'Immutable original PDF or normalized plain-text one-account evidence processed by this job; format does not select its interpretation.',
  MODIFY COLUMN `job_status` enum('ready','processing','preview_ready','committed') NOT NULL DEFAULT 'ready'
    COMMENT 'Current workflow state. ready: available for one agent run. processing: source evidence is being transformed. preview_ready: an uncommitted register review exists. committed: that exact preview posted.';

ALTER TABLE `accounting_statement_import_jobs`
  COMMENT='Own one disposable serial processing run for immutable one-account source evidence. One row: One fresh job bound to one destination account and evidence file. Rules: The chosen statement or transaction-list workflow is independent of PDF or text format. Restart replaces only the uncommitted job while retaining the evidence file.';

-- end migration 0024

-- migration 0023: complete-purchase-and-merge-storage-comments
-- writer downtime: schedule maintenance; MODIFY COLUMN statements take metadata locks.
-- deployment order: apply after migrations 0021 and 0022 before requiring complete schema discovery metadata.
-- recovery: comments are metadata-only; restore the verified pre-migration backup if rollback is required.
-- This corrects missing column comments append-only because migration 0021 may already be applied.

ALTER TABLE `accounting_purchase_evidence_jobs`
  MODIFY COLUMN `created_at` datetime(6) NOT NULL DEFAULT current_timestamp(6)
    COMMENT 'UTC creation timestamp for this exact purchase-evidence job.',
  MODIFY COLUMN `updated_at` datetime(6) NOT NULL DEFAULT current_timestamp(6) ON UPDATE current_timestamp(6)
    COMMENT 'UTC timestamp of the most recent job state, artifact, preview, or commit change.',
  MODIFY COLUMN `committed_at` datetime(6) NULL DEFAULT NULL
    COMMENT 'UTC timestamp when the prepared item splits were committed, or null before commit.';

ALTER TABLE `accounting_purchase_evidence_job_lines`
  MODIFY COLUMN `purchase_evidence_job_id` char(36) NOT NULL
    COMMENT 'Purchase-evidence job owning this exact selected suspense posting.';

ALTER TABLE `accounting_purchase_evidence_records`
  MODIFY COLUMN `purchase_evidence_record_id` bigint(20) NOT NULL AUTO_INCREMENT
    COMMENT 'Stable identity of one canonical matched receipt charge within a job.',
  MODIFY COLUMN `purchase_evidence_job_id` char(36) NOT NULL
    COMMENT 'Purchase-evidence job that owns this matched receipt charge.',
  MODIFY COLUMN `merchant` varchar(1024) NULL DEFAULT NULL
    COMMENT 'Optional merchant name preserved from the supporting receipt evidence.',
  MODIFY COLUMN `purchase_date` date NULL DEFAULT NULL
    COMMENT 'Optional purchase date preserved from the supporting receipt evidence.',
  MODIFY COLUMN `created_at` datetime(6) NOT NULL DEFAULT current_timestamp(6)
    COMMENT 'UTC timestamp when this canonical matched charge preview was stored.';

ALTER TABLE `accounting_purchase_evidence_sources`
  MODIFY COLUMN `purchase_evidence_source_id` bigint(20) NOT NULL AUTO_INCREMENT
    COMMENT 'Stable identity of one provider-owned evidence reference.',
  MODIFY COLUMN `purchase_evidence_record_id` bigint(20) NOT NULL
    COMMENT 'Canonical matched receipt charge supported by this evidence reference.',
  MODIFY COLUMN `source_ordinal` int(10) unsigned NOT NULL
    COMMENT 'Stable one-based source order within the canonical matched charge.',
  MODIFY COLUMN `source_kind` enum('email','amazon_export','receipt','file','other') NOT NULL
    COMMENT 'Provider-neutral kind of evidence supporting the matched charge.',
  MODIFY COLUMN `source_record_id` varchar(255) NULL DEFAULT NULL
    COMMENT 'Optional provider record or order identity within source_ref.',
  MODIFY COLUMN `display_name` varchar(1024) NULL DEFAULT NULL
    COMMENT 'Optional human-facing label for this evidence reference.';

ALTER TABLE `accounting_purchase_evidence_items`
  MODIFY COLUMN `purchase_evidence_item_id` bigint(20) NOT NULL AUTO_INCREMENT
    COMMENT 'Stable identity of one receipt item and its derived final-cost posting.',
  MODIFY COLUMN `purchase_evidence_record_id` bigint(20) NOT NULL
    COMMENT 'Canonical matched receipt charge containing this item.',
  MODIFY COLUMN `item_ordinal` int(10) unsigned NOT NULL
    COMMENT 'Stable one-based item order within the canonical matched charge.',
  MODIFY COLUMN `source_item_id` varchar(255) NULL DEFAULT NULL
    COMMENT 'Optional item identity preserved from the receipt provider.',
  MODIFY COLUMN `description` text NOT NULL
    COMMENT 'Receipt item description used as the resulting suspense-posting memo.';

ALTER TABLE `accounting_purchase_evidence_adjustments`
  MODIFY COLUMN `purchase_evidence_adjustment_id` bigint(20) NOT NULL AUTO_INCREMENT
    COMMENT 'Stable identity of one explicit signed receipt-level adjustment.',
  MODIFY COLUMN `purchase_evidence_record_id` bigint(20) NOT NULL
    COMMENT 'Canonical matched receipt charge containing this adjustment.',
  MODIFY COLUMN `adjustment_ordinal` int(10) unsigned NOT NULL
    COMMENT 'Stable one-based adjustment order within the canonical matched charge.',
  MODIFY COLUMN `adjustment_kind` enum('discount','shipping','handling','fee','tip','other') NOT NULL
    COMMENT 'Provider-neutral classification of this explicit signed adjustment.';

ALTER TABLE `accounting_transaction_merges`
  MODIFY COLUMN `transaction_merge_id` bigint(20) NOT NULL AUTO_INCREMENT
    COMMENT 'Stable identity of one user-confirmed exact transfer merge.',
  MODIFY COLUMN `owner_person_id` int(11) NOT NULL
    COMMENT 'Ledger owner who confirmed and owns this transfer merge provenance.',
  MODIFY COLUMN `absorbed_description` text NULL DEFAULT NULL
    COMMENT 'Original description of the absorbed imported transaction.',
  MODIFY COLUMN `absorbed_valuation_currency_id` int(11) NOT NULL
    COMMENT 'Original valuation currency of the absorbed imported transaction.',
  MODIFY COLUMN `absorbed_source_system` varchar(32) NULL DEFAULT NULL
    COMMENT 'Original provider namespace of the absorbed imported transaction.',
  MODIFY COLUMN `absorbed_source_id` varchar(128) NULL DEFAULT NULL
    COMMENT 'Original provider transaction identity within absorbed_source_system.',
  MODIFY COLUMN `absorbed_source_fingerprint` char(64) NULL DEFAULT NULL
    COMMENT 'Original canonical SHA-256 source fingerprint of the absorbed transaction.',
  MODIFY COLUMN `created_at` datetime(6) NOT NULL DEFAULT current_timestamp(6)
    COMMENT 'UTC timestamp when the exact transfer merge was committed.';

-- end migration 0023

-- migration 0022: receipt-adjustments-and-transaction-merge-provenance
-- writer downtime: schedule maintenance; altering the item table and adding tables take metadata locks.
-- deployment order: apply after migration 0021 and before receipt-adjustment or suspense-transfer-merge code.
-- recovery: restore the verified pre-migration backup if rollback is required.
-- Application code validates and allocates every adjustment and performs transfer merges atomically.

ALTER TABLE `accounting_purchase_evidence_items`
  ADD COLUMN `allocated_adjustment_amount_units` bigint(20) NOT NULL DEFAULT 0
    COMMENT 'Signed sum of receipt-level discounts, shipping, handling, fees, tips, and other explicit adjustments allocated deterministically to this item.'
    AFTER `allocated_tax_amount_units`;

CREATE TABLE `accounting_purchase_evidence_adjustments` (
  `purchase_evidence_adjustment_id` bigint(20) NOT NULL AUTO_INCREMENT,
  `purchase_evidence_record_id` bigint(20) NOT NULL,
  `adjustment_ordinal` int(10) unsigned NOT NULL,
  `adjustment_kind` enum('discount','shipping','handling','fee','tip','other') NOT NULL,
  `description` varchar(1024) NOT NULL
    COMMENT 'Source-facing receipt label, such as Amazon Day Discount or Shipping & Handling.',
  `source_amount_units` bigint(20) NOT NULL
    COMMENT 'Signed receipt adjustment in native currency units. Discounts are negative; added costs are positive.',
  PRIMARY KEY (`purchase_evidence_adjustment_id`),
  UNIQUE KEY `accounting_purchase_evidence_adjustments_ordinal_UQ`
    (`purchase_evidence_record_id`, `adjustment_ordinal`),
  CONSTRAINT `accounting_purchase_evidence_adjustments_record_FK`
    FOREIGN KEY (`purchase_evidence_record_id`) REFERENCES `accounting_purchase_evidence_records` (`purchase_evidence_record_id`)
    ON UPDATE CASCADE ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='Preserve explicit receipt-level amounts outside item subtotal and sales tax. One row: One labeled signed adjustment whose allocation is owned by application code.';

CREATE TABLE `accounting_transaction_merges` (
  `transaction_merge_id` bigint(20) NOT NULL AUTO_INCREMENT,
  `owner_person_id` int(11) NOT NULL,
  `retained_transaction_id` bigint(20) NOT NULL
    COMMENT 'Surviving connected ledger transaction chosen by the user.',
  `absorbed_transaction_id` bigint(20) NOT NULL
    COMMENT 'Original stable ID of the transaction removed after its non-suspense line moved into the survivor.',
  `retained_suspense_line_item_id` bigint(20) NOT NULL
    COMMENT 'Original ID of the cancelling suspense line removed from the retained transaction.',
  `absorbed_suspense_line_item_id` bigint(20) NOT NULL
    COMMENT 'Original ID of the cancelling suspense line removed from the absorbed transaction.',
  `absorbed_transaction_date` date NOT NULL
    COMMENT 'Original accounting date of the absorbed transaction before the user chose the survivor date.',
  `absorbed_description` text NULL DEFAULT NULL,
  `absorbed_valuation_currency_id` int(11) NOT NULL,
  `absorbed_source_system` varchar(32) NULL DEFAULT NULL,
  `absorbed_source_id` varchar(128) NULL DEFAULT NULL,
  `absorbed_source_fingerprint` char(64) NULL DEFAULT NULL,
  `created_at` datetime(6) NOT NULL DEFAULT current_timestamp(6),
  PRIMARY KEY (`transaction_merge_id`),
  UNIQUE KEY `accounting_transaction_merges_absorbed_UQ` (`owner_person_id`, `absorbed_transaction_id`),
  KEY `accounting_transaction_merges_retained_IDX` (`retained_transaction_id`, `created_at`),
  CONSTRAINT `accounting_transaction_merges_owner_FK`
    FOREIGN KEY (`owner_person_id`) REFERENCES `people2_people` (`person_id`)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT `accounting_transaction_merges_retained_FK`
    FOREIGN KEY (`retained_transaction_id`) REFERENCES `transactions` (`transaction_id`)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT `accounting_transaction_merges_currency_FK`
    FOREIGN KEY (`absorbed_valuation_currency_id`) REFERENCES `currencies` (`currency_id`)
    ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='Preserve the absorbed transaction identity and original date when two exact opposite suspense imports are merged into one connected transfer. One row: One user-confirmed merge into one surviving transaction.';

-- end migration 0022

-- migration 0021: purchase-evidence-jobs
-- writer downtime: schedule maintenance; new tables and foreign keys take metadata locks.
-- deployment order: apply before deploying purchase-evidence job HTTP or MCP surfaces.
-- recovery: restore the verified pre-migration backup if rollback is required.
-- Canonical purchase evidence preserves source amounts; application code owns exact tax allocation and ledger splitting.

CREATE TABLE `accounting_purchase_evidence_jobs` (
  `purchase_evidence_job_id` char(36) NOT NULL
    COMMENT 'Opaque UUID for one bounded batch of selected suspense postings awaiting purchase evidence.',
  `owner_person_id` int(11) NOT NULL
    COMMENT 'Person whose ledger and private purchase evidence own this job.',
  `suspense_account_id` int(11) NOT NULL
    COMMENT 'Exact designated suspense account containing every selected posting when the job was created.',
  `currency_id` int(11) NOT NULL
    COMMENT 'Native currency shared by every selected suspense posting and every canonical purchase amount.',
  `job_status` enum('ready','processing','preview_ready','committed') NOT NULL DEFAULT 'ready'
    COMMENT 'Current workflow state. ready: selected targets are saved. processing: an agent is collecting evidence. preview_ready: canonical matched purchases passed exact amount checks. committed: matched suspense postings were split into item postings.',
  `canonical_artifact_id` char(36) NULL DEFAULT NULL
    COMMENT 'Optional disposable canonical JSON Lines artifact submitted for this job.',
  `created_at` datetime(6) NOT NULL DEFAULT current_timestamp(6),
  `updated_at` datetime(6) NOT NULL DEFAULT current_timestamp(6) ON UPDATE current_timestamp(6),
  `committed_at` datetime(6) NULL DEFAULT NULL,
  PRIMARY KEY (`purchase_evidence_job_id`),
  KEY `accounting_purchase_evidence_jobs_owner_status_IDX` (`owner_person_id`, `job_status`, `updated_at`),
  KEY `accounting_purchase_evidence_jobs_account_IDX` (`owner_person_id`, `suspense_account_id`, `updated_at`),
  CONSTRAINT `accounting_purchase_evidence_jobs_owner_FK`
    FOREIGN KEY (`owner_person_id`) REFERENCES `people2_people` (`person_id`)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT `accounting_purchase_evidence_jobs_account_FK`
    FOREIGN KEY (`suspense_account_id`) REFERENCES `accounts` (`account_id`)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT `accounting_purchase_evidence_jobs_currency_FK`
    FOREIGN KEY (`currency_id`) REFERENCES `currencies` (`currency_id`)
    ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='Own one provider-neutral purchase-evidence workflow for an exact selected set of open suspense postings. One row: One batch whose targets, extraction, preview, and commit remain bound together.';

CREATE TABLE `accounting_purchase_evidence_job_lines` (
  `purchase_evidence_job_id` char(36) NOT NULL,
  `line_item_id` bigint(20) NOT NULL
    COMMENT 'Exact open suspense posting selected for this job; commit retains this row as the first resulting item posting.',
  `original_amount_units` bigint(20) NOT NULL
    COMMENT 'Signed native-unit amount captured at selection and revalidated before preview and commit.',
  PRIMARY KEY (`purchase_evidence_job_id`, `line_item_id`),
  KEY `accounting_purchase_evidence_job_lines_line_IDX` (`line_item_id`),
  CONSTRAINT `accounting_purchase_evidence_job_lines_job_FK`
    FOREIGN KEY (`purchase_evidence_job_id`) REFERENCES `accounting_purchase_evidence_jobs` (`purchase_evidence_job_id`)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT `accounting_purchase_evidence_job_lines_line_FK`
    FOREIGN KEY (`line_item_id`) REFERENCES `line_items` (`line_item_id`)
    ON UPDATE CASCADE ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='Freeze the exact selected suspense-posting membership of a purchase-evidence job. One row: One selected posting with its original signed amount.';

CREATE TABLE `accounting_purchase_evidence_records` (
  `purchase_evidence_record_id` bigint(20) NOT NULL AUTO_INCREMENT,
  `purchase_evidence_job_id` char(36) NOT NULL,
  `target_line_item_id` bigint(20) NOT NULL
    COMMENT 'Selected suspense posting whose absolute amount exactly equals charge_amount_units.',
  `merchant` varchar(1024) NULL DEFAULT NULL,
  `purchase_date` date NULL DEFAULT NULL,
  `charge_amount_units` bigint(20) unsigned NOT NULL
    COMMENT 'Absolute final charge in the job currency native units.',
  `receipt_tax_amount_units` bigint(20) unsigned NOT NULL DEFAULT 0
    COMMENT 'Receipt-level tax preserved separately and allocated deterministically across item postings by application code.',
  `created_at` datetime(6) NOT NULL DEFAULT current_timestamp(6),
  PRIMARY KEY (`purchase_evidence_record_id`),
  UNIQUE KEY `accounting_purchase_evidence_records_target_UQ` (`purchase_evidence_job_id`, `target_line_item_id`),
  CONSTRAINT `accounting_purchase_evidence_records_job_FK`
    FOREIGN KEY (`purchase_evidence_job_id`) REFERENCES `accounting_purchase_evidence_jobs` (`purchase_evidence_job_id`)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT `accounting_purchase_evidence_records_target_FK`
    FOREIGN KEY (`target_line_item_id`) REFERENCES `line_items` (`line_item_id`)
    ON UPDATE CASCADE ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='Store one reconciled canonical purchase charge matched to one selected suspense posting. Source receipt values remain distinct from derived tax-inclusive item totals.';

CREATE TABLE `accounting_purchase_evidence_sources` (
  `purchase_evidence_source_id` bigint(20) NOT NULL AUTO_INCREMENT,
  `purchase_evidence_record_id` bigint(20) NOT NULL,
  `source_ordinal` int(10) unsigned NOT NULL,
  `source_kind` enum('email','amazon_export','receipt','file','other') NOT NULL,
  `source_ref` varchar(2048) NOT NULL
    COMMENT 'Stable provider-owned reference such as an email, file, receipt, or order record reference.',
  `source_record_id` varchar(255) NULL DEFAULT NULL,
  `display_name` varchar(1024) NULL DEFAULT NULL,
  PRIMARY KEY (`purchase_evidence_source_id`),
  UNIQUE KEY `accounting_purchase_evidence_sources_ordinal_UQ` (`purchase_evidence_record_id`, `source_ordinal`),
  CONSTRAINT `accounting_purchase_evidence_sources_record_FK`
    FOREIGN KEY (`purchase_evidence_record_id`) REFERENCES `accounting_purchase_evidence_records` (`purchase_evidence_record_id`)
    ON UPDATE CASCADE ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='Preserve provider-neutral source references supporting one canonical purchase charge. One row: One exact email, export row, receipt, file, or other evidence reference.';

CREATE TABLE `accounting_purchase_evidence_items` (
  `purchase_evidence_item_id` bigint(20) NOT NULL AUTO_INCREMENT,
  `purchase_evidence_record_id` bigint(20) NOT NULL,
  `item_ordinal` int(10) unsigned NOT NULL,
  `source_item_id` varchar(255) NULL DEFAULT NULL,
  `description` text NOT NULL,
  `quantity_decimal` varchar(128) NULL DEFAULT NULL
    COMMENT 'Optional exact source quantity string; no floating-point interpretation is stored.',
  `source_pre_tax_amount_units` bigint(20) unsigned NOT NULL
    COMMENT 'Absolute item amount before receipt-level tax, preserved exactly from canonical evidence.',
  `allocated_tax_amount_units` bigint(20) unsigned NOT NULL
    COMMENT 'Receipt tax assigned by deterministic largest-remainder proportional allocation.',
  `final_amount_units` bigint(20) unsigned NOT NULL
    COMMENT 'Tax-inclusive native-unit amount used when the selected suspense posting is split.',
  `resulting_line_item_id` bigint(20) NULL DEFAULT NULL
    COMMENT 'Ledger posting produced for this item at commit, or null while the preview is pending.',
  PRIMARY KEY (`purchase_evidence_item_id`),
  UNIQUE KEY `accounting_purchase_evidence_items_ordinal_UQ` (`purchase_evidence_record_id`, `item_ordinal`),
  KEY `accounting_purchase_evidence_items_line_IDX` (`resulting_line_item_id`),
  CONSTRAINT `accounting_purchase_evidence_items_record_FK`
    FOREIGN KEY (`purchase_evidence_record_id`) REFERENCES `accounting_purchase_evidence_records` (`purchase_evidence_record_id`)
    ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT `accounting_purchase_evidence_items_line_FK`
    FOREIGN KEY (`resulting_line_item_id`) REFERENCES `line_items` (`line_item_id`)
    ON UPDATE CASCADE ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='Mirror purchase line evidence and the resulting ledger split. One row: One source item with preserved pre-tax amount, explicit allocated tax, and exact tax-inclusive final amount.';

-- end migration 0021

-- migration 0020: evidence-accounting-significance
-- writer downtime: schedule maintenance; altering the evidence table takes a metadata lock.
-- deployment order: apply before deploying evidence metadata reads or independent statement determinations.
-- recovery: restore the verified pre-migration backup if rollback is required.
-- Dates and amounts are deliberately independent because a document may establish only one of them.

ALTER TABLE `accounting_evidence_files`
  ADD COLUMN `currency_id` int(11) NULL DEFAULT NULL
    COMMENT 'Optional accounting currency or unit applicable to start_amount_units and end_amount_units. The unit may be known even when neither amount was found.'
    AFTER `storage_key`,
  ADD COLUMN `start_date` date NULL DEFAULT NULL
    COMMENT 'Optional first accounting-significant date stated by the evidence. For a receipt this is normally its date; for a statement this is the period start. It is independent of start_amount_units.'
    AFTER `currency_id`,
  ADD COLUMN `start_amount_units` bigint(20) NULL DEFAULT NULL
    COMMENT 'Optional first accounting-significant signed amount in currency_id native units. For a receipt this is normally its amount; for a statement this is the opening balance. It is independent of start_date.'
    AFTER `start_date`,
  ADD COLUMN `end_date` date NULL DEFAULT NULL
    COMMENT 'Optional second accounting-significant date stated by evidence covering a period, normally a statement period end. It is independent of end_amount_units.'
    AFTER `start_amount_units`,
  ADD COLUMN `end_amount_units` bigint(20) NULL DEFAULT NULL
    COMMENT 'Optional second accounting-significant signed amount in currency_id native units, normally a statement closing balance. It is independent of end_date.'
    AFTER `end_date`,
  ADD KEY `accounting_evidence_files_currency_IDX` (`currency_id`),
  ADD CONSTRAINT `accounting_evidence_files_currency_FK`
    FOREIGN KEY (`currency_id`) REFERENCES `currencies` (`currency_id`)
    ON UPDATE CASCADE ON DELETE RESTRICT;

-- end migration 0020

-- migration 0019: durable-statement-evidence
-- writer downtime: schedule maintenance; the new tables and foreign keys take metadata locks.
-- deployment order: apply before deploying direct statement-PDF upload or statement-job tools.
-- recovery: restore the verified pre-migration backup if any statement fails after an implicit commit.
-- Original PDF evidence is durable; statement processing jobs and canonical artifacts are disposable.

CREATE TABLE `accounting_evidence_files` (
  `evidence_file_id` bigint(20) NOT NULL AUTO_INCREMENT
    COMMENT 'Stable owner-scoped identifier for one immutable evidence file.',
  `owner_person_id` int(11) NOT NULL
    COMMENT 'Person whose private accounting evidence owns this file.',
  `original_file_name` varchar(1024) NOT NULL
    COMMENT 'Sanitized informational filename supplied at upload; it never determines a storage path.',
  `media_type` varchar(255) NOT NULL
    COMMENT 'Verified media type of the immutable evidence bytes. Direct statement intake currently accepts application/pdf.',
  `byte_size` bigint(20) unsigned NOT NULL
    COMMENT 'Exact byte count of the immutable evidence file.',
  `sha256` char(64) NOT NULL
    COMMENT 'Lowercase hexadecimal SHA-256 digest of the exact immutable evidence bytes.',
  `storage_key` varchar(255) NOT NULL
    COMMENT 'Provider-owned relative storage identity; never expose it as a filesystem path or download URL.',
  `created_at` datetime(6) NOT NULL DEFAULT current_timestamp(6)
    COMMENT 'UTC time this immutable evidence file was first accepted.',
  PRIMARY KEY (`evidence_file_id`),
  UNIQUE KEY `accounting_evidence_files_owner_sha_UQ` (`owner_person_id`, `sha256`),
  UNIQUE KEY `accounting_evidence_files_storage_key_UQ` (`storage_key`),
  KEY `accounting_evidence_files_owner_created_IDX` (`owner_person_id`, `created_at`, `evidence_file_id`),
  CONSTRAINT `accounting_evidence_files_owner_FK`
    FOREIGN KEY (`owner_person_id`) REFERENCES `people2_people` (`person_id`)
    ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='Store metadata and integrity identity for immutable owner-scoped accounting evidence held in provider-owned durable byte storage. One row: One exact file body. Rules: File bytes are addressed only through authenticated owner-scoped services; matching owner and SHA-256 uploads reuse this record.';

CREATE TABLE `accounting_statement_import_jobs` (
  `statement_import_job_id` char(36) NOT NULL
    COMMENT 'Opaque disposable UUID for one processing run against an immutable statement PDF.',
  `owner_person_id` int(11) NOT NULL
    COMMENT 'Person whose ledger and evidence own this statement job.',
  `account_id` int(11) NOT NULL
    COMMENT 'Exact statement account selected by the account page when the PDF was uploaded.',
  `evidence_file_id` bigint(20) NOT NULL
    COMMENT 'Immutable original PDF processed by this job.',
  `job_status` enum('ready','processing','preview_ready','committed') NOT NULL DEFAULT 'ready'
    COMMENT 'Current disposable workflow state. Values: ready: available for one agent run. processing: exact PDF is being transformed. preview_ready: an uncommitted review plan exists. committed: that exact preview posted.',
  `import_plan_id` char(36) NULL DEFAULT NULL
    COMMENT 'Optional transaction-import plan created from this job; null before a successful preview.',
  `canonical_artifact_id` char(36) NULL DEFAULT NULL
    COMMENT 'Optional disposable canonical JSON Lines artifact submitted for this processing run.',
  `created_at` datetime(6) NOT NULL DEFAULT current_timestamp(6)
    COMMENT 'UTC time this disposable processing job was created.',
  `updated_at` datetime(6) NOT NULL DEFAULT current_timestamp(6) ON UPDATE current_timestamp(6)
    COMMENT 'UTC time this disposable processing job last changed state.',
  `committed_at` datetime(6) NULL DEFAULT NULL
    COMMENT 'UTC time the exact job preview committed, or null before commit.',
  PRIMARY KEY (`statement_import_job_id`),
  UNIQUE KEY `accounting_statement_import_jobs_plan_UQ` (`import_plan_id`),
  KEY `accounting_statement_import_jobs_owner_status_IDX` (`owner_person_id`, `job_status`, `updated_at`),
  KEY `accounting_statement_import_jobs_account_IDX` (`owner_person_id`, `account_id`, `updated_at`),
  KEY `accounting_statement_import_jobs_evidence_IDX` (`evidence_file_id`),
  CONSTRAINT `accounting_statement_import_jobs_owner_FK`
    FOREIGN KEY (`owner_person_id`) REFERENCES `people2_people` (`person_id`)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT `accounting_statement_import_jobs_account_FK`
    FOREIGN KEY (`account_id`) REFERENCES `accounts` (`account_id`)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT `accounting_statement_import_jobs_evidence_FK`
    FOREIGN KEY (`evidence_file_id`) REFERENCES `accounting_evidence_files` (`evidence_file_id`)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT `accounting_statement_import_jobs_plan_FK`
    FOREIGN KEY (`import_plan_id`) REFERENCES `accounting_import_plans` (`import_plan_id`)
    ON UPDATE CASCADE ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='Own one disposable serial processing run for an original one-account statement PDF. One row: One fresh job bound to one account and evidence file. Rules: Restart deletes the uncommitted row and creates a new UUID while preserving only the immutable evidence file.';

CREATE TABLE `line_item_evidence_links` (
  `line_item_evidence_link_id` bigint(20) NOT NULL AUTO_INCREMENT
    COMMENT 'Stable identifier for one evidence-to-posting relationship.',
  `evidence_file_id` bigint(20) NOT NULL
    COMMENT 'Immutable evidence file supporting the posting.',
  `line_item_id` bigint(20) NOT NULL
    COMMENT 'Authoritative statement-account posting supported by the evidence.',
  `evidence_role` enum('source_statement') NOT NULL
    COMMENT 'Typed meaning of this relationship. source_statement means the file directly reports this account movement.',
  `source_record_id` varchar(128) NULL DEFAULT NULL
    COMMENT 'Optional stable record identity within the source document.',
  `page_number` int(10) unsigned NULL DEFAULT NULL
    COMMENT 'Optional one-based source PDF page number when extraction supplies it.',
  `created_at` datetime(6) NOT NULL DEFAULT current_timestamp(6)
    COMMENT 'UTC time this evidence relationship was created during ledger commit.',
  PRIMARY KEY (`line_item_evidence_link_id`),
  UNIQUE KEY `line_item_evidence_links_edge_UQ` (`evidence_file_id`, `line_item_id`, `evidence_role`),
  KEY `line_item_evidence_links_line_IDX` (`line_item_id`, `created_at`),
  CONSTRAINT `line_item_evidence_links_file_FK`
    FOREIGN KEY (`evidence_file_id`) REFERENCES `accounting_evidence_files` (`evidence_file_id`)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT `line_item_evidence_links_line_FK`
    FOREIGN KEY (`line_item_id`) REFERENCES `line_items` (`line_item_id`)
    ON UPDATE CASCADE ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='Associate immutable evidence with authoritative ledger postings. One row: One typed evidence edge. Rules: Statement import links the PDF only to the statement-account line, never its inferred suspense counterline.';

CREATE TABLE `balance_assertion_evidence_links` (
  `balance_assertion_evidence_link_id` bigint(20) NOT NULL AUTO_INCREMENT
    COMMENT 'Stable identifier for one evidence-to-balance-assertion relationship.',
  `evidence_file_id` bigint(20) NOT NULL
    COMMENT 'Immutable statement file supporting the known balance.',
  `account_balance_assertion_id` bigint(20) NOT NULL
    COMMENT 'Known end-of-day account balance supported by the statement.',
  `evidence_role` enum('source_statement') NOT NULL
    COMMENT 'Typed meaning of this relationship. source_statement means the file directly reports this balance.',
  `created_at` datetime(6) NOT NULL DEFAULT current_timestamp(6)
    COMMENT 'UTC time this evidence relationship was created during ledger commit.',
  PRIMARY KEY (`balance_assertion_evidence_link_id`),
  UNIQUE KEY `balance_assertion_evidence_links_edge_UQ`
    (`evidence_file_id`, `account_balance_assertion_id`, `evidence_role`),
  KEY `balance_assertion_evidence_links_assertion_IDX` (`account_balance_assertion_id`, `created_at`),
  CONSTRAINT `balance_assertion_evidence_links_file_FK`
    FOREIGN KEY (`evidence_file_id`) REFERENCES `accounting_evidence_files` (`evidence_file_id`)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT `balance_assertion_evidence_links_assertion_FK`
    FOREIGN KEY (`account_balance_assertion_id`) REFERENCES `account_balance_assertions` (`account_balance_assertion_id`)
    ON UPDATE CASCADE ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci
  COMMENT='Associate immutable statement evidence with known account balances. One row: One typed evidence edge. Rules: Commit may link the statement to a newly created or exactly preserved assertion.';

-- end migration 0019

-- migration 0018: designate-suspense-accounts
-- writer downtime: schedule maintenance; adding an account column takes a metadata lock.
-- deployment order: apply before deploying code that reads or writes is_suspense.
-- recovery: restore the verified pre-migration backup if rollback is required.
-- Existing accounts remain ordinary until their owner explicitly marks one.

ALTER TABLE `accounts`
  ADD COLUMN `is_suspense` tinyint(1) NOT NULL DEFAULT 0
    COMMENT 'Whether the owner designated this active, postable account as the holding account for unresolved imported counterlines in its native currency. Format: Boolean: 0 is ordinary and 1 is suspense. Rules: Application code permits at most one active suspense account per owner and currency; the user chooses the account.'
    AFTER `is_placeholder`;

-- end migration 0018

-- migration 0017: store-optional-transaction-utc-timestamp
-- writer downtime: schedule maintenance; adding a transaction column takes a metadata lock.
-- deployment order: apply before deploying code that reads or writes TransactionAtUtc.
-- recovery: restore the verified pre-migration backup if rollback is required.
-- Existing transactions have no asserted source instant, so leave the new field NULL.

ALTER TABLE `transactions`
  ADD COLUMN `TransactionAtUtc` datetime(3) NULL DEFAULT NULL
    COMMENT 'Optional exact UTC instant supplied by the source when meaningful. Format: UTC date-time with millisecond precision; null when only the accounting date is known. Rules: TransactionDate remains the ledger ordering and reconciliation date.'
    AFTER `TransactionDate`;

-- end migration 0017

-- migration 0016: document-accounting-storage
-- writer downtime: schedule maintenance; altering comments takes metadata locks on ledger tables.
-- deployment order: apply before relying on describe_accounting_schema for full storage comments.
-- recovery: restore the verified pre-migration backup if rollback is required.
-- Metadata only: table and column comments carry the reviewed storage meanings.
-- MODIFY COLUMN repeats the existing column definition to set its COMMENT;
-- this block adds no columns, indexes, constraints, or data writes.
-- The runner holds one connection for this block. Preserve its foreign-key-check
-- setting while documenting existing referenced columns without changing data.

SET @accounting_previous_fk_checks = @@SESSION.foreign_key_checks;
SET SESSION foreign_key_checks = 0;

ALTER TABLE `account_balance_assertions`
  COMMENT='Store user-entered end-of-day balances used to reconcile the derived ledger. One row: One account''s known balance at the end of one calendar date. Rules: The known balance is expressed in the account currency''s smallest native units. There is at most one assertion per account and balance date.',
  MODIFY COLUMN `account_balance_assertion_id` bigint(20) NOT NULL AUTO_INCREMENT COMMENT 'Stable identifier for the balance assertion.',
  MODIFY COLUMN `owner_person_id` int(11) NOT NULL COMMENT 'Person whose ledger owns this balance assertion.',
  MODIFY COLUMN `account_id` int(11) NOT NULL COMMENT 'Account whose balance is being asserted.',
  MODIFY COLUMN `balance_date` date NOT NULL COMMENT 'Calendar date whose end-of-day balance is known. Format: YYYY-MM-DD accounting calendar date without a time zone',
  MODIFY COLUMN `known_balance_units` bigint(20) NOT NULL COMMENT 'Signed known balance in the account currency''s smallest native units. Units: Signed integer native units interpreted using the referenced account currency''s scale. Format: base-10 integer';

ALTER TABLE `accounting_import_plans`
  COMMENT='Store durable owner-scoped provider plans that bind an approved preview to one exact account-tree import, transaction import, account deletion, or transaction-deletion commit. One row: One temporary authoritative workflow plan that records the exact validated input, preview binding, lifecycle state, and optional commit result. Rules: A ready, unexpired, owner-scoped plan is the authoritative record permitting its exact provider commit; there is no separate commit-authorization record. Plans and their fields may be read only through owner-scoped provider workflow tools and stable plan references. Raw payload_json, result_json, and hash values are never generic search evidence or ordinary context; tools may return only exact bounded projections defined by their output schemas. Only import_plan_id, owner_person_id for server-side isolation, import_kind, plan_status, source_system, and lifecycle timestamps are queryable or filterable. JSON and hash fields are not searchable. A plan is eligible for pruning 48 hours after it expires, commits, or is invalidated.',
  MODIFY COLUMN `import_plan_id` char(36) NOT NULL COMMENT 'Opaque stable provider identifier that binds status reads and a later commit to this exact plan. Format: UUID string Rules: Never infer, alter, or reuse this identifier for a different workflow.',
  MODIFY COLUMN `owner_person_id` int(11) NOT NULL COMMENT 'Person whose accounting workflow owns this plan and is the only person allowed to read or commit it. Rules: Use only for server-side authorization and isolation.',
  MODIFY COLUMN `import_kind` enum('account_tree','transactions','account_delete','transaction_delete','import_restart','user_delete') NOT NULL COMMENT 'Closed provider workflow family whose exact preview and commit contract owns this plan. Rules: Only the matching workflow''s status and commit services may consume the row. Values: account_tree: A complete account-tree import plan. transactions: A complete transaction-batch import plan. account_delete: A verified single-account permanent-deletion plan. transaction_delete: A verified permanent-deletion plan bound to an exact transaction set. import_restart: A verified plan that removes one import job and only the ledger transactions that job created. user_delete: A password-verified plan that permanently removes one user and all accounting data they own.',
  MODIFY COLUMN `plan_status` enum('ready','committed','invalidated') NOT NULL COMMENT 'Stored workflow state; expiration is derived separately by comparing expires_at with the current UTC time. Rules: An expired plan remains stored as ready but is reported as expired by the provider. Values: ready: The exact plan may be committed if it is unexpired and passes revalidation. committed: The exact plan completed and its bounded result was stored. invalidated: The plan can no longer be committed and a new preview is required.',
  MODIFY COLUMN `source_system` varchar(32) NULL DEFAULT NULL COMMENT 'Optional external-system namespace for a transaction import; null for workflows that do not use a source namespace. Rules: May be filtered only within the authenticated owner''s plans.',
  MODIFY COLUMN `payload_sha256` char(64) NOT NULL COMMENT 'Integrity digest of the exact normalized payload_json stored for commit revalidation. Format: lowercase hexadecimal SHA-256 Rules: Not searchable or filterable; a mismatch invalidates the plan.',
  MODIFY COLUMN `preview_sha256` char(64) NOT NULL COMMENT 'Digest binding the provider''s validated preview to the durable plan reported for confirmation. Format: lowercase hexadecimal SHA-256 Rules: May be returned by exact plan tools but is not searchable or filterable.',
  MODIFY COLUMN `payload_json` longtext NOT NULL COMMENT 'Exact normalized private financial input that the provider revalidates and applies during commit. Format: JSON encoded with the owning workflow''s versioned internal shape Rules: Never expose the raw value through generic search, schema description results, context views, or ordinary model context.',
  MODIFY COLUMN `summary_json` longtext NOT NULL COMMENT 'Compact numerical preview summary stored for bounded status reads and confirmation reporting. Format: JSON object with the owning workflow''s exact summary schema Rules: Only exact owner-scoped plan tools may return its validated bounded projection; the raw database field is not searchable.',
  MODIFY COLUMN `expires_at` datetime(6) NOT NULL COMMENT 'UTC instant after which the plan cannot be committed and is reported as expired. Format: UTC date-time with microsecond precision Rules: An expired plan is eligible for pruning 48 hours after this instant.',
  MODIFY COLUMN `committed_at` datetime(6) NULL DEFAULT NULL COMMENT 'UTC instant when this exact plan successfully committed, or null before commitment. Format: UTC date-time with microsecond precision Rules: A committed plan is eligible for pruning 48 hours after this instant.',
  MODIFY COLUMN `invalidated_at` datetime(6) NULL DEFAULT NULL COMMENT 'UTC instant when integrity or database-state revalidation made this plan unusable, or null while it remains valid or committed. Format: UTC date-time with microsecond precision Rules: An invalidated plan is eligible for pruning 48 hours after this instant.',
  MODIFY COLUMN `invalidation_code` varchar(64) NULL DEFAULT NULL COMMENT 'Stable provider reason code explaining why a plan was invalidated, or null if it was not invalidated. Format: uppercase machine-readable provider code Rules: The owning workflow defines the code; clients must not infer uncontracted behavior from its spelling.',
  MODIFY COLUMN `result_json` longtext NULL DEFAULT NULL COMMENT 'Stored bounded provider result for a successful commit, used to make repeated commit calls idempotent. Format: JSON object with the owning workflow''s exact committed-result schema Rules: Never expose the raw field through generic search; exact owner-scoped workflow tools may return only its validated bounded projection.',
  MODIFY COLUMN `created_at` datetime(6) NOT NULL DEFAULT current_timestamp(6) COMMENT 'UTC instant when the provider persisted the validated preview plan. Format: UTC date-time with microsecond precision Rules: May be used with owner_person_id for server-side lifecycle inspection.';

ALTER TABLE `accounting_schema_metadata`
  COMMENT='Track the singleton version and latest completed block of the append-only Accounting migration ledger.',
  MODIFY COLUMN `singleton` tinyint(3) unsigned NOT NULL COMMENT 'Fixed singleton key for the one schema-version record.',
  MODIFY COLUMN `schema_version` int(10) unsigned NOT NULL COMMENT 'Number of the latest migration block completed by the runner.',
  MODIFY COLUMN `last_migration` varchar(160) NOT NULL COMMENT 'Label of the latest migration block completed by the runner.',
  MODIFY COLUMN `updated_at` datetime(6) NOT NULL DEFAULT current_timestamp(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'UTC time the migration runner last advanced the recorded version.';

ALTER TABLE `accounting_transaction_import_items`
  COMMENT='Store each transaction group and its complete canonical context, validation outcome, and optional ledger identity within a resumable import job. One row: One source transaction external ID grouped from one or more canonical line records in one logical import job. Rules: The composite key makes each transaction external ID unique within a job. Exceptions retain complete canonical transaction context and do not invalidate successful groups.',
  MODIFY COLUMN `import_job_id` char(36) NOT NULL COMMENT 'Opaque stable identifier of the owner-scoped logical transaction import job. Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `transaction_external_id` varchar(128) NOT NULL COMMENT 'Stable source transaction identifier within source_system and this job. Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `canonical_sha256` char(64) NOT NULL COMMENT 'Integrity digest of the complete grouped canonical transaction context. Format: lowercase hexadecimal SHA-256 Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `canonical_json` longtext NOT NULL COMMENT 'Exact canonical line records grouped for the transaction, retained for validation and exception correction. Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `resolved_json` longtext NULL DEFAULT NULL COMMENT 'Provider-resolved accounting representation for a valid staged or reused transaction. Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `source_record_count` int(10) unsigned NOT NULL COMMENT 'Immutable number of original source records represented by this transaction group, independent of accounting lines added or removed during exception correction. Rules: Use only within the authenticated owner-scoped provider workflow. Exception correction may change canonical accounting line count without changing this original-source reconciliation count.',
  MODIFY COLUMN `item_status` enum('staged','reused','exception','committed','deleted') NOT NULL COMMENT 'Provider-owned outcome for this transaction group: staged, reused, exception, committed, or explicitly deleted later. Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `ledger_transaction_id` bigint(20) NULL DEFAULT NULL COMMENT 'Optional owner-scoped ledger transaction created or reused by this import group. Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `errors_json` longtext NULL DEFAULT NULL COMMENT 'Structured provider validation exceptions and any explicit user exclusion disposition for this complete canonical transaction context. Rules: Use only within the authenticated owner-scoped provider workflow. A USER_EXCLUDED entry records the user''s reason and decision time without discarding the original validation errors.',
  MODIFY COLUMN `created_at` datetime(6) NOT NULL DEFAULT current_timestamp(6) COMMENT 'UTC instant when this provider-owned row was created. Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `updated_at` datetime(6) NOT NULL DEFAULT current_timestamp(6) COMMENT 'UTC instant of the latest provider-owned change to this row. Rules: Use only within the authenticated owner-scoped provider workflow.';

ALTER TABLE `accounting_transaction_import_jobs`
  COMMENT='Own one durable, resumable, source-neutral transaction import from source-file identity through explicit preview and commit. One row: One owner-scoped logical import job with a stable source identity, final expected record count, lifecycle state, and optional committed result. Rules: The expected record count and source identity are immutable after creation. A job is committed only after all expected records reconcile and the exact preview is explicitly committed.',
  MODIFY COLUMN `import_job_id` char(36) NOT NULL COMMENT 'Opaque stable identifier of the owner-scoped logical transaction import job. Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `owner_person_id` int(11) NOT NULL COMMENT 'Person whose private ledger owns this import job. Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `client_request_id` varchar(128) NOT NULL COMMENT 'Stable caller-supplied idempotency key for creating the logical job. Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `source_system` varchar(32) NOT NULL COMMENT 'Stable external-system namespace used with transaction and optional line external IDs for deduplication. Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `source_file_sha256` char(64) NOT NULL COMMENT 'SHA-256 identity of the complete source file represented by this logical job. Format: lowercase hexadecimal SHA-256 Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `source_file_name` varchar(1024) NULL DEFAULT NULL COMMENT 'Optional informational source filename; it is not the source-file identity. Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `expected_record_count` bigint(20) unsigned NOT NULL COMMENT 'Final number of canonical source line records expected across every chunk and correction. Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `job_status` enum('receiving','review_ready','committed') NOT NULL DEFAULT 'receiving' COMMENT 'Provider-owned lifecycle state of the logical import job. Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `preview_sha256` char(64) NULL DEFAULT NULL COMMENT 'Digest binding the latest complete provider preview to its explicit commit. Format: lowercase hexadecimal SHA-256 Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `result_json` longtext NULL DEFAULT NULL COMMENT 'Stored bounded final job summary used for idempotent commit replay. Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `committed_at` datetime(6) NULL DEFAULT NULL COMMENT 'UTC instant when the entire logical import job committed. Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `created_at` datetime(6) NOT NULL DEFAULT current_timestamp(6) COMMENT 'UTC instant when this provider-owned row was created. Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `updated_at` datetime(6) NOT NULL DEFAULT current_timestamp(6) COMMENT 'UTC instant of the latest provider-owned change to this row. Rules: Use only within the authenticated owner-scoped provider workflow.';

ALTER TABLE `accounting_transaction_import_requests`
  COMMENT='Record stable idempotency receipts for each import chunk and corrected-exception retry. One row: One named request payload accepted for one import job and request kind. Rules: Reusing a request ID with a different payload digest is rejected. Replaying the same request ID and payload is side-effect free.',
  MODIFY COLUMN `import_job_id` char(36) NOT NULL COMMENT 'Opaque stable identifier of the owner-scoped logical transaction import job. Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `request_kind` enum('chunk','exception_retry') NOT NULL COMMENT 'Whether this idempotency receipt covers a normal chunk or a corrected exception retry. Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `request_id` varchar(128) NOT NULL COMMENT 'Stable caller-supplied idempotency key within one job and request kind. Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `payload_sha256` char(64) NOT NULL COMMENT 'Integrity digest binding this request ID to its exact canonical payload. Format: lowercase hexadecimal SHA-256 Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `record_count` int(10) unsigned NOT NULL COMMENT 'Number of canonical source records carried by this accepted request payload. Rules: Use only within the authenticated owner-scoped provider workflow.',
  MODIFY COLUMN `created_at` datetime(6) NOT NULL DEFAULT current_timestamp(6) COMMENT 'UTC instant when this provider-owned row was created. Rules: Use only within the authenticated owner-scoped provider workflow.';

ALTER TABLE `api_tokens`
  COMMENT='Store revocable owner-scoped bearer credentials for Accounting API and MCP clients.',
  MODIFY COLUMN `api_token_id` bigint(20) NOT NULL AUTO_INCREMENT COMMENT 'Stable identifier for this credential record.',
  MODIFY COLUMN `owner_person_id` int(11) NOT NULL COMMENT 'Person whose Accounting API access this credential authorizes.',
  MODIFY COLUMN `token_name` varchar(128) NOT NULL COMMENT 'User-facing label for identifying and revoking this credential.',
  MODIFY COLUMN `token_prefix` varchar(20) NOT NULL COMMENT 'Non-secret prefix shown when listing tokens.',
  MODIFY COLUMN `token_hash` binary(32) NOT NULL COMMENT 'SHA-256 of a 256-bit random bearer token; the plaintext token is not stored.',
  MODIFY COLUMN `expires_at` datetime(6) NULL DEFAULT NULL COMMENT 'UTC expiration time, or null for a token without a scheduled expiration.',
  MODIFY COLUMN `last_used_at` datetime(6) NULL DEFAULT NULL COMMENT 'UTC time this credential was last accepted, or null if never used.',
  MODIFY COLUMN `revoked_at` datetime(6) NULL DEFAULT NULL COMMENT 'UTC time this credential was revoked, or null while active.',
  MODIFY COLUMN `created_at` datetime(6) NOT NULL DEFAULT current_timestamp(6) COMMENT 'UTC time this credential was created.';

ALTER TABLE `accounts`
  COMMENT='Store the user-defined accounts that receive double-entry line items. One row: One account belonging to one person''s ledger. Rules: Every account has an explicitly chosen type and currency. New users begin with no accounts; there is no implied root account or base currency. Only posted transaction line items contribute to displayed balances. Placeholder accounts organize the hierarchy and cannot receive transaction line items or balance assertions.',
  MODIFY COLUMN `account_id` int(11) NOT NULL AUTO_INCREMENT COMMENT 'Stable identifier for the account.',
  MODIFY COLUMN `owner_person_id` int(11) NOT NULL COMMENT 'Person whose ledger owns the account.',
  MODIFY COLUMN `AccountName` text NOT NULL COMMENT 'Human-facing local account name within its parent.',
  MODIFY COLUMN `description` text NULL DEFAULT NULL COMMENT 'Optional human-facing explanation of the account''s purpose.',
  MODIFY COLUMN `is_placeholder` tinyint(1) NOT NULL DEFAULT 0 COMMENT 'Whether the account is an organizational placeholder that cannot receive postings. Format: Boolean: 0 is postable and 1 is a placeholder. Rules: Placeholder accounts cannot receive transaction line items or balance assertions. Values: 0: Ordinary postable account. 1: Non-postable placeholder account.',
  MODIFY COLUMN `parent_account_id` int(11) NULL DEFAULT NULL COMMENT 'Optional parent account in the same user''s account hierarchy.',
  MODIFY COLUMN `AccountType` enum('asset','liability','income','expense','equity') NOT NULL COMMENT 'Accounting classification controlling the account''s role: asset, liability, income, expense, or equity.',
  MODIFY COLUMN `account_currency_id` int(11) NOT NULL COMMENT 'Currency in whose native units every line item posted to this account is stored.',
  MODIFY COLUMN `archived_at` datetime NULL DEFAULT NULL COMMENT 'Time the account was archived; null means active.',
  MODIFY COLUMN `source_system` varchar(32) NULL DEFAULT NULL COMMENT 'Optional external system namespace used for idempotent imports.',
  MODIFY COLUMN `source_id` varchar(128) NULL DEFAULT NULL COMMENT 'Optional identifier within source_system used for idempotent imports.';

ALTER TABLE `currencies`
  COMMENT='Define global and user-owned currencies, securities, commodities, and custom units with the scale used to interpret integer native amounts. One row: One globally available or user-owned accounting unit. Rules: Amounts are stored as integers; divide by 10 raised to scale only for human display. A NULL owner_person_id identifies a global catalog row; a non-NULL owner identifies a private user-created unit. The application stores zero in scope_owner_person_id for global units and the owner person identifier for private units. A unit''s scale must not change after accounting amounts reference it.',
  MODIFY COLUMN `currency_id` int(11) NOT NULL AUTO_INCREMENT COMMENT 'Stable identifier referenced by accounts, transactions, and exchange rates.',
  MODIFY COLUMN `owner_person_id` int(11) NULL DEFAULT NULL COMMENT 'Person who owns this private unit; NULL identifies a globally available catalog unit. Rules: Users may access global units and units bearing their own person identifier, never another user''s private units.',
  MODIFY COLUMN `CurrencyAbbreviation` varchar(50) NOT NULL COMMENT 'Human-facing currency code or unit abbreviation.',
  MODIFY COLUMN `display_name` varchar(255) NOT NULL COMMENT 'Full human-facing name for the currency, security, commodity, or custom unit.',
  MODIFY COLUMN `currency_type` enum('iso_4217','crypto','security','commodity','custom') NOT NULL DEFAULT 'iso_4217' COMMENT 'Semantic class of accounting unit, distinguishing ISO 4217 currencies, crypto assets, securities, commodities, and custom units. Values: iso_4217: System-defined ISO 4217 currency or official unit-of-account code. crypto: Cryptocurrency or a native subdivision of one. security: Stock, mutual fund, exchange-traded fund, or another security measured in shares. commodity: Physical or financial commodity measured in its native quantity. custom: User-defined accounting unit not covered by the other classes.',
  MODIFY COLUMN `scale` tinyint(3) unsigned NOT NULL DEFAULT 2 COMMENT 'Count of decimal places used to display one integer native-unit amount.',
  MODIFY COLUMN `scope_owner_person_id` int(11) NOT NULL DEFAULT 0 COMMENT 'Stored uniqueness scope: zero for global units and owner_person_id for private units. Rules: The application maintains this implementation field when it creates a private unit; it enforces per-owner code uniqueness and is not user input.';

ALTER TABLE `line_items`
  COMMENT='Store the signed account postings that make up double-entry transactions. One row: One signed posting to one account within one transaction. Rules: amount_units is a signed integer in the referenced account''s currency. value_units is the signed value in the containing transaction''s valuation currency; with nonzero amount and value it determines this line''s implied exchange rate, while zero value may record a quantity-only adjustment. Every transaction requires at least two line items, except that a zero-value quantity adjustment may contain one foreign-currency line with a nonzero amount and zero value. The application centrally validates that transaction values sum exactly to zero in the valuation currency.',
  MODIFY COLUMN `line_item_id` bigint(20) NOT NULL AUTO_INCREMENT COMMENT 'Stable identifier for the posting.',
  MODIFY COLUMN `transaction_id` bigint(20) NOT NULL COMMENT 'Transaction containing this posting.',
  MODIFY COLUMN `amount_units` bigint(20) NOT NULL COMMENT 'Signed integer amount in the referenced account''s smallest native currency units. Units: Signed integer native units interpreted using the referenced account currency''s scale. Format: base-10 integer',
  MODIFY COLUMN `value_units` bigint(20) NULL DEFAULT NULL COMMENT 'Signed value of this posting in the containing transaction''s valuation currency. Units: Signed integer valuation units interpreted using the transaction valuation currency''s scale. Format: base-10 integer Rules: For native-currency lines this equals amount_units. For foreign-currency lines with nonzero amount and value, their ratio is the line''s exchange rate. A foreign-currency line with a nonzero amount and zero value is a quantity-only adjustment and has no exchange rate.',
  MODIFY COLUMN `memo` text NULL DEFAULT NULL COMMENT 'Optional explanation specific to this posting.',
  MODIFY COLUMN `account_id` int(11) NOT NULL COMMENT 'Account receiving this posting.',
  MODIFY COLUMN `reconciliation_state` enum('unreconciled','cleared','reconciled') NOT NULL DEFAULT 'unreconciled' COMMENT 'Whether the posting is unreconciled, cleared, or reconciled.',
  MODIFY COLUMN `reconciled_at` date NULL DEFAULT NULL COMMENT 'Calendar date on which the posting was reconciled, when applicable.',
  MODIFY COLUMN `source_id` varchar(128) NULL DEFAULT NULL COMMENT 'Optional source identifier unique within the containing transaction.';

ALTER TABLE `lineitems_tags_join`
  COMMENT='Associate reusable user-owned tags with transaction line items. One row: One association between one line item and one tag. Rules: Deleting a line item or tag deletes its associations.',
  MODIFY COLUMN `tagged_line_item_id` bigint(20) NOT NULL COMMENT 'Line item receiving the tag.',
  MODIFY COLUMN `tag_id` int(11) NOT NULL COMMENT 'Tag assigned to the line item.';

ALTER TABLE `people2_people`
  COMMENT='Store minimal local identity and password-verifier data for Accounting owners.',
  MODIFY COLUMN `person_id` int(11) NOT NULL AUTO_INCREMENT COMMENT 'Stable local person identifier used to scope owned Accounting records.',
  MODIFY COLUMN `Name` varchar(100) NOT NULL COMMENT 'Human-facing name for this person.',
  MODIFY COLUMN `OwnerEmail` varchar(255) NOT NULL COMMENT 'Unique email identifier used for local account sign-in.',
  MODIFY COLUMN `OwnerPasscode` varchar(255) NOT NULL COMMENT 'Scrypt password hash used to verify sign-in; never plaintext.',
  MODIFY COLUMN `EnteredAt` datetime(6) NOT NULL DEFAULT current_timestamp(6) COMMENT 'UTC time this local person record was created.',
  MODIFY COLUMN `UpdatedAt` datetime(6) NOT NULL DEFAULT current_timestamp(6) ON UPDATE CURRENT_TIMESTAMP(6) COMMENT 'UTC time this local person record was last changed.';

ALTER TABLE `tags`
  COMMENT='Store reusable key-value labels owned by one user for classifying line items. One row: One unique tag key and value in one person''s ledger. Rules: A key-value pair is unique within one person''s ledger.',
  MODIFY COLUMN `tag_id` int(11) NOT NULL AUTO_INCREMENT COMMENT 'Stable identifier for the tag.',
  MODIFY COLUMN `owner_person_id` int(11) NOT NULL COMMENT 'Person whose ledger owns the tag.',
  MODIFY COLUMN `tag_key` varchar(50) NOT NULL COMMENT 'Normalized tag category key.',
  MODIFY COLUMN `tag_value` text NOT NULL COMMENT 'Human-facing value within the tag key.';

ALTER TABLE `transactions`
  COMMENT='Store double-entry accounting transaction headers and lifecycle state. One row: One dated accounting event composed of two or more signed line items. Rules: Posted transactions must balance exactly to zero in valuation_currency_id. A transaction and all accounts it uses must belong to the same person. Draft, posted, and voided are explicit states; posted is never inferred from dates.',
  MODIFY COLUMN `transaction_id` bigint(20) NOT NULL AUTO_INCREMENT COMMENT 'Stable identifier for the transaction.',
  MODIFY COLUMN `owner_person_id` int(11) NOT NULL COMMENT 'Person whose ledger owns the transaction.',
  MODIFY COLUMN `EnteredAt` datetime NOT NULL DEFAULT current_timestamp() COMMENT 'Time the transaction row was first recorded.',
  MODIFY COLUMN `UpdatedAt` datetime NULL DEFAULT current_timestamp() ON UPDATE CURRENT_TIMESTAMP() COMMENT 'Time the transaction row was last changed.',
  MODIFY COLUMN `description` text NULL DEFAULT NULL COMMENT 'Optional human explanation of the complete transaction.',
  MODIFY COLUMN `valuation_currency_id` int(11) NOT NULL COMMENT 'Currency in which the signed line-item values must sum exactly to zero.',
  MODIFY COLUMN `TransactionState` enum('draft','posted','voided') NOT NULL DEFAULT 'draft' COMMENT 'Lifecycle state: draft, posted, or voided.',
  MODIFY COLUMN `TransactionDate` date NOT NULL COMMENT 'Accounting calendar date of the transaction. Format: YYYY-MM-DD accounting calendar date without a time zone',
  MODIFY COLUMN `reversal_of_transaction_id` bigint(20) NULL DEFAULT NULL COMMENT 'Optional earlier transaction reversed by this transaction.',
  MODIFY COLUMN `source_system` varchar(32) NULL DEFAULT NULL COMMENT 'Optional external system namespace used for idempotent imports.',
  MODIFY COLUMN `source_id` varchar(128) NULL DEFAULT NULL COMMENT 'Optional identifier within source_system used for idempotent imports.',
  MODIFY COLUMN `source_fingerprint` char(64) NULL DEFAULT NULL COMMENT 'SHA-256 fingerprint of normalized imported transaction content used to reject conflicting retries. Format: lowercase hexadecimal SHA-256 Rules: Matching source identifiers may be reused only when this fingerprint also matches.';

ALTER TABLE `xrates`
  COMMENT='Store exact rational exchange rates for transactions plus timestamped reference rates such as security and mutual-fund market prices. One row: One exact ratio converting positive source units to positive target units. Rules: Transaction rates use positive integer ratios rather than floating-point decimals. Convert a signed from-currency amount to target native units by multiplying by to_units and dividing by from_units. Each foreign account currency used by a transaction needs exactly one rate into its valuation currency. Reference rates never determine posted accounting values unless explicitly copied into a transaction rate.',
  MODIFY COLUMN `xrate_id` int(11) NOT NULL AUTO_INCREMENT COMMENT 'Stable identifier for the exchange rate.',
  MODIFY COLUMN `owner_person_id` int(11) NOT NULL COMMENT 'Person whose ledger owns the rate.',
  MODIFY COLUMN `xrate_type` enum('transaction','reference') NOT NULL DEFAULT 'reference' COMMENT 'Whether the rate is attached to a transaction or is reference-only.',
  MODIFY COLUMN `ValidAt` datetime NULL DEFAULT NULL COMMENT 'UTC time at which a reference rate applies; null for transaction rates.',
  MODIFY COLUMN `transaction_id` bigint(20) NULL DEFAULT NULL COMMENT 'Transaction using this exact rate; null for reference rates.',
  MODIFY COLUMN `from_units` bigint(20) NOT NULL COMMENT 'Positive integer source-currency units in the exact conversion ratio. Units: Positive integer native units interpreted using from_currency_id''s scale. Format: base-10 integer ratio denominator',
  MODIFY COLUMN `from_currency_id` int(11) NOT NULL COMMENT 'Source currency of the ratio.',
  MODIFY COLUMN `to_units` bigint(20) NOT NULL COMMENT 'Positive integer target-currency units in the exact conversion ratio. Units: Positive integer native units interpreted using to_currency_id''s scale. Format: base-10 integer ratio numerator',
  MODIFY COLUMN `to_currency_id` int(11) NOT NULL COMMENT 'Target currency, which must be the transaction valuation currency for transaction rates.';

SET SESSION foreign_key_checks = @accounting_previous_fk_checks;

-- end migration 0016

-- migration 0015: add-data-deletion-plans
-- writer downtime: not required; destructive data actions must remain
-- unavailable until this migration completes.
-- deployment order: apply before exposing import_restart or user_delete plans.
-- locking: the enum change requires a brief metadata lock on the short-lived
-- accounting_import_plans workflow table.
-- recovery: restore the verified pre-migration backup if rollback is required.

ALTER TABLE accounting_import_plans
  MODIFY import_kind
    ENUM('account_tree','transactions','account_delete','transaction_delete','import_restart','user_delete') NOT NULL;

-- end migration 0015

-- migration 0014: store-line-valuation-values
-- writer downtime: not required; the nullable column is additive.
-- deployment order: apply before accepting imports with distinct per-line
-- exchange rates.
-- locking: adding the column requires a brief metadata lock on line_items.
-- recovery: the new column is nullable and does not alter existing amounts;
-- restore the verified pre-migration backup if rollback is required.

ALTER TABLE line_items
  ADD COLUMN IF NOT EXISTS value_units BIGINT NULL AFTER amount_units;

-- Native-currency values are exact and can be populated without rounding.
UPDATE line_items li
JOIN accounts a ON a.account_id = li.account_id
JOIN transactions t ON t.transaction_id = li.transaction_id
   SET li.value_units = li.amount_units
 WHERE li.value_units IS NULL
   AND a.account_currency_id = t.valuation_currency_id;

-- end migration 0014

-- migration 0013: add-transaction-deletion-plans
-- writer downtime: not required; transaction deletion must remain unavailable
-- until this migration completes.
-- deployment order: apply before exposing preview_delete_transactions or
-- commit_delete_transactions.
-- locking: both enum changes require brief metadata locks on operational
-- workflow tables; ledger tables are not rewritten.
-- recovery: restore the verified pre-migration backup if rollback is required.

ALTER TABLE accounting_import_plans
  MODIFY import_kind
    ENUM('account_tree','transactions','account_delete','transaction_delete') NOT NULL;

ALTER TABLE accounting_transaction_import_items
  MODIFY item_status
    ENUM('staged','reused','exception','committed','deleted') NOT NULL;

-- end migration 0013

-- migration 0012: add-resumable-transaction-import-jobs
-- writer downtime: not required; these are independent operational staging
-- tables and do not change existing ledger rows.
-- deployment order: apply before exposing the resumable transaction-import
-- MCP tools.
-- locking: creation takes brief metadata locks only.
-- recovery: restore the verified pre-migration backup if rollback is required;
-- staged jobs may otherwise be dropped without changing committed ledger data.

CREATE TABLE IF NOT EXISTS accounting_transaction_import_jobs (
  import_job_id CHAR(36) NOT NULL,
  owner_person_id INT NOT NULL,
  client_request_id VARCHAR(128) NOT NULL,
  source_system VARCHAR(32) NOT NULL,
  source_file_sha256 CHAR(64) NOT NULL,
  source_file_name VARCHAR(1024) NULL,
  expected_record_count BIGINT UNSIGNED NOT NULL,
  job_status ENUM('receiving','review_ready','committed') NOT NULL DEFAULT 'receiving',
  preview_sha256 CHAR(64) NULL,
  result_json LONGTEXT NULL,
  committed_at DATETIME(6) NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (import_job_id),
  UNIQUE KEY accounting_transaction_import_jobs_owner_request_UQ
    (owner_person_id, client_request_id),
  KEY accounting_transaction_import_jobs_owner_status_IDX
    (owner_person_id, job_status, updated_at),
  CONSTRAINT accounting_transaction_import_jobs_owner_FK
    FOREIGN KEY (owner_person_id) REFERENCES people2_people (person_id)
    ON UPDATE RESTRICT ON DELETE CASCADE
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_general_ci
  COMMENT='One durable source-file transaction import across idempotent chunks';

CREATE TABLE IF NOT EXISTS accounting_transaction_import_items (
  import_job_id CHAR(36) NOT NULL,
  transaction_external_id VARCHAR(128) NOT NULL,
  canonical_sha256 CHAR(64) NOT NULL,
  canonical_json LONGTEXT NOT NULL,
  resolved_json LONGTEXT NULL,
  source_record_count INT UNSIGNED NOT NULL,
  item_status ENUM('staged','reused','exception','committed') NOT NULL,
  ledger_transaction_id BIGINT NULL,
  errors_json LONGTEXT NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (import_job_id, transaction_external_id),
  KEY accounting_transaction_import_items_ledger_IDX (ledger_transaction_id),
  KEY accounting_transaction_import_items_job_status_IDX
    (import_job_id, item_status, transaction_external_id),
  CONSTRAINT accounting_transaction_import_items_job_FK
    FOREIGN KEY (import_job_id) REFERENCES accounting_transaction_import_jobs (import_job_id)
    ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT accounting_transaction_import_items_transaction_FK
    FOREIGN KEY (ledger_transaction_id) REFERENCES transactions (transaction_id)
    ON UPDATE RESTRICT ON DELETE RESTRICT
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_general_ci
  COMMENT='Canonical transaction groups staged, reused, or retained as exceptions';

CREATE TABLE IF NOT EXISTS accounting_transaction_import_requests (
  import_job_id CHAR(36) NOT NULL,
  request_kind ENUM('chunk','exception_retry') NOT NULL,
  request_id VARCHAR(128) NOT NULL,
  payload_sha256 CHAR(64) NOT NULL,
  record_count INT UNSIGNED NOT NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (import_job_id, request_kind, request_id),
  CONSTRAINT accounting_transaction_import_requests_job_FK
    FOREIGN KEY (import_job_id) REFERENCES accounting_transaction_import_jobs (import_job_id)
    ON UPDATE RESTRICT ON DELETE CASCADE
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_general_ci
  COMMENT='Idempotency receipts for import chunks and corrected exception retries';

-- end migration 0012

-- migration 0011: add-account-deletion-plans
-- writer downtime: not required; this extends the closed workflow-kind set used
-- by short-lived confirmation plans.
-- deployment order: apply before exposing preview_delete_account or
-- commit_delete_account.
-- locking: changing the enum requires a brief metadata lock on the import-plan
-- table.
-- recovery: restore the verified pre-migration backup if rollback is required.

ALTER TABLE accounting_import_plans
  MODIFY import_kind ENUM('account_tree','transactions','account_delete') NOT NULL;

-- end migration 0011

-- migration 0010: complete-durable-import-plan-workflow
-- writer downtime: not required; import plans are short-lived operational
-- records, but importing should be paused while this migration runs.
-- deployment order: apply this migration before restarting API versions that
-- return durable dry-run summaries and invalidation states.
-- locking: the plan table is altered twice and requires brief metadata locks.
-- recovery: restore the verified pre-migration backup if rollback is needed.

ALTER TABLE accounting_import_plans
  ADD COLUMN IF NOT EXISTS plan_status
    ENUM('ready','committed','invalidated') NULL AFTER import_kind,
  ADD COLUMN IF NOT EXISTS preview_sha256 CHAR(64) NULL AFTER payload_sha256,
  ADD COLUMN IF NOT EXISTS summary_json LONGTEXT NULL AFTER payload_json,
  ADD COLUMN IF NOT EXISTS invalidated_at DATETIME(6) NULL AFTER committed_at,
  ADD COLUMN IF NOT EXISTS invalidation_code VARCHAR(64) NULL AFTER invalidated_at;

UPDATE accounting_import_plans
   SET invalidated_at = CASE
         WHEN committed_at IS NULL THEN COALESCE(invalidated_at, CURRENT_TIMESTAMP(6))
         ELSE invalidated_at
       END,
       invalidation_code = CASE
         WHEN committed_at IS NULL THEN COALESCE(invalidation_code, 'SCHEMA_UPGRADE_REQUIRES_NEW_DRY_RUN')
         ELSE invalidation_code
       END,
       plan_status = CASE
         WHEN committed_at IS NULL THEN 'invalidated'
         ELSE 'committed'
       END
 WHERE plan_status IS NULL;

UPDATE accounting_import_plans
   SET preview_sha256 = COALESCE(preview_sha256, payload_sha256),
       summary_json = COALESCE(summary_json, CASE import_kind
         WHEN 'account_tree' THEN
           '{"accountsCreated":0,"accountsReused":0,"currenciesCreated":0,"currenciesReused":0,"rejectedRows":0}'
         ELSE
           '{"transactionsCreated":0,"transactionsReused":0,"lineItemsCreated":0,"lineItemsReused":0,"rejectedTransactions":0}'
       END)
 WHERE preview_sha256 IS NULL OR summary_json IS NULL;

ALTER TABLE accounting_import_plans
  MODIFY plan_status ENUM('ready','committed','invalidated') NOT NULL,
  MODIFY preview_sha256 CHAR(64) NOT NULL,
  MODIFY summary_json LONGTEXT NOT NULL,
  DROP COLUMN IF EXISTS item_count;

-- end migration 0010

-- migration 0009: add-durable-import-plans
-- writer downtime: not required; the transaction fingerprint is nullable for
-- existing rows and the plan table is independent operational metadata.
-- deployment order: apply this migration before restarting the API version
-- that exposes transaction import dry runs and plan confirmation.
-- locking: adding the nullable transaction column requires a metadata lock;
-- creating the new table does not rewrite accounting rows.
-- recovery: the new table and nullable column are non-destructive. Restore the
-- verified pre-migration backup if this schema version must be rolled back.

ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS source_fingerprint CHAR(64) NULL AFTER source_id;

CREATE TABLE IF NOT EXISTS accounting_import_plans (
  import_plan_id CHAR(36) NOT NULL,
  owner_person_id INT NOT NULL,
  import_kind ENUM('account_tree','transactions') NOT NULL,
  source_system VARCHAR(32) NULL,
  payload_sha256 CHAR(64) NOT NULL,
  payload_json LONGTEXT NOT NULL,
  item_count INT UNSIGNED NOT NULL,
  expires_at DATETIME(6) NOT NULL,
  committed_at DATETIME(6) NULL,
  result_json LONGTEXT NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (import_plan_id),
  KEY accounting_import_plans_owner_created_IDX
    (owner_person_id, created_at, import_plan_id),
  KEY accounting_import_plans_expires_IDX (expires_at),
  CONSTRAINT accounting_import_plans_owner_FK
    FOREIGN KEY (owner_person_id) REFERENCES people2_people (person_id)
    ON UPDATE RESTRICT ON DELETE CASCADE
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_general_ci
  COMMENT='Durable validated accounting imports awaiting explicit confirmation';

-- end migration 0009

-- migration 0008: add-user-owned-currencies
-- writer downtime: required while the API changes currency reads from a
-- global catalog to the authenticated user's global-plus-private catalog.
-- deployment order: apply this migration before restarting the API version
-- that reads currency ownership, display names, and semantic types.
-- locking: currencies is small, but its ALTER statements require metadata
-- locks and rebuild its uniqueness rule.
-- recovery: restore the verified pre-migration backup if the application must
-- be rolled back; changing scale remains outside this migration.

ALTER TABLE currencies
  ADD COLUMN IF NOT EXISTS owner_person_id INT NULL AFTER currency_id,
  ADD COLUMN IF NOT EXISTS display_name VARCHAR(255) NULL AFTER CurrencyAbbreviation,
  ADD COLUMN IF NOT EXISTS currency_type
    ENUM('iso_4217','crypto','security','commodity','custom')
    NOT NULL DEFAULT 'iso_4217' AFTER display_name;

UPDATE currencies
   SET display_name = CurrencyAbbreviation
 WHERE display_name IS NULL;

UPDATE currencies
   SET currency_type = 'crypto'
 WHERE CurrencyAbbreviation IN ('BTC', 'BTC satoshi');

ALTER TABLE currencies
  MODIFY COLUMN display_name VARCHAR(255) NOT NULL,
  ADD COLUMN scope_owner_person_id INT NOT NULL DEFAULT 0,
  DROP INDEX currencies_unique,
  ADD UNIQUE KEY currencies_scope_code_UQ
    (scope_owner_person_id, CurrencyAbbreviation),
  ADD KEY currencies_owner_type_IDX
    (owner_person_id, currency_type, CurrencyAbbreviation),
  ADD CONSTRAINT currencies_owner_FK
    FOREIGN KEY (owner_person_id) REFERENCES people2_people (person_id)
    ON UPDATE RESTRICT ON DELETE RESTRICT;

-- end migration 0008

-- migration 0007: add-account-description-and-placeholder
-- writer downtime: not required; both columns have backward-compatible
-- defaults and existing accounts remain ordinary postable accounts.
-- deployment order: apply this migration before restarting the API version
-- that reads and writes account descriptions and placeholder state.
-- locking: a metadata lock is required while MariaDB alters accounts.
-- recovery: both additions are non-destructive; restore the pre-migration
-- backup if the application must be rolled back to the prior schema.

ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS description TEXT NULL AFTER AccountName,
  ADD COLUMN IF NOT EXISTS is_placeholder TINYINT(1) NOT NULL DEFAULT 0 AFTER description;

-- end migration 0007

-- migration 0006: add-user-api-tokens
-- writer downtime: not required; this creates an independent table used only
-- by the new MCP endpoint.
-- deployment order: apply this migration before restarting the API with MCP
-- enabled, because bearer-token authentication reads this table.
-- locking: brief metadata locks occur while MariaDB creates the table and keys.
-- recovery: revoke or drop API tokens if the MCP integration must be disabled;
-- restoring the pre-migration backup is not required for ledger data.

CREATE TABLE IF NOT EXISTS api_tokens (
  api_token_id BIGINT NOT NULL AUTO_INCREMENT,
  owner_person_id INT NOT NULL,
  token_name VARCHAR(128) NOT NULL,
  token_prefix VARCHAR(20) NOT NULL COMMENT 'Non-secret prefix shown when listing tokens',
  token_hash BINARY(32) NOT NULL COMMENT 'SHA-256 of a 256-bit random bearer token',
  expires_at DATETIME(6) NULL,
  last_used_at DATETIME(6) NULL,
  revoked_at DATETIME(6) NULL,
  created_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  PRIMARY KEY (api_token_id),
  UNIQUE KEY api_tokens_hash_UQ (token_hash),
  KEY api_tokens_owner_created_IDX (owner_person_id, created_at, api_token_id),
  CONSTRAINT api_tokens_owner_FK
    FOREIGN KEY (owner_person_id) REFERENCES people2_people (person_id)
    ON UPDATE CASCADE ON DELETE CASCADE
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_general_ci
  COMMENT='Revocable long-lived bearer credentials for MCP and API clients';

-- end migration 0006

-- migration 0005: remove-book-currency-default
-- writer downtime: not required; the API does not need the profile table after
-- this release, and no ledger entries or accounts depend on it.
-- deployment order: restart the version-5 API before applying this migration;
-- the new API works before and after the table is removed.
-- locking: brief metadata locks while the account default is removed and the
-- obsolete profile table is dropped.
-- recovery: restore the pre-migration backup only if the old currency preference
-- is needed; no accounting entries or account currencies are changed.

ALTER TABLE accounts
  MODIFY AccountType ENUM('asset','liability','income','expense','equity') NOT NULL;

DROP TABLE IF EXISTS accounting_profiles;

-- end migration 0005

-- migration 0004: add-account-balance-assertions
-- writer downtime: not required; this creates an independent empty table.
-- locking: brief metadata locks occur while MariaDB creates the table and keys.
-- recovery: the CREATE TABLE is idempotent and may be rerun after inspection.

CREATE TABLE IF NOT EXISTS account_balance_assertions (
  account_balance_assertion_id BIGINT NOT NULL AUTO_INCREMENT,
  owner_person_id INT NOT NULL,
  account_id INT NOT NULL,
  balance_date DATE NOT NULL COMMENT 'Known balance at the end of this date',
  known_balance_units BIGINT NOT NULL COMMENT 'Native smallest units of the account currency',
  PRIMARY KEY (account_balance_assertion_id),
  UNIQUE KEY account_balance_assertions_account_date_UQ (account_id, balance_date),
  KEY account_balance_assertions_owner_date_IDX (owner_person_id, balance_date, account_id),
  CONSTRAINT account_balance_assertions_owner_FK
    FOREIGN KEY (owner_person_id) REFERENCES people2_people (person_id)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT account_balance_assertions_account_FK
    FOREIGN KEY (account_id) REFERENCES accounts (account_id)
    ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_general_ci
  COMMENT='User-entered end-of-day balances used to reconcile the derived ledger';

-- end migration 0004

-- migration 0003: expand-and-seed-currencies
-- writer downtime: not required; the currencies table is small.
-- locking: one brief metadata lock while widening the identifier column.
-- recovery: the ALTER and upsert are idempotent and may be rerun after inspection.
-- source: ISO 4217 List One published 2026-01-01 by SIX, the official
-- maintenance agency. Codes whose official minor unit is N.A. are omitted
-- rather than inaccurately treating them as whole-unit commodities.

ALTER TABLE currencies
  MODIFY CurrencyAbbreviation VARCHAR(50) NOT NULL;

INSERT INTO currencies (CurrencyAbbreviation, scale)
VALUES
  ('AED', 2),
  ('AFN', 2),
  ('ALL', 2),
  ('AMD', 2),
  ('AOA', 2),
  ('ARS', 2),
  ('AUD', 2),
  ('AWG', 2),
  ('AZN', 2),
  ('BAM', 2),
  ('BBD', 2),
  ('BDT', 2),
  ('BHD', 3),
  ('BIF', 0),
  ('BMD', 2),
  ('BND', 2),
  ('BOB', 2),
  ('BOV', 2),
  ('BRL', 2),
  ('BSD', 2),
  ('BTC', 8),
  ('BTC satoshi', 0),
  ('BTN', 2),
  ('BWP', 2),
  ('BYN', 2),
  ('BZD', 2),
  ('CAD', 2),
  ('CDF', 2),
  ('CHE', 2),
  ('CHF', 2),
  ('CHW', 2),
  ('CLF', 4),
  ('CLP', 0),
  ('CNY', 2),
  ('COP', 2),
  ('COU', 2),
  ('CRC', 2),
  ('CUP', 2),
  ('CVE', 2),
  ('CZK', 2),
  ('DJF', 0),
  ('DKK', 2),
  ('DOP', 2),
  ('DZD', 2),
  ('EGP', 2),
  ('ERN', 2),
  ('ETB', 2),
  ('EUR', 2),
  ('FJD', 2),
  ('FKP', 2),
  ('GBP', 2),
  ('GEL', 2),
  ('GHS', 2),
  ('GIP', 2),
  ('GMD', 2),
  ('GNF', 0),
  ('GTQ', 2),
  ('GYD', 2),
  ('HKD', 2),
  ('HNL', 2),
  ('HTG', 2),
  ('HUF', 2),
  ('IDR', 2),
  ('ILS', 2),
  ('INR', 2),
  ('IQD', 3),
  ('IRR', 2),
  ('ISK', 0),
  ('JMD', 2),
  ('JOD', 3),
  ('JPY', 0),
  ('KES', 2),
  ('KGS', 2),
  ('KHR', 2),
  ('KMF', 0),
  ('KPW', 2),
  ('KRW', 0),
  ('KWD', 3),
  ('KYD', 2),
  ('KZT', 2),
  ('LAK', 2),
  ('LBP', 2),
  ('LKR', 2),
  ('LRD', 2),
  ('LSL', 2),
  ('LYD', 3),
  ('MAD', 2),
  ('MDL', 2),
  ('MGA', 2),
  ('MKD', 2),
  ('MMK', 2),
  ('MNT', 2),
  ('MOP', 2),
  ('MRU', 2),
  ('MUR', 2),
  ('MVR', 2),
  ('MWK', 2),
  ('MXN', 2),
  ('MXV', 2),
  ('MYR', 2),
  ('MZN', 2),
  ('NAD', 2),
  ('NGN', 2),
  ('NIO', 2),
  ('NOK', 2),
  ('NPR', 2),
  ('NZD', 2),
  ('OMR', 3),
  ('PAB', 2),
  ('PEN', 2),
  ('PGK', 2),
  ('PHP', 2),
  ('PKR', 2),
  ('PLN', 2),
  ('PYG', 0),
  ('QAR', 2),
  ('RON', 2),
  ('RSD', 2),
  ('RUB', 2),
  ('RWF', 0),
  ('SAR', 2),
  ('SBD', 2),
  ('SCR', 2),
  ('SDG', 2),
  ('SEK', 2),
  ('SGD', 2),
  ('SHP', 2),
  ('SLE', 2),
  ('SOS', 2),
  ('SRD', 2),
  ('SSP', 2),
  ('STN', 2),
  ('SVC', 2),
  ('SYP', 2),
  ('SZL', 2),
  ('THB', 2),
  ('TJS', 2),
  ('TMT', 2),
  ('TND', 3),
  ('TOP', 2),
  ('TRY', 2),
  ('TTD', 2),
  ('TWD', 2),
  ('TZS', 2),
  ('UAH', 2),
  ('UGX', 0),
  ('USD', 2),
  ('USN', 2),
  ('UYI', 0),
  ('UYU', 2),
  ('UYW', 4),
  ('UZS', 2),
  ('VED', 2),
  ('VES', 2),
  ('VND', 0),
  ('VUV', 0),
  ('WST', 2),
  ('XAD', 2),
  ('XAF', 0),
  ('XCD', 2),
  ('XCG', 2),
  ('XOF', 0),
  ('XPF', 0),
  ('YER', 2),
  ('ZAR', 2),
  ('ZMW', 2),
  ('ZWG', 2)
ON DUPLICATE KEY UPDATE scale = VALUES(scale);

-- end migration 0003

-- migration 0002: add-user-owned-accounting
-- writer downtime: required; existing accounting tables are altered.
-- locking: brief metadata locks plus table rebuilds may occur. The initial live
-- database is expected to contain no ledger data.
-- recovery: restore the verified pre-migration backup if any ALTER statement
-- commits and a later statement fails. Do not mark the database migrated by hand.

CREATE TABLE IF NOT EXISTS people2_people (
  person_id INT NOT NULL AUTO_INCREMENT,
  Name VARCHAR(100) NOT NULL,
  OwnerEmail VARCHAR(255) NOT NULL,
  OwnerPasscode VARCHAR(255) NOT NULL COMMENT 'scrypt password hash; never plaintext',
  EnteredAt DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  UpdatedAt DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)
    ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (person_id),
  UNIQUE KEY people2_people_OwnerEmail_UQ (OwnerEmail)
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_general_ci
  COMMENT='Minimal person identity derived from the TLOM people2_people model';

INSERT INTO currencies (CurrencyAbbreviation, scale)
VALUES ('USD', 2), ('BTC', 8), ('PEN', 2)
ON DUPLICATE KEY UPDATE scale = VALUES(scale);

CREATE TABLE IF NOT EXISTS accounting_profiles (
  person_id INT NOT NULL,
  functional_currency_id INT NOT NULL,
  EnteredAt DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  UpdatedAt DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)
    ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (person_id),
  KEY accounting_profiles_currency_IDX (functional_currency_id),
  CONSTRAINT accounting_profiles_person_FK
    FOREIGN KEY (person_id) REFERENCES people2_people (person_id)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  CONSTRAINT accounting_profiles_currency_FK
    FOREIGN KEY (functional_currency_id) REFERENCES currencies (currency_id)
    ON UPDATE CASCADE ON DELETE RESTRICT
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_general_ci
  COMMENT='Exactly one accounting ledger profile per person';

ALTER TABLE accounts
  ADD COLUMN IF NOT EXISTS owner_person_id INT NULL AFTER account_id,
  ADD COLUMN IF NOT EXISTS archived_at DATETIME NULL,
  ADD COLUMN IF NOT EXISTS source_system VARCHAR(32) NULL,
  ADD COLUMN IF NOT EXISTS source_id VARCHAR(128) NULL;

ALTER TABLE transactions
  ADD COLUMN IF NOT EXISTS owner_person_id INT NULL AFTER transaction_id,
  ADD COLUMN IF NOT EXISTS reversal_of_transaction_id BIGINT NULL,
  ADD COLUMN IF NOT EXISTS source_system VARCHAR(32) NULL,
  ADD COLUMN IF NOT EXISTS source_id VARCHAR(128) NULL;

ALTER TABLE line_items
  ADD COLUMN IF NOT EXISTS reconciliation_state
    ENUM('unreconciled','cleared','reconciled') NOT NULL DEFAULT 'unreconciled',
  ADD COLUMN IF NOT EXISTS reconciled_at DATE NULL,
  ADD COLUMN IF NOT EXISTS source_id VARCHAR(128) NULL;

ALTER TABLE tags
  ADD COLUMN IF NOT EXISTS owner_person_id INT NULL AFTER tag_id;

ALTER TABLE xrates
  ADD COLUMN IF NOT EXISTS owner_person_id INT NULL AFTER xrate_id;

ALTER TABLE accounts
  MODIFY owner_person_id INT NOT NULL,
  ADD KEY accounts_owner_IDX (owner_person_id),
  ADD UNIQUE KEY accounts_owner_source_UQ (owner_person_id, source_system, source_id),
  ADD CONSTRAINT accounts_owner_FK
    FOREIGN KEY (owner_person_id) REFERENCES people2_people (person_id)
    ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE transactions
  MODIFY owner_person_id INT NOT NULL,
  ADD KEY transactions_owner_date_IDX (owner_person_id, TransactionDate, transaction_id),
  ADD KEY transactions_reversal_IDX (reversal_of_transaction_id),
  ADD UNIQUE KEY transactions_owner_source_UQ (owner_person_id, source_system, source_id),
  ADD CONSTRAINT transactions_owner_FK
    FOREIGN KEY (owner_person_id) REFERENCES people2_people (person_id)
    ON UPDATE CASCADE ON DELETE RESTRICT,
  ADD CONSTRAINT transactions_reversal_FK
    FOREIGN KEY (reversal_of_transaction_id) REFERENCES transactions (transaction_id)
    ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE line_items
  ADD UNIQUE KEY line_items_transaction_source_UQ (transaction_id, source_id);

ALTER TABLE tags DROP INDEX tags_unique;
ALTER TABLE tags
  MODIFY owner_person_id INT NOT NULL,
  ADD KEY tags_owner_key_IDX (owner_person_id, tag_key),
  ADD UNIQUE KEY tags_owner_key_value_UQ
    (owner_person_id, tag_key, tag_value) USING HASH,
  ADD CONSTRAINT tags_owner_FK
    FOREIGN KEY (owner_person_id) REFERENCES people2_people (person_id)
    ON UPDATE CASCADE ON DELETE RESTRICT;

ALTER TABLE xrates
  MODIFY owner_person_id INT NOT NULL,
  ADD KEY xrates_owner_reference_lookup_IDX
    (owner_person_id, xrate_type, from_currency_id, to_currency_id, ValidAt),
  ADD CONSTRAINT xrates_owner_FK
    FOREIGN KEY (owner_person_id) REFERENCES people2_people (person_id)
    ON UPDATE CASCADE ON DELETE RESTRICT;

-- end migration 0002

-- migration 0001: establish-migration-baseline
-- writer downtime: not required for this additive bootstrap.
-- locking: one small CREATE TABLE and singleton INSERT.
-- recovery: this block is idempotent and may be rerun after inspection.

CREATE TABLE IF NOT EXISTS accounting_schema_metadata (
  singleton TINYINT UNSIGNED NOT NULL,
  schema_version INT UNSIGNED NOT NULL,
  last_migration VARCHAR(160) NOT NULL,
  updated_at DATETIME(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6)
    ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (singleton),
  CONSTRAINT accounting_schema_metadata_singleton_chk CHECK (singleton = 1)
) ENGINE=InnoDB
  DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_general_ci
  COMMENT='Singleton schema version for the accounting migration ledger';

INSERT INTO accounting_schema_metadata
  (singleton, schema_version, last_migration)
VALUES
  (1, 0, 'bootstrap-pending')
ON DUPLICATE KEY UPDATE singleton = VALUES(singleton);

-- end migration 0001
