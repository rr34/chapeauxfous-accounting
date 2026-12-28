import { signedFixtureUnits } from "./posting-fixtures.js";
import test from "node:test";
import assert from "node:assert/strict";

process.env.MYSQL_HOST = "127.0.0.1";
process.env.MYSQL_USER = "test";
process.env.MYSQL_PASSWORD = "test";
process.env.MYSQL_DATABASE = "accounting_test";

const {
  commitTransactionImportPlan,
  getTransactionImportPlan,
  listAccountTransactionImportReviews,
  normalizeTransactionImport,
  previewTransactionImport,
  reverseTransactionImportReviewSigns,
  updateTransactionImportReviewDecision,
} = await import("../src/transaction-import.js");
const {
  SINGLE_ACCOUNT_IMPORT_MAX_LINE_ITEMS,
  SINGLE_ACCOUNT_IMPORT_MAX_TRANSACTIONS,
  TRANSACTION_IMPORT_MAX_LINE_ITEMS,
  TRANSACTION_IMPORT_MAX_TRANSACTIONS,
} = await import("../src/transaction-import-limits.js");

function memoryPool() {
  const state = {
    currencies: [
      { currency_id: 1, owner_person_id: null, CurrencyAbbreviation: "USD", scale: 2 },
      { currency_id: 2, owner_person_id: 7, CurrencyAbbreviation: "VTSAX", scale: 3 },
    ],
    accounts: [
      { account_id: 10, AccountName: "Assets", parent_account_id: null, account_currency_id: 1, is_placeholder: 1, archived_at: null },
      { account_id: 11, AccountName: "Checking", parent_account_id: 10, AccountType: "asset",
        account_currency_id: 1, is_placeholder: 0, archived_at: null },
      { account_id: 12, AccountName: "Investments", parent_account_id: 10, account_currency_id: 1, is_placeholder: 1, archived_at: null },
      { account_id: 13, AccountName: "VTSAX", parent_account_id: 12, account_currency_id: 2, is_placeholder: 0, archived_at: null },
      { account_id: 20, AccountName: "Expenses", parent_account_id: null, account_currency_id: 1, is_placeholder: 1, archived_at: null },
      { account_id: 21, AccountName: "Food", parent_account_id: 20, account_currency_id: 1, is_placeholder: 0, archived_at: null },
    ],
    transactions: [],
    lineItems: [],
    rates: [],
    referenceRates: [],
    tags: [],
    tagJoins: [],
    balanceAssertions: [],
    statementJobs: [],
    lineItemEvidenceLinks: [],
    assertionEvidenceLinks: [],
    anchoredMatches: [],
    plans: new Map(),
    nextTransactionId: 100,
    nextLineItemId: 1000,
    nextRateId: 2000,
    nextTagId: 3000,
    commits: 0,
    rollbacks: 0,
  };
  return {
    state,
    async getConnection() {
      const snapshot = structuredClone({
        transactions: state.transactions, lineItems: state.lineItems, rates: state.rates,
        tags: state.tags, tagJoins: state.tagJoins, balanceAssertions: state.balanceAssertions,
        statementJobs: state.statementJobs, lineItemEvidenceLinks: state.lineItemEvidenceLinks,
        assertionEvidenceLinks: state.assertionEvidenceLinks, anchoredMatches: state.anchoredMatches,
        plans: [...state.plans], nextTransactionId: state.nextTransactionId,
        nextLineItemId: state.nextLineItemId, nextRateId: state.nextRateId, nextTagId: state.nextTagId,
      });
      return {
        async beginTransaction() {},
        async commit() { state.commits += 1; },
        async rollback() {
          state.rollbacks += 1;
          state.transactions = snapshot.transactions;
          state.lineItems = snapshot.lineItems;
          state.rates = snapshot.rates;
          state.tags = snapshot.tags;
          state.tagJoins = snapshot.tagJoins;
          state.balanceAssertions = snapshot.balanceAssertions;
          state.statementJobs = snapshot.statementJobs;
          state.lineItemEvidenceLinks = snapshot.lineItemEvidenceLinks;
          state.assertionEvidenceLinks = snapshot.assertionEvidenceLinks;
          state.anchoredMatches = snapshot.anchoredMatches;
          state.plans = new Map(snapshot.plans);
          state.nextTransactionId = snapshot.nextTransactionId;
          state.nextLineItemId = snapshot.nextLineItemId;
          state.nextRateId = snapshot.nextRateId;
          state.nextTagId = snapshot.nextTagId;
        },
        release() {},
        async query(sql, params = []) {
          if (sql.startsWith("DELETE FROM accounting_import_plans")) return [{ affectedRows: 0 }];
          if (sql.includes("SELECT account_id, evidence_file_id, job_status, import_plan_id, anchored_import_json")) {
            return [state.statementJobs.filter((job) => job.owner_person_id === params[0] && job.statement_import_job_id === params[1])];
          }
          if (sql.includes("SELECT account_id, is_suspense FROM accounts")) {
            return [state.accounts.filter((account) => params[1].includes(account.account_id))];
          }
          if (sql.includes("SELECT xrate_source_id FROM xrate_sources")) return [[{ xrate_source_id: params[1] }]];
          if (sql.includes("FROM accounting_anchored_import_matches")) {
            return [state.anchoredMatches.filter((match) => match.owner_person_id === params[0]
              && match.source_system === params[1] && params[2].includes(match.source_id))];
          }
          if (sql.includes("FROM line_items chosen JOIN transactions t")) {
            const picked = state.lineItems.find((line) => line.line_item_id === params[1]);
            const transaction = state.transactions.find((row) => row.transaction_id === picked?.transaction_id
              && row.owner_person_id === params[0]);
            return [transaction ? state.lineItems.filter((line) => line.transaction_id === transaction.transaction_id)
              .map((line) => ({ ...transaction, ...line, date: transaction.TransactionDate, amount: line.amount_units,
                value: line.value_units, open_question: line.open_question ?? 0 })) : []];
          }
          if (sql.includes("INSERT INTO accounting_anchored_import_matches")) {
            const [owner_person_id, transaction_id, source_system, source_id, source_fingerprint] = params;
            state.anchoredMatches.push({ owner_person_id, transaction_id, source_system, source_id, source_fingerprint });
            return [{ affectedRows: 1 }];
          }
          if (sql.startsWith("DELETE FROM line_items WHERE line_item_id = ? AND transaction_id = ?")) {
            state.lineItems = state.lineItems.filter((line) =>
              line.line_item_id !== params[0] || line.transaction_id !== params[1]);
            return [{ affectedRows: 1 }];
          }
          if (sql.includes("UPDATE transactions SET UpdatedAt")) return [{ affectedRows: 1 }];
          if (sql.includes("UPDATE accounting_statement_import_jobs SET import_plan_id")) {
            const job = state.statementJobs.find((item) => item.owner_person_id === params[1]
              && item.statement_import_job_id === params[2]);
            job.import_plan_id = params[0];
            job.job_status = "preview_ready";
            return [{ affectedRows: 1 }];
          }
          if (sql.includes("INSERT IGNORE INTO line_item_evidence_links") && sql.includes("SELECT ?,")) {
            const [evidenceFileId, transactionId, accountId] = params;
            for (const line of state.lineItems.filter((item) => item.transaction_id === transactionId && item.account_id === accountId)) {
              state.lineItemEvidenceLinks.push({ evidence_file_id: evidenceFileId,
                line_item_id: line.line_item_id, source_record_id: line.source_id });
            }
            return [{ affectedRows: 1 }];
          }
          if (sql.includes("UPDATE accounting_statement_import_jobs SET job_status = 'committed'")) {
            const job = state.statementJobs.find((item) => item.owner_person_id === params[0]
              && item.statement_import_job_id === params[1]);
            job.job_status = "committed";
            return [{ affectedRows: 1 }];
          }
          if (sql.includes("FROM accounting_statement_import_jobs sij")
              && sql.includes("JOIN accounting_evidence_files")) {
            const [jobId, ownerPersonId] = params;
            return [state.statementJobs.filter((job) => job.statement_import_job_id === jobId
              && Number(job.owner_person_id) === Number(ownerPersonId)).map((job) => ({
              ...job, sha256: job.sha256,
            }))];
          }
          if (sql.includes("FROM line_items li") && sql.includes("li.source_id <=>")) {
            const [transactionId, accountId, sourceId, ownerPersonId] = params;
            const transaction = state.transactions.find((item) => Number(item.transaction_id) === Number(transactionId));
            if (Number(transaction?.owner_person_id) !== Number(ownerPersonId)) return [[]];
            return [state.lineItems.filter((line) => Number(line.transaction_id) === Number(transactionId)
              && Number(line.account_id) === Number(accountId) && line.source_id === sourceId)
              .slice(0, 2).map((line) => ({ line_item_id: line.line_item_id }))];
          }
          if (sql.includes("INSERT IGNORE INTO line_item_evidence_links")) {
            const [evidenceFileId, lineItemId, sourceRecordId] = params;
            const exists = state.lineItemEvidenceLinks.some((link) => link.evidence_file_id === evidenceFileId
              && link.line_item_id === lineItemId);
            if (!exists) state.lineItemEvidenceLinks.push({ evidence_file_id: evidenceFileId,
              line_item_id: lineItemId, source_record_id: sourceRecordId });
            return [{ affectedRows: exists ? 0 : 1 }];
          }
          if (sql.includes("INSERT IGNORE INTO balance_assertion_evidence_links")) {
            const [evidenceFileId, assertionId] = params;
            const exists = state.assertionEvidenceLinks.some((link) => link.evidence_file_id === evidenceFileId
              && link.account_balance_assertion_id === assertionId);
            if (!exists) state.assertionEvidenceLinks.push({ evidence_file_id: evidenceFileId,
              account_balance_assertion_id: assertionId });
            return [{ affectedRows: exists ? 0 : 1 }];
          }
          if (sql.includes("UPDATE accounting_statement_import_jobs") && sql.includes("job_status = 'committed'")) {
            const [jobId, ownerPersonId] = params;
            const job = state.statementJobs.find((item) => item.statement_import_job_id === jobId
              && Number(item.owner_person_id) === Number(ownerPersonId));
            if (job) job.job_status = "committed";
            return [{ affectedRows: job ? 1 : 0 }];
          }
          if (sql.includes("SELECT account_id, AccountName, parent_account_id")) {
            const [ownerPersonId] = params;
            if (Number(ownerPersonId) !== 7) return [[]];
            return [state.accounts.map((account) => ({ account_id: account.account_id,
              AccountName: account.AccountName, parent_account_id: account.parent_account_id }))];
          }
          if (sql.includes("opening.known_balance_units")) {
            const [openingDate, closingDate, _openingAssertionDate, _closingAssertionDate,
              ownerPersonId, ...accountIds] = params;
            if (Number(ownerPersonId) !== 7) return [[]];
            return [state.accounts.filter((account) => accountIds.map(Number).includes(Number(account.account_id)))
              .map((account) => {
                const currency = state.currencies.find((item) =>
                  Number(item.currency_id) === Number(account.account_currency_id));
                const opening = state.balanceAssertions.find((item) => Number(item.account_id) === Number(account.account_id)
                  && item.balance_date === openingDate);
                const closing = state.balanceAssertions.find((item) => Number(item.account_id) === Number(account.account_id)
                  && item.balance_date === closingDate);
                const postingUnits = (date) => state.lineItems.reduce((sum, line) => {
                  if (Number(line.account_id) !== Number(account.account_id)) return sum;
                  const transaction = state.transactions.find((item) =>
                    Number(item.transaction_id) === Number(line.transaction_id));
                  return transaction?.TransactionState === "posted" && transaction.TransactionDate <= date
                    ? sum + BigInt(line.amount_units) : sum;
                }, 0n).toString();
                return { ...account, CurrencyAbbreviation: currency.CurrencyAbbreviation, scale: currency.scale,
                  opening_assertion_id: opening?.account_balance_assertion_id ?? null,
                  closing_assertion_id: closing?.account_balance_assertion_id ?? null,
                  opening_known_balance_units: opening?.known_balance_units ?? null,
                  closing_known_balance_units: closing?.known_balance_units ?? null,
                  opening_posting_units: postingUnits(openingDate), closing_posting_units: postingUnits(closingDate) };
              })];
          }
          if (sql.includes("FROM accounts a") && sql.includes("JOIN currencies c")) {
            assert.match(sql, /a\.AccountType/);
            return [state.accounts.map((account) => ({
              ...account,
              CurrencyAbbreviation: state.currencies.find((currency) =>
                Number(currency.currency_id) === Number(account.account_currency_id)).CurrencyAbbreviation,
              scale: state.currencies.find((currency) =>
                Number(currency.currency_id) === Number(account.account_currency_id)).scale,
            }))];
          }
          if (sql.includes("FROM currencies")) return [state.currencies];
          if (sql.includes("FROM transactions t") && sql.includes("LEFT JOIN line_items")) {
            const [ownerPersonId, sourceSystem, ...externalIds] = params;
            return [state.transactions.filter((transaction) =>
              Number(transaction.owner_person_id) === Number(ownerPersonId)
              && transaction.source_system === sourceSystem
              && externalIds.includes(transaction.source_id)).map((transaction) => ({
              transaction_id: transaction.transaction_id,
              source_id: transaction.source_id,
              source_fingerprint: transaction.source_fingerprint,
              line_item_count: state.lineItems.filter((line) =>
                Number(line.transaction_id) === Number(transaction.transaction_id)).length,
            }))];
          }
          if (sql.includes("INSERT INTO accounting_import_plans")) {
            const [planId, ownerPersonId, sourceSystem, payloadSha256, previewSha256,
              payloadJson, summaryJson, expiresAt] = params;
            state.plans.set(planId, { import_plan_id: planId, owner_person_id: ownerPersonId,
              import_kind: "transactions", plan_status: "ready", source_system: sourceSystem,
              payload_sha256: payloadSha256, preview_sha256: previewSha256,
              payload_json: payloadJson, summary_json: summaryJson, expires_at: expiresAt,
              committed_at: null, result_json: null, is_expired: 0 });
            return [{ insertId: 0 }];
          }
          if (sql.includes("FROM accounting_import_plans") && sql.includes("plan_status = 'ready'")) {
            const [ownerPersonId] = params;
            return [[...state.plans.values()].filter((plan) => Number(plan.owner_person_id) === Number(ownerPersonId)
              && plan.plan_status === "ready")];
          }
          if (sql.includes("FROM accounting_import_plans")) {
            const [planId, ownerPersonId] = params;
            const plan = state.plans.get(planId);
            return [[plan && Number(plan.owner_person_id) === Number(ownerPersonId) ? plan : undefined].filter(Boolean)];
          }
          if (sql.includes("known_balance_units FROM account_balance_assertions")) {
            const [ownerPersonId, accountId, balanceDate] = params;
            if (Number(ownerPersonId) !== 7) return [[]];
            return [state.balanceAssertions.filter((item) => Number(item.account_id) === Number(accountId)
              && item.balance_date === balanceDate).map((item) => ({
                account_balance_assertion_id: item.account_balance_assertion_id,
                known_balance_units: item.known_balance_units,
              }))];
          }
          if (sql.includes("INSERT INTO account_balance_assertions")) {
            const [ownerPersonId, accountId, balanceDate, knownBalanceUnits] = params;
            if (Number(ownerPersonId) !== 7 || !state.accounts.some((item) => Number(item.account_id) === Number(accountId))) {
              throw new Error("Invalid assertion account");
            }
            if (state.balanceAssertions.some((item) => Number(item.account_id) === Number(accountId)
              && item.balance_date === balanceDate)) return [{ affectedRows: 0 }];
            state.balanceAssertions.push({ account_balance_assertion_id: state.balanceAssertions.length + 1,
              account_id: accountId, balance_date: balanceDate, known_balance_units: knownBalanceUnits });
            return [{ affectedRows: 1 }];
          }
          if (sql.includes("INSERT INTO transactions")) {
            const [ownerPersonId, description, valuationCurrencyId, transactionDate,
              sourceSystem, sourceId, sourceFingerprint] = params;
            const row = { transaction_id: state.nextTransactionId++, owner_person_id: ownerPersonId,
              description, valuation_currency_id: valuationCurrencyId, TransactionState: "draft",
              TransactionDate: transactionDate,
              source_system: sourceSystem, source_id: sourceId,
              source_fingerprint: sourceFingerprint };
            state.transactions.push(row);
            return [{ insertId: row.transaction_id }];
          }
          if (sql.includes("INSERT INTO line_items")) {
            const [transactionId, side, amount, value, memo, accountId, sourceId, reconciliationState, sourceAt] = params;
            const row = { line_item_id: state.nextLineItemId++, transaction_id: transactionId,
              side, amount_magnitude_units: amount, value_magnitude_units: value,
              amount_units: signedFixtureUnits(side, amount), value_units: signedFixtureUnits(side, value),
              memo, account_id: accountId, source_id: sourceId,
              reconciliation_state: reconciliationState, source_at_utc: sourceAt };
            state.lineItems.push(row);
            return [{ insertId: row.line_item_id }];
          }
          if (sql.includes("INSERT INTO xrates")) {
            const [ownerPersonId, transactionId, fromUnits, fromCurrencyId, toUnits, toCurrencyId] = params;
            const row = { xrate_id: state.nextRateId++, owner_person_id: ownerPersonId,
              transaction_id: transactionId, xrate_type: "transaction", from_units: fromUnits,
              from_currency_id: fromCurrencyId, to_units: toUnits, to_currency_id: toCurrencyId };
            state.rates.push(row);
            return [{ insertId: row.xrate_id }];
          }
          if (sql.includes("INSERT INTO tags")) {
            const [ownerPersonId, key, value] = params;
            let tag = state.tags.find((item) => Number(item.owner_person_id) === Number(ownerPersonId)
              && item.tag_key === key && item.tag_value === value);
            if (!tag) {
              tag = { tag_id: state.nextTagId++, owner_person_id: ownerPersonId, tag_key: key, tag_value: value };
              state.tags.push(tag);
            }
            return [{ insertId: tag.tag_id }];
          }
          if (sql.includes("INSERT INTO lineitems_tags_join")) {
            state.tagJoins.push({ tagged_line_item_id: Number(params[0]), tag_id: Number(params[1]) });
            return [{ insertId: 0 }];
          }
          if (sql.includes("FROM transactions WHERE transaction_id")) {
            const [transactionId, ownerPersonId] = params;
            return [state.transactions.filter((transaction) =>
              Number(transaction.transaction_id) === Number(transactionId)
              && Number(transaction.owner_person_id) === Number(ownerPersonId))];
          }
          if (sql.includes("FROM line_items li") && sql.includes("JOIN accounts a")) {
            const [transactionId] = params;
            return [state.lineItems.filter((line) => Number(line.transaction_id) === Number(transactionId)).map((line) => {
              const account = state.accounts.find((candidate) => Number(candidate.account_id) === Number(line.account_id));
              return { ...line, account_owner_person_id: 7, account_currency_id: account.account_currency_id,
                is_placeholder: account.is_placeholder };
            })];
          }
          if (sql.includes("FROM xrates") && sql.includes("xrate_type = 'transaction'")) {
            const [transactionId, ownerPersonId] = params;
            return [state.rates.filter((rate) => Number(rate.transaction_id) === Number(transactionId)
              && Number(rate.owner_person_id) === Number(ownerPersonId))];
          }
          if (sql.includes("FROM xrates") && sql.includes("xrate_type = 'reference'")) {
            const [ownerPersonId, left, right] = params;
            return [state.referenceRates.filter((rate) => Number(rate.owner_person_id) === Number(ownerPersonId)
              && ((Number(rate.from_currency_id) === Number(left) && Number(rate.to_currency_id) === Number(right))
                || (Number(rate.from_currency_id) === Number(right) && Number(rate.to_currency_id) === Number(left))))];
          }
          if (sql.includes("UPDATE transactions SET TransactionState")) {
            const [transactionId, ownerPersonId] = params;
            const transaction = state.transactions.find((candidate) =>
              Number(candidate.transaction_id) === Number(transactionId)
              && Number(candidate.owner_person_id) === Number(ownerPersonId));
            transaction.TransactionState = "posted";
            return [{ affectedRows: 1 }];
          }
          if (sql.includes("UPDATE accounting_import_plans")) {
            if (sql.includes("SET payload_json = ?")) {
              const [payloadJson, payloadSha256, previewSha256, summaryJson, planId, ownerPersonId] = params;
              const plan = state.plans.get(planId);
              if (plan && Number(plan.owner_person_id) === Number(ownerPersonId)) {
                Object.assign(plan, { payload_json: payloadJson, payload_sha256: payloadSha256,
                  preview_sha256: previewSha256, summary_json: summaryJson });
              }
              return [{ affectedRows: plan ? 1 : 0 }];
            }
            const committing = sql.includes("plan_status = 'committed'");
            const [resultJson, planId, ownerPersonId] = committing ? params : [null, ...params];
            const plan = state.plans.get(planId);
            if (plan && Number(plan.owner_person_id) === Number(ownerPersonId)) {
              plan.plan_status = committing ? "committed" : "invalidated";
              plan.committed_at = committing ? "now" : null;
              plan.invalidation_code = committing ? null
                : (sql.match(/invalidation_code = '([^']+)'/)?.[1] ?? "DATABASE_STATE_CHANGED");
              plan.result_json = resultJson;
            }
            return [{ affectedRows: plan ? 1 : 0 }];
          }
          throw new Error(`Unexpected query: ${sql}`);
        },
      };
    },
  };
}

function importedTransactions() {
  return [
    {
      externalId: "source-tx-1",
      transactionDate: "2026-01-02",
      description: "Lunch",
      valuationCurrencyCode: "USD",
      lineItems: [
        { externalId: "1", accountFullName: "Assets:Checking", amountDecimal: "-12.34" },
        { externalId: "2", accountFullName: "Expenses:Food", amountDecimal: "12.34" },
      ],
    },
    {
      externalId: "source-tx-2",
      transactionDate: "2026-02-03",
      description: "Buy fund units",
      valuationCurrencyCode: "USD",
      lineItems: [
        { externalId: "1", accountFullName: "Assets:Investments:VTSAX",
          amountDecimal: "1.234", valueDecimal: "100.00" },
        { externalId: "2", accountFullName: "Assets:Checking", amountDecimal: "-100.00" },
      ],
    },
  ];
}

function generatedTransaction(index, lineItemCount = 2) {
  return {
    externalId: `generated-${index}`,
    transactionDate: "2026-01-01",
    valuationCurrencyCode: "USD",
    lineItems: Array.from({ length: lineItemCount }, (_, lineIndex) => ({
      externalId: `${index}-${lineIndex}`,
      accountFullName: lineIndex % 2 === 0 ? "Assets:Checking" : "Expenses:Food",
      amountDecimal: lineIndex % 2 === 0 ? "-1.00" : "1.00",
    })),
  };
}

test("transaction normalization accepts 1,000-transaction statement batches and rejects larger batches", () => {
  assert.equal(TRANSACTION_IMPORT_MAX_TRANSACTIONS, 1000);
  assert.equal(TRANSACTION_IMPORT_MAX_LINE_ITEMS, 10000);
  const transactions = Array.from(
    { length: TRANSACTION_IMPORT_MAX_TRANSACTIONS },
    (_, index) => generatedTransaction(index),
  );
  const normalized = normalizeTransactionImport({ sourceSystem: "large_statement", transactions });
  assert.equal(normalized.transactions.length, 1000);
  assert.equal(normalized.submittedLineItemCount, 2000);

  assert.throws(
    () => normalizeTransactionImport({
      sourceSystem: "too_large",
      transactions: [...transactions, generatedTransaction(1000)],
    }),
    (error) => error.code === "TOO_MANY_TRANSACTIONS" && /At most 1000 transactions/.test(error.message),
  );
});

test("transaction normalization enforces the aggregate line-item limit", () => {
  const transactions = Array.from({ length: 1000 }, (_, index) => generatedTransaction(index, 11));
  assert.throws(
    () => normalizeTransactionImport({ sourceSystem: "too_many_lines", transactions }),
    (error) => error.code === "TOO_MANY_LINE_ITEMS" && /At most 10000 line items/.test(error.message),
  );
});

test("constrained one-account imports accept one intact batch through 10,000 movements", () => {
  assert.equal(SINGLE_ACCOUNT_IMPORT_MAX_TRANSACTIONS, 10000);
  assert.equal(SINGLE_ACCOUNT_IMPORT_MAX_LINE_ITEMS, 20000);
  const transactions = Array.from(
    { length: SINGLE_ACCOUNT_IMPORT_MAX_TRANSACTIONS },
    (_, index) => generatedTransaction(index),
  );
  const normalized = normalizeTransactionImport({
    sourceSystem: "single_account_statement",
    transactions,
    maximumTransactions: SINGLE_ACCOUNT_IMPORT_MAX_TRANSACTIONS,
    maximumLineItems: SINGLE_ACCOUNT_IMPORT_MAX_LINE_ITEMS,
  });
  assert.equal(normalized.transactions.length, 10000);
  assert.equal(normalized.submittedLineItemCount, 20000);
});

test("a 1,000-transaction statement is preserved as one durable atomic plan", async () => {
  const pool = memoryPool();
  const transactions = Array.from(
    { length: TRANSACTION_IMPORT_MAX_TRANSACTIONS },
    (_, index) => generatedTransaction(index),
  );
  const preview = await previewTransactionImport({
    pool,
    personId: 7,
    sourceSystem: "large_statement",
    transactions,
  });
  assert.equal(preview.readyToCommit, true);
  assert.equal(preview.wouldCreateTransactionCount, 1000);
  assert.equal(preview.wouldCreateLineItemCount, 2000);
  assert.equal(preview.transactions.length, 1000);
  assert.equal(pool.state.transactions.length, 0);

  const committed = await commitTransactionImportPlan({
    pool,
    personId: 7,
    importPlanId: preview.importPlanId,
  });
  assert.equal(committed.createdTransactionCount, 1000);
  assert.equal(committed.createdLineItemCount, 2000);
  assert.equal(pool.state.transactions.length, 1000);
  assert.equal(pool.state.lineItems.length, 2000);
  assert.equal(pool.state.transactions.every((transaction) => transaction.TransactionState === "posted"), true);
});

test("transaction preview plans complete nested transactions and commit is repeat-safe", async () => {
  const pool = memoryPool();
  const transactions = importedTransactions();
  const preview = await previewTransactionImport({ pool, personId: 7, sourceSystem: "source_app", transactions });
  assert.equal(preview.readyToCommit, true);
  assert.equal(preview.wouldCreateTransactionCount, 2);
  assert.equal(preview.wouldCreateLineItemCount, 4);
  assert.equal(preview.rejectedTransactionCount, 0);
  assert.deepEqual(preview.transactionSummary.byValuationCurrency, { USD: 2 });
  assert.deepEqual(preview.lineItemSummary.byTopLevelBranch, { Assets: 3, Expenses: 1 });
  assert.equal(pool.state.transactions.length, 0);

  const readyPlan = await getTransactionImportPlan({ pool, personId: 7, importPlanId: preview.importPlanId });
  assert.equal(readyPlan.status, "ready");
  assert.equal(readyPlan.previewDigest, preview.previewDigest);
  assert.deepEqual(readyPlan.summary, preview.summary);

  await assert.rejects(
    commitTransactionImportPlan({ pool, personId: 8, importPlanId: preview.importPlanId }),
    (error) => error.code === "IMPORT_PLAN_NOT_FOUND",
  );

  const committed = await commitTransactionImportPlan({
    pool, personId: 7, importPlanId: preview.importPlanId,
  });
  assert.equal(committed.createdTransactionCount, 2);
  assert.equal(committed.createdLineItemCount, 4);
  assert.equal(committed.alreadyCommitted, false);
  assert.equal(pool.state.transactions.every((transaction) => transaction.TransactionState === "posted"), true);
  assert.deepEqual(pool.state.rates, []);
  assert.deepEqual(pool.state.lineItems.map((line) => line.value_units), ["-1234", "1234", "10000", "-10000"]);

  const committedPlan = await getTransactionImportPlan({ pool, personId: 7, importPlanId: preview.importPlanId });
  assert.equal(committedPlan.status, "committed");
  assert.equal(committedPlan.alreadyCommitted, true);
  assert.equal(committedPlan.commitResult.createdTransactionCount, 2);

  const repeated = await commitTransactionImportPlan({
    pool, personId: 7, importPlanId: preview.importPlanId,
  });
  assert.equal(repeated.createdTransactionCount, 2);
  assert.equal(repeated.alreadyCommitted, true);
  assert.equal(pool.state.transactions.length, 2);

  const retryPreview = await previewTransactionImport({
    pool, personId: 7, sourceSystem: "source_app", transactions,
  });
  assert.equal(retryPreview.wouldCreateTransactionCount, 0);
  assert.equal(retryPreview.wouldReuseTransactionCount, 2);
});

test("reviewed imports keep excluded rows in the plan but only commit included rows", async () => {
  const pool = memoryPool();
  const transactions = importedTransactions();
  const preview = await previewTransactionImport({
    pool, personId: 7, sourceSystem: "single_account_statement", transactions,
    importReview: {
      accountId: 11,
      statementId: "statement-august",
      decisions: [
        { externalId: "source-tx-1", decision: "exclude", confidence: "probable",
          reason: "Matches a nearby ledger entry.", sourceRecordId: "row-1", matchedTransactionIds: [44] },
        { externalId: "source-tx-2", decision: "include", confidence: "tentative",
          reason: "No duplicate found.", sourceRecordId: "row-2" },
      ],
    },
  });
  assert.equal(preview.wouldCreateTransactionCount, 1);
  assert.equal(preview.excludedTransactionCount, 1);
  assert.deepEqual(preview.transactionSummary.byStatus,
    { planned: 1, existing: 0, excluded: 1, created: 0, rejected: 0 });
  assert.equal(preview.transactions[0].importDecision.decision, "exclude");

  const committed = await commitTransactionImportPlan({
    pool, personId: 7, importPlanId: preview.importPlanId,
  });
  assert.equal(committed.createdTransactionCount, 1);
  assert.equal(pool.state.transactions.length, 1);
  assert.equal(pool.state.transactions[0].source_id, "source-tx-2");
});

test("account review lists plan rows and a user toggle changes the atomic commit", async () => {
  const pool = memoryPool();
  const transactions = importedTransactions();
  const preview = await previewTransactionImport({
    pool, personId: 7, sourceSystem: "single_account_statement", transactions,
    knownBalanceAssertions: [{ accountId: 11, balanceDate: "2026-02-28", knownBalanceUnits: "8766" }],
    importReview: { accountId: 11, statementId: "statement-toggle", decisions: transactions.map((transaction) => ({
      externalId: transaction.externalId, decision: "include", sourceRecordId: transaction.externalId,
    })), statementSummaryBasis: {
      beginningDate: "2026-01-01", beginningAmountUnits: "20000",
      endingDate: "2026-02-28", endingAmountUnits: "8766",
      balanceBaselineUnits: "20000", currencyCode: "USD", scale: 2, balanceSign: 1,
    } },
  });
  const listed = await listAccountTransactionImportReviews({ pool, personId: 7, accountId: 11 });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].includedCount, 2);
  assert.deepEqual(listed[0].statementSummary, {
    beginningDate: "2026-01-01", beginningAmountUnits: "20000",
    endingDate: "2026-02-28", endingAmountUnits: "8766", currencyCode: "USD", scale: 2,
    transactionsFound: 2, newTransactionCount: 2, existingTransactionCount: 0,
    excludedTransactionCount: 0, closingBalanceStatus: "planned",
    balanceCheck: { status: "matches", resultingEndingUnits: "8766", statementEndingUnits: "8766" },
  });

  const changed = await updateTransactionImportReviewDecision({
    pool, personId: 7, accountId: 11, importPlanId: preview.importPlanId,
    externalId: "source-tx-1", decision: "exclude",
  });
  assert.equal(changed.includedCount, 1);
  assert.equal(changed.excludedCount, 1);
  assert.equal(changed.statementSummary.newTransactionCount, 1);
  assert.equal(changed.statementSummary.excludedTransactionCount, 1);
  assert.deepEqual(changed.statementSummary.balanceCheck,
    { status: "mismatch", resultingEndingUnits: "10000", statementEndingUnits: "8766" });
  assert.notEqual(changed.previewDigest, preview.previewDigest);

  await commitTransactionImportPlan({ pool, personId: 7, importPlanId: preview.importPlanId });
  assert.deepEqual(pool.state.transactions.map((transaction) => transaction.source_id), ["source-tx-2"]);
});

test("a transaction-list review can reverse every balanced movement sign and restore it", async () => {
  const pool = memoryPool();
  const transaction = importedTransactions()[0];
  const preview = await previewTransactionImport({
    pool, personId: 7, sourceSystem: "single_account_transaction_list", transactions: [transaction],
    importReview: {
      accountId: 11, statementId: "unsigned-card-purchases",
      signInterpretation: { sourceConvention: "unsigned merchant charges",
        summary: "Unsigned values were interpreted as decreases.", confidence: "strong_inference" },
      decisions: [{ externalId: transaction.externalId, decision: "include", sourceRecordId: "row-1" }],
    },
  });

  const reversed = await reverseTransactionImportReviewSigns({
    pool, personId: 7, accountId: 11, importPlanId: preview.importPlanId,
  });
  assert.equal(reversed.rows[0].amountDecimal, "12.34");
  assert.equal(reversed.rows[0].otherLines[0].amountDecimal, "-12.34");
  assert.equal(reversed.signsReversed, true);
  assert.equal(reversed.signInterpretation.summary, "Unsigned values were interpreted as decreases.");
  assert.notEqual(reversed.previewDigest, preview.previewDigest);

  const restored = await reverseTransactionImportReviewSigns({
    pool, personId: 7, accountId: 11, importPlanId: preview.importPlanId,
  });
  assert.equal(restored.rows[0].amountDecimal, "-12.34");
  assert.equal(restored.rows[0].otherLines[0].amountDecimal, "12.34");
  assert.equal(restored.signsReversed, false);
});

test("statement arithmetic remains verifiable when the beginning amount has no date", async () => {
  const pool = memoryPool();
  const transactions = importedTransactions();
  const preview = await previewTransactionImport({
    pool, personId: 7, sourceSystem: "single_account_statement", transactions,
    importReview: { accountId: 11, statementId: "statement-undated-opening",
      decisions: transactions.map((transaction) => ({
        externalId: transaction.externalId, decision: "include", sourceRecordId: transaction.externalId,
      })), statementSummaryBasis: {
        beginningDate: null, beginningAmountUnits: "20000",
        endingDate: "2026-02-28", endingAmountUnits: "8766",
        balanceBaselineUnits: null, currencyCode: "USD", scale: 2, balanceSign: 1,
      } },
  });
  const listed = await listAccountTransactionImportReviews({ pool, personId: 7, accountId: 11 });
  assert.deepEqual(listed[0].statementSummary.balanceCheck,
    { status: "matches", resultingEndingUnits: "8766", statementEndingUnits: "8766" });

  const changed = await updateTransactionImportReviewDecision({
    pool, personId: 7, accountId: 11, importPlanId: preview.importPlanId,
    externalId: "source-tx-1", decision: "exclude",
  });
  assert.deepEqual(changed.statementSummary.balanceCheck,
    { status: "matches", resultingEndingUnits: "8766", statementEndingUnits: "8766" });
});

test("transaction import preserves distinct per-line exchange rates", async () => {
  const pool = memoryPool();
  const transactions = [{
    externalId: "different-line-rates",
    transactionDate: "2026-01-09",
    valuationCurrencyCode: "USD",
    lineItems: [
      { externalId: "1", accountFullName: "Assets:Investments:VTSAX",
        amountDecimal: "1.000", valueDecimal: "100.00" },
      { externalId: "2", accountFullName: "Assets:Investments:VTSAX",
        amountDecimal: "-0.500", valueDecimal: "-60.00" },
      { externalId: "3", accountFullName: "Assets:Checking", amountDecimal: "-40.00" },
    ],
  }];

  const preview = await previewTransactionImport({ pool, personId: 7, sourceSystem: "source_app", transactions });
  assert.equal(preview.readyToCommit, true);
  assert.equal(preview.rejectedTransactionCount, 0);

  await commitTransactionImportPlan({ pool, personId: 7, importPlanId: preview.importPlanId });
  assert.deepEqual(pool.state.lineItems.map((line) => line.value_units), ["10000", "-6000", "-4000"]);
  assert.deepEqual(pool.state.rates, []);
});

test("transaction import rounds USD values while retaining exact BTC quantities", async () => {
  const pool = memoryPool();
  pool.state.currencies.push({ currency_id: 3, owner_person_id: 7,
    CurrencyAbbreviation: "BTC", scale: 8 });
  pool.state.accounts.push({ account_id: 30, AccountName: "Bitcoin", parent_account_id: 10,
    account_currency_id: 3, is_placeholder: 0, archived_at: null });
  const transaction = {
    externalId: "crypto-send", transactionDate: "2026-07-20", valuationCurrencyCode: "USD",
    lineItems: [
      { accountFullName: "Assets:Bitcoin", amountDecimal: "-0.12060432", valueDecimal: "-7818.78377" },
      { accountFullName: "Assets:Checking", amountDecimal: "7818.78" },
    ],
  };
  const preview = await previewTransactionImport({ pool, personId: 7,
    sourceSystem: "coinbase", transactions: [transaction] });
  assert.equal(preview.rejectedTransactionCount, 0);
  assert.equal(preview.readyToCommit, true);
  await commitTransactionImportPlan({ pool, personId: 7, importPlanId: preview.importPlanId });
  assert.equal(pool.state.lineItems[0].amount_units, "-12060432");
  assert.equal(pool.state.lineItems[0].value_units, "-781878");
  const invalid = await previewTransactionImport({ pool, personId: 7,
    sourceSystem: "coinbase", transactions: [{ ...transaction, externalId: "too-precise",
      lineItems: [{ ...transaction.lineItems[0], amountDecimal: "-0.120604321" }, transaction.lineItems[1]] }] });
  assert.equal(invalid.rejectedTransactionCount, 1);
  assert.equal(invalid.transactions[0].errors.some((error) =>
    error.code === "INVALID_DECIMAL_AMOUNT" && error.details.field === "amount_decimal"), true);
});

test("reference rates override source prices and Accounting derives the cash-conversion fee", async () => {
  const pool = memoryPool();
  pool.state.currencies.push({ currency_id: 3, owner_person_id: 7,
    CurrencyAbbreviation: "BTC", scale: 8 });
  pool.state.accounts.push(
    { account_id: 30, AccountName: "Bitcoin", parent_account_id: 10,
      account_currency_id: 3, is_placeholder: 0, archived_at: null },
    { account_id: 31, AccountName: "Conversion Fees", parent_account_id: 20, AccountType: "expense",
      account_currency_id: 1, is_placeholder: 0, archived_at: null },
  );
  pool.state.referenceRates.push(
    { xrate_id: 1, owner_person_id: 7, ValidAt: "2026-09-01 00:00:00",
      from_currency_id: 3, to_currency_id: 1, from_units: "100000000", to_units: "10000000" },
    { xrate_id: 2, owner_person_id: 7, ValidAt: "2026-09-02 00:00:00",
      from_currency_id: 1, to_currency_id: 3, from_units: "8000000", to_units: "100000000" },
  );
  const transaction = {
    externalId: "btc-sale", transactionDate: "2026-09-01", transactionAt: "2026-09-01T23:00:00Z",
    valuationCurrencyCode: "USD", feeAccountFullName: "Expenses:Conversion Fees",
    lineItems: [
      { accountFullName: "Assets:Bitcoin", amountDecimal: "-0.01", valueDecimal: "999.99999" },
      { accountFullName: "Assets:Checking", amountDecimal: "790.00", valueDecimal: "790.00" },
    ],
  };
  const preview = await previewTransactionImport({ pool, personId: 7,
    sourceSystem: "coinbase", transactions: [transaction] });
  assert.equal(preview.readyToCommit, true);
  assert.equal(preview.wouldCreateLineItemCount, 3);
  await commitTransactionImportPlan({ pool, personId: 7, importPlanId: preview.importPlanId });
  assert.equal(pool.state.transactions[0].TransactionDate, "2026-09-01");
  assert.equal(pool.state.lineItems[0].source_at_utc, "2026-09-01 23:00:00.000");
  assert.deepEqual(pool.state.lineItems.map((line) => [line.amount_units, line.value_units]), [
    ["-1000000", "-80000"], ["79000", "79000"], ["1000", "1000"],
  ]);
  const missingFee = await previewTransactionImport({ pool, personId: 7,
    sourceSystem: "coinbase", transactions: [{ ...transaction, externalId: "missing-fee",
      feeAccountFullName: null }] });
  assert.equal(missingFee.rejectedTransactionCount, 1);
  assert.equal(missingFee.transactions[0].errors.some((error) => error.code === "FEE_ACCOUNT_REQUIRED"), true);

  const changing = await previewTransactionImport({ pool, personId: 7,
    sourceSystem: "coinbase", transactions: [{ ...transaction, externalId: "btc-sale-rate-changed" }] });
  assert.equal(changing.readyToCommit, true);
  pool.state.referenceRates.push({ xrate_id: 3, owner_person_id: 7,
    ValidAt: "2026-09-01 23:00:00", from_currency_id: 3, to_currency_id: 1,
    from_units: "100000000", to_units: "9000000" });
  await assert.rejects(
    commitTransactionImportPlan({ pool, personId: 7, importPlanId: changing.importPlanId }),
    (error) => error.code === "IMPORT_PLAN_VALUATION_CHANGED",
  );
  assert.equal(pool.state.transactions.length, 1);
  assert.equal(pool.state.plans.get(changing.importPlanId).invalidation_code, "VALUATION_CHANGED");

  const oneSided = await previewTransactionImport({ pool, personId: 7,
    sourceSystem: "coinbase", transactions: [{ ...transaction, externalId: "one-sided",
      lineItems: [{ ...transaction.lineItems[0], valueDecimal: "0" }] }] });
  assert.equal(oneSided.rejectedTransactionCount, 1);
  assert.equal(oneSided.transactions[0].errors.some((error) => error.code === "TOO_FEW_LINE_ITEMS"), true);

  const { transactionAt: _sourceTime, ...dateOnlyTransaction } = transaction;
  const dateOnly = await previewTransactionImport({ pool, personId: 7,
    sourceSystem: "coinbase", transactions: [{ ...dateOnlyTransaction, externalId: "date-only",
      lineItems: [transaction.lineItems[0], { ...transaction.lineItems[1], amountDecimal: "990.00",
        valueDecimal: "990.00" }] }] });
  assert.equal(dateOnly.readyToCommit, true);
  await commitTransactionImportPlan({ pool, personId: 7, importPlanId: dateOnly.importPlanId });
  assert.equal(pool.state.lineItems[3].source_at_utc, null);
  assert.deepEqual(pool.state.lineItems.slice(3).map((line) => line.value_units),
    ["-100000", "99000", "1000"]);
});

test("transaction import preserves both sides of a crypto transfer and its asset-denominated fee", async () => {
  const pool = memoryPool();
  pool.state.currencies.push({ currency_id: 3, owner_person_id: 7,
    CurrencyAbbreviation: "BTC", scale: 8 });
  pool.state.accounts.push(
    { account_id: 30, AccountName: "Coinbase BTC", parent_account_id: 10,
      account_currency_id: 3, is_placeholder: 0, archived_at: null },
    { account_id: 31, AccountName: "Offline BTC", parent_account_id: 10,
      account_currency_id: 3, is_placeholder: 0, archived_at: null },
    { account_id: 32, AccountName: "Bitcoin Network Fees", parent_account_id: 20,
      account_currency_id: 3, is_placeholder: 0, archived_at: null },
  );
  const preview = await previewTransactionImport({
    pool, personId: 7, sourceSystem: "coinbase_wallet_reconciliation", transactions: [{
      externalId: "coinbase:cb-91+bitcoin:tx-abc",
      transactionDate: "2026-08-18",
      description: "Coinbase to offline wallet",
      valuationCurrencyCode: "USD",
      lineItems: [
        { externalId: "coinbase:cb-91", accountFullName: "Assets:Coinbase BTC",
          amountDecimal: "-0.01010000", valueDecimal: "-606.00" },
        { externalId: "bitcoin:tx-abc", accountFullName: "Assets:Offline BTC",
          amountDecimal: "0.01000000", valueDecimal: "600.00" },
        { externalId: "bitcoin:tx-abc:fee", accountFullName: "Expenses:Bitcoin Network Fees",
          amountDecimal: "0.00010000", valueDecimal: "6.00" },
      ],
    }],
  });
  assert.equal(preview.readyToCommit, true);
  assert.equal(preview.rejectedTransactionCount, 0);

  await commitTransactionImportPlan({ pool, personId: 7, importPlanId: preview.importPlanId });
  assert.deepEqual(pool.state.lineItems.map((line) => line.amount_units),
    ["-1010000", "1000000", "10000"]);
  assert.deepEqual(pool.state.lineItems.map((line) => line.value_units),
    ["-60600", "60000", "600"]);
  assert.deepEqual(pool.state.lineItems.map((line) => line.source_id),
    ["coinbase:cb-91", "bitcoin:tx-abc", "bitcoin:tx-abc:fee"]);
});

test("reconciliation differences are reported without blocking transaction import", async () => {
  const setupPool = (offlineClosingUnits) => {
    const pool = memoryPool();
    pool.state.currencies.push({ currency_id: 3, owner_person_id: 7,
      CurrencyAbbreviation: "BTC", scale: 8 });
    pool.state.accounts.push(
      { account_id: 30, AccountName: "Coinbase BTC", parent_account_id: 10,
        account_currency_id: 3, is_placeholder: 0, archived_at: null, AccountType: "asset" },
      { account_id: 31, AccountName: "Offline BTC", parent_account_id: 10,
        account_currency_id: 3, is_placeholder: 0, archived_at: null, AccountType: "asset" },
      { account_id: 32, AccountName: "Bitcoin Network Fees", parent_account_id: 20,
        account_currency_id: 3, is_placeholder: 0, archived_at: null, AccountType: "expense" },
    );
    pool.state.balanceAssertions.push(
      { account_balance_assertion_id: 1, account_id: 30, balance_date: "2026-08-01",
        known_balance_units: "200000000" },
      { account_balance_assertion_id: 2, account_id: 30, balance_date: "2026-08-31",
        known_balance_units: "198990000" },
      { account_balance_assertion_id: 3, account_id: 31, balance_date: "2026-08-01",
        known_balance_units: "50000000" },
      { account_balance_assertion_id: 4, account_id: 31, balance_date: "2026-08-31",
        known_balance_units: offlineClosingUnits },
    );
    return pool;
  };
  const transaction = {
    externalId: "coinbase:cb-91+bitcoin:tx-abc", transactionDate: "2026-08-18",
    description: "Coinbase to offline wallet", valuationCurrencyCode: "USD",
    lineItems: [
      { externalId: "coinbase:cb-91", accountFullName: "Assets:Coinbase BTC",
        amountDecimal: "-0.01010000", valueDecimal: "-606.00" },
      { externalId: "bitcoin:tx-abc", accountFullName: "Assets:Offline BTC",
        amountDecimal: "0.01000000", valueDecimal: "600.00" },
      { externalId: "bitcoin:tx-abc:fee", accountFullName: "Expenses:Bitcoin Network Fees",
        amountDecimal: "0.00010000", valueDecimal: "6.00" },
    ],
  };
  const reconciliation = { accountIds: [30, 31], openingBalanceDate: "2026-08-01",
    closingBalanceDate: "2026-08-31" };

  const mismatchPool = setupPool("51100000");
  const mismatch = await previewTransactionImport({ pool: mismatchPool, personId: 7,
    sourceSystem: "coinbase_wallet_reconciliation", transactions: [transaction], reconciliation });
  assert.equal(mismatch.readyToCommit, true);
  assert.ok(mismatch.importPlanId);
  assert.equal(mismatch.reconciliationValidation.passed, false);
  assert.equal(mismatch.reconciliationValidation.accounts[1].residualUnits, "100000");
  const mismatchedCommit = await commitTransactionImportPlan({ pool: mismatchPool, personId: 7,
    importPlanId: mismatch.importPlanId });
  assert.equal(mismatchedCommit.createdTransactionCount, 1);
  assert.equal(mismatchedCommit.reconciliationValidation.passed, false);

  const matchingPool = setupPool("51000000");
  const matching = await previewTransactionImport({ pool: matchingPool, personId: 7,
    sourceSystem: "coinbase_wallet_reconciliation", transactions: [transaction], reconciliation });
  assert.equal(matching.readyToCommit, true);
  assert.equal(matching.reconciliationValidation.passed, true);
  const committed = await commitTransactionImportPlan({ pool: matchingPool, personId: 7,
    importPlanId: matching.importPlanId });
  assert.equal(committed.reconciliationValidation.passed, true);
});

test("a changed known balance remains advisory at transaction import commit", async () => {
  const pool = memoryPool();
  pool.state.balanceAssertions.push(
    { account_balance_assertion_id: 1, account_id: 11, balance_date: "2026-08-01",
      known_balance_units: "10000" },
    { account_balance_assertion_id: 2, account_id: 11, balance_date: "2026-08-31",
      known_balance_units: "9000" },
  );
  const reconciliation = { accountIds: [11], openingBalanceDate: "2026-08-01",
    closingBalanceDate: "2026-08-31" };
  const transactions = [{ externalId: "checking-1", transactionDate: "2026-08-15",
    description: "Statement purchase", valuationCurrencyCode: "USD", lineItems: [
      { externalId: "bank-row-1", accountFullName: "Assets:Checking", amountDecimal: "-10.00" },
      { externalId: "merchant-row-1", accountFullName: "Expenses:Food", amountDecimal: "10.00" },
    ] }];
  const preview = await previewTransactionImport({ pool, personId: 7, sourceSystem: "statement",
    transactions, reconciliation });
  assert.equal(preview.readyToCommit, true);
  pool.state.balanceAssertions.find((item) => item.account_balance_assertion_id === 2).known_balance_units = "8000";
  const committed = await commitTransactionImportPlan({ pool, personId: 7, importPlanId: preview.importPlanId });
  assert.equal(committed.reconciliationValidation.passed, false);
  assert.equal(pool.state.plans.get(preview.importPlanId).plan_status, "committed");
  assert.equal(pool.state.transactions.length, 1);
});

test("found statement balances are saved with transactions only when no assertion exists", async () => {
  const pool = memoryPool();
  pool.state.balanceAssertions.push({ account_balance_assertion_id: 1, account_id: 11,
    balance_date: "2026-01-31", known_balance_units: "9000" });
  const preview = await previewTransactionImport({ pool, personId: 7, sourceSystem: "statement",
    transactions: [importedTransactions()[0]], knownBalanceAssertions: [
      { accountId: 11, balanceDate: "2026-01-01", knownBalanceUnits: "10000" },
      { accountId: 11, balanceDate: "2026-01-31", knownBalanceUnits: "8766" },
    ] });
  assert.equal(preview.readyToCommit, true);
  assert.deepEqual(preview.balanceAssertions.map((item) => item.status), ["planned", "preserved"]);
  assert.deepEqual(pool.state.balanceAssertions.map((item) => item.known_balance_units), ["9000"]);
  const committed = await commitTransactionImportPlan({ pool, personId: 7, importPlanId: preview.importPlanId });
  assert.deepEqual(committed.balanceAssertions.map((item) => item.status), ["created", "preserved"]);
  assert.deepEqual(pool.state.balanceAssertions.map((item) => item.known_balance_units), ["9000", "10000"]);
  await commitTransactionImportPlan({ pool, personId: 7, importPlanId: preview.importPlanId });
  assert.equal(pool.state.balanceAssertions.length, 2);
});

test("an assertion entered after preview is preserved when the import commits", async () => {
  const pool = memoryPool();
  const preview = await previewTransactionImport({ pool, personId: 7, sourceSystem: "statement",
    transactions: [importedTransactions()[0]], knownBalanceAssertions: [
      { accountId: 11, balanceDate: "2026-01-31", knownBalanceUnits: "8766" },
    ] });
  assert.equal(preview.balanceAssertions[0].status, "planned");
  pool.state.balanceAssertions.push({ account_balance_assertion_id: 1, account_id: 11,
    balance_date: "2026-01-31", known_balance_units: "9000" });
  const committed = await commitTransactionImportPlan({ pool, personId: 7, importPlanId: preview.importPlanId });
  assert.equal(committed.balanceAssertions[0].status, "preserved");
  assert.equal(committed.balanceAssertions[0].storedKnownBalanceUnits, "9000");
  assert.equal(pool.state.balanceAssertions[0].known_balance_units, "9000");
});

test("statement-job commit links the original PDF only to authoritative account lines and balances", async () => {
  const pool = memoryPool();
  const statementJobId = "f06cf9a5-5b92-4f8c-a0da-30a03831e0a5";
  const evidenceFileId = 44;
  const sourceDigest = `sha256:${"a".repeat(64)}`;
  const transaction = importedTransactions()[0];
  const preview = await previewTransactionImport({
    pool, personId: 7, sourceSystem: "single_account_statement", transactions: [transaction],
    knownBalanceAssertions: [{ accountId: 11, balanceDate: "2026-01-31", knownBalanceUnits: "8766" }],
    importReview: {
      accountId: 11, statementId: sourceDigest, statementJobId, evidenceFileId,
      decisions: [{ externalId: transaction.externalId, decision: "include",
        sourceRecordId: "pdf-row-1" }],
    },
  });
  pool.state.statementJobs.push({ statement_import_job_id: statementJobId, owner_person_id: 7,
    job_status: "preview_ready", import_plan_id: preview.importPlanId,
    account_id: 11, evidence_file_id: evidenceFileId, sha256: "a".repeat(64) });

  const committed = await commitTransactionImportPlan({ pool, personId: 7,
    importPlanId: preview.importPlanId });
  assert.deepEqual(committed.statementEvidence, { statementImportJobId: statementJobId,
    evidenceFileId, lineItemLinkCount: 1, balanceAssertionLinkCount: 1 });
  assert.equal(pool.state.statementJobs[0].job_status, "committed");
  assert.equal(pool.state.lineItemEvidenceLinks.length, 1);
  const linkedLine = pool.state.lineItems.find((line) =>
    line.line_item_id === pool.state.lineItemEvidenceLinks[0].line_item_id);
  assert.equal(linkedLine.account_id, 11);
  assert.equal(pool.state.lineItemEvidenceLinks[0].source_record_id, "pdf-row-1");
  assert.equal(pool.state.lineItems.some((line) => line.account_id === 21
    && pool.state.lineItemEvidenceLinks.some((link) => link.line_item_id === line.line_item_id)), false);
  assert.deepEqual(pool.state.assertionEvidenceLinks.map((link) => link.evidence_file_id), [evidenceFileId]);
});

test("transaction import accepts a zero-value commodity quantity adjustment", async () => {
  const pool = memoryPool();
  const preview = await previewTransactionImport({
    pool, personId: 7, sourceSystem: "source_app", transactions: [{
      externalId: "stock-split", transactionDate: "2023-10-11", description: "150x Stock Split",
      valuationCurrencyCode: "USD", lineItems: [
        { externalId: "shares", accountFullName: "Assets:Investments:VTSAX",
          amountDecimal: "14274.200", valueDecimal: "0.00" },
      ],
    }],
  });

  assert.equal(preview.readyToCommit, true);
  assert.equal(preview.rejectedTransactionCount, 0);
  await commitTransactionImportPlan({ pool, personId: 7, importPlanId: preview.importPlanId });
  assert.deepEqual(pool.state.lineItems.map((line) => line.value_units), ["0"]);
  assert.deepEqual(pool.state.rates, []);
});

test("transaction import retains a balanced native-currency zero transaction", async () => {
  const pool = memoryPool();
  const preview = await previewTransactionImport({
    pool, personId: 7, sourceSystem: "single_account_statement", transactions: [{
      externalId: "zero-interest", transactionDate: "2026-09-28",
      description: "Interest Charge on Balance Transfers", valuationCurrencyCode: "USD",
      lineItems: [
        { externalId: "zero-interest", accountFullName: "Assets:Checking", amountDecimal: "0.00" },
        { externalId: null, accountFullName: "Expenses:Food", amountDecimal: "0.00" },
      ],
    }],
  });

  assert.equal(preview.readyToCommit, true);
  assert.equal(preview.rejectedTransactionCount, 0);
  await commitTransactionImportPlan({ pool, personId: 7, importPlanId: preview.importPlanId });
  assert.deepEqual(pool.state.lineItems.map((line) => [line.amount_units, line.value_units]),
    [["0", "0"], ["0", "0"]]);
});

test("transaction commit persists plan invalidation after an integrity failure", async () => {
  const pool = memoryPool();
  const preview = await previewTransactionImport({
    pool, personId: 7, sourceSystem: "source_app", transactions: importedTransactions(),
  });
  pool.state.plans.get(preview.importPlanId).payload_json += " ";

  await assert.rejects(
    commitTransactionImportPlan({ pool, personId: 7, importPlanId: preview.importPlanId }),
    (error) => error.code === "IMPORT_PLAN_INTEGRITY_FAILURE",
  );
  const status = await getTransactionImportPlan({ pool, personId: 7, importPlanId: preview.importPlanId });
  assert.equal(status.status, "invalidated");
  assert.equal(status.invalidationCode, "PAYLOAD_INTEGRITY_FAILURE");
  assert.equal(pool.state.transactions.length, 0);
});

test("transaction dry run lists every unknown path and does not create a commit plan", async () => {
  const pool = memoryPool();
  const transactions = [{
    externalId: "bad-1",
    transactionDate: "2026-03-01",
    valuationCurrencyCode: "USD",
    lineItems: [
      { accountFullName: "Assets:Missing", amountDecimal: "-1.00" },
      { accountFullName: "Expenses:Missing", amountDecimal: "1.00" },
    ],
  }];
  const preview = await previewTransactionImport({ pool, personId: 7, sourceSystem: "any_source", transactions });
  assert.equal(preview.readyToCommit, false);
  assert.equal(preview.rejectedTransactionCount, 1);
  assert.deepEqual(preview.unknownAccountPaths, ["Assets:Missing", "Expenses:Missing"]);
  assert.equal(preview.importPlanId, null);
  assert.equal(pool.state.plans.size, 0);
});

test("transaction dry run lists an exact account path that is ambiguous", async () => {
  const pool = memoryPool();
  pool.state.accounts.push({ account_id: 22, AccountName: "Checking", parent_account_id: 10,
    account_currency_id: 1, is_placeholder: 0, archived_at: null });
  const preview = await previewTransactionImport({
    pool,
    personId: 7,
    sourceSystem: "any_source",
    transactions: [{
      externalId: "ambiguous-1",
      transactionDate: "2026-03-02",
      valuationCurrencyCode: "USD",
      lineItems: [
        { accountFullName: "Assets:Checking", amountDecimal: "-1.00" },
        { accountFullName: "Expenses:Food", amountDecimal: "1.00" },
      ],
    }],
  });
  assert.equal(preview.readyToCommit, false);
  assert.deepEqual(preview.ambiguousAccountPaths, ["Assets:Checking"]);
  assert.equal(preview.transactions[0].errors[0].code, "AMBIGUOUS_ACCOUNT_PATH");
});

test("identical generic external transaction IDs are deduplicated while conflicting ones are rejected", async () => {
  const pool = memoryPool();
  const [transaction] = importedTransactions();
  const identical = await previewTransactionImport({
    pool, personId: 7, sourceSystem: "generic", transactions: [transaction, structuredClone(transaction)],
  });
  assert.equal(identical.submittedTransactionCount, 2);
  assert.equal(identical.uniqueTransactionCount, 1);
  assert.equal(identical.duplicateInputTransactionCount, 1);
  assert.equal(identical.readyToCommit, true);

  const changed = structuredClone(transaction);
  changed.description = "Different content";
  const conflicting = await previewTransactionImport({
    pool, personId: 7, sourceSystem: "generic-2", transactions: [transaction, changed],
  });
  assert.equal(conflicting.readyToCommit, false);
  assert.equal(conflicting.rejectedTransactionCount, 1);
  assert.equal(conflicting.transactions[0].errors[0].code, "CONFLICTING_DUPLICATE_EXTERNAL_ID");
});

test("transaction import normalizes and summarizes durable question metadata on a suspense line", async () => {
  const normalized = normalizeTransactionImport({
    sourceSystem: "statement",
    transactions: [{
      externalId: "balance-derived-1", transactionDate: "2026-08-31",
      description: "Balance-derived adjustment", valuationCurrencyCode: "USD",
      lineItems: [
        { accountFullName: "Assets:Checking", amountDecimal: "12.50", reconciliationState: "cleared" },
        { accountFullName: "Expenses:Food", amountDecimal: "-12.50", question: {
          audience: " Accountant ", prompt: " Which account does this belong to? ",
        } },
      ],
    }],
  });
  assert.deepEqual(normalized.transactions[0].lineItems[1].question, {
    audience: "accountant", prompt: "Which account does this belong to?",
  });
  const pool = memoryPool();
  const preview = await previewTransactionImport({
    pool, personId: 7, sourceSystem: "statement",
    transactions: normalized.transactions,
  });
  assert.deepEqual(preview.questionSummary, {
    openQuestionCount: 1,
    byAudience: { accountant: 1 },
    bySuspenseAccount: { "Expenses:Food": 1 },
  });
  await commitTransactionImportPlan({ pool, personId: 7, importPlanId: preview.importPlanId });
  const suspenseLine = pool.state.lineItems.find((line) => line.account_id === 21);
  assert.equal(pool.state.lineItems.find((line) => line.account_id === 11).reconciliation_state, "cleared");
  assert.equal(suspenseLine.reconciliation_state, "unreconciled");
  const questionTags = pool.state.tagJoins.filter((join) => join.tagged_line_item_id === suspenseLine.line_item_id)
    .map((join) => pool.state.tags.find((tag) => tag.tag_id === join.tag_id))
    .map((tag) => [tag.tag_key, tag.tag_value]);
  assert.deepEqual(questionTags, [
    ["accounting.question.status", "open"],
    ["accounting.question.audience", "accountant"],
    ["accounting.question.prompt", "Which account does this belong to?"],
  ]);
});

test("a related-accounts preview replaces checking suspense without changing its reconciled posting", async () => {
  const pool = memoryPool();
  const jobId = "a2c29541-fd35-4a63-9198-84c72cd8c616";
  pool.state.currencies.push({ currency_id: 3, owner_person_id: 7, CurrencyAbbreviation: "BTC", scale: 8 });
  pool.state.accounts.push(
    { account_id: 30, AccountName: "Coinbase BTC", parent_account_id: 10, AccountType: "asset",
      account_currency_id: 3, is_placeholder: 0, archived_at: null, is_suspense: 0 },
    { account_id: 31, AccountName: "Conversion Costs", parent_account_id: 20, AccountType: "expense",
      account_currency_id: 1, is_placeholder: 0, archived_at: null, is_suspense: 0 },
    { account_id: 32, AccountName: "USD Suspense", parent_account_id: 10, AccountType: "asset",
      account_currency_id: 1, is_placeholder: 0, archived_at: null, is_suspense: 1 },
  );
  pool.state.statementJobs.push({
    owner_person_id: 7, statement_import_job_id: jobId, account_id: 30, evidence_file_id: 99,
    job_status: "processing", import_plan_id: null,
    anchored_import_json: JSON.stringify({
      accounts: [
        { accountId: 11, role: "preserve" }, { accountId: 32, role: "suspense" }, { accountId: 31, role: "expense" },
      ], referenceRateSourceId: 12, maximumQuoteAgeMinutes: 5,
    }),
  });
  pool.state.referenceRates.push(
    { xrate_id: 90, xrate_source_id: 12, owner_person_id: 7, ValidAt: "2026-12-24 17:17:00",
      from_currency_id: 3, to_currency_id: 1, from_units: "100000000", to_units: "5000000" },
    { xrate_id: 91, xrate_source_id: 13, owner_person_id: 7, ValidAt: "2026-12-24 17:17:59",
      from_currency_id: 3, to_currency_id: 1, from_units: "100000000", to_units: "9900000" },
  );
  pool.state.transactions.push({
    transaction_id: 70, owner_person_id: 7, TransactionDate: "2026-12-26", TransactionState: "posted", valuation_currency_id: 1,
  });
  const checking = {
    transaction_id: 70, line_item_id: 71, account_id: 11, side: "debit", amount_magnitude_units: "370063",
    value_magnitude_units: "370063", amount_units: "370063", value_units: "370063",
    memo: "Bank credit", reconciliation_state: "reconciled", source_at_utc: null,
  };
  pool.state.lineItems.push(checking, {
    transaction_id: 70, line_item_id: 72, account_id: 32, side: "credit", amount_magnitude_units: "370063",
    value_magnitude_units: "370063", amount_units: "-370063", value_units: "-370063",
    memo: "Unknown transfer", reconciliation_state: "unreconciled", open_question: 1,
  });
  const trade = {
    externalId: "coinbase-sale", transactionDate: "2026-12-26", valuationCurrencyCode: "USD",
    replaceSuspenseLineId: 72, feeAccountFullName: "Expenses:Conversion Costs",
    lineItems: [
      { accountFullName: "Assets:Checking", amountDecimal: "3700.63" },
      { accountFullName: "Assets:Coinbase BTC", externalId: "sale-row", amountDecimal: "-0.075",
        sourceAt: "2026-12-24T17:17:59Z", valueDecimal: "0" },
    ],
  };
  const options = { pool, personId: 7, sourceSystem: "coinbase", anchoredJobId: jobId };
  const missingTime = await previewTransactionImport({ ...options, transactions: [{
    ...trade, lineItems: [trade.lineItems[0], { ...trade.lineItems[1], sourceAt: null }],
  }] });
  assert.equal(missingTime.transactions[0].errors[0].code, "ANCHORED_IMPORT_QUOTE_REQUIRED");
  await assert.rejects(previewTransactionImport({ ...options,
    transactions: [{ ...trade, replaceSuspenseLineId: null }] }), { code: "INVALID_ANCHORED_IMPORT" });

  const originalSettings = pool.state.statementJobs[0].anchored_import_json;
  const addOnlySuspense = JSON.parse(originalSettings);
  addOnlySuspense.accounts[1].role = "add_only";
  pool.state.statementJobs[0].anchored_import_json = JSON.stringify(addOnlySuspense);
  await assert.rejects(previewTransactionImport({ ...options, transactions: [trade] }),
    /requires the Add, match, and clear rule/);
  pool.state.statementJobs[0].anchored_import_json = originalSettings;

  const preview = await previewTransactionImport({ ...options, transactions: [trade] });
  assert.equal(preview.wouldCreateTransactionCount, 0);
  assert.equal(preview.wouldReuseTransactionCount, 1);
  assert.equal(preview.summary.anchoredReview.accountChanges.find((row) => row.accountId === 11).amountUnits, "0");
  assert.deepEqual(preview.summary.anchoredReview.transactions[0].lines.map((line) => line.valueUnits),
    ["370063", "-375000", "4937"]);
  assert.equal(pool.state.lineItems.length, 2);

  const commit = await commitTransactionImportPlan({ pool, personId: 7, importPlanId: preview.importPlanId });
  assert.equal(commit.createdTransactionCount, 0);
  assert.equal(commit.reusedTransactionCount, 1);
  assert.deepEqual(pool.state.lineItems.find((line) => line.line_item_id === 71), checking);
  assert.equal(pool.state.lineItems.some((line) => line.line_item_id === 72), false);
  assert.equal(pool.state.lineItems.find((line) => line.account_id === 30).source_at_utc, "2026-12-24 17:17:59.000");
  assert.equal(pool.state.lineItems.find((line) => line.account_id === 31).memo, "Spread");
  assert.equal(pool.state.statementJobs[0].job_status, "committed");
  assert.equal((await commitTransactionImportPlan({ pool, personId: 7, importPlanId: preview.importPlanId })).alreadyCommitted, true);
});

test("an add-only related asset can receive new postings", async () => {
  const pool = memoryPool();
  const jobId = "a2c29541-fd35-4a63-9198-84c72cd8c616";
  pool.state.accounts.push({
    account_id: 30, AccountName: "Brokerage Cash", parent_account_id: 10, AccountType: "asset",
    account_currency_id: 1, is_placeholder: 0, archived_at: null,
  });
  pool.state.statementJobs.push({
    owner_person_id: 7, statement_import_job_id: jobId, account_id: 30, evidence_file_id: 99,
    job_status: "processing", import_plan_id: null,
    anchored_import_json: JSON.stringify({ accounts: [{ accountId: 11, role: "add_only" }] }),
  });
  const preview = await previewTransactionImport({ pool, personId: 7, anchoredJobId: jobId, sourceSystem: "brokerage",
    transactions: [{ externalId: "cash-transfer", transactionDate: "2026-12-26", valuationCurrencyCode: "USD",
      lineItems: [
        { accountFullName: "Assets:Checking", amountDecimal: "-25.00" },
        { accountFullName: "Assets:Brokerage Cash", externalId: "cash-row", amountDecimal: "25.00" },
      ],
    }],
  });
  assert.equal(preview.wouldCreateTransactionCount, 1);
  const result = await commitTransactionImportPlan({ pool, personId: 7, importPlanId: preview.importPlanId });
  assert.equal(result.createdTransactionCount, 1);
  assert.equal(pool.state.lineItems.find((line) => line.account_id === 11).amount_units, "-2500");
});
