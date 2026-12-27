import assert from "node:assert/strict";
import test from "node:test";

process.env.MYSQL_HOST = "127.0.0.1";
process.env.MYSQL_USER = "test";
process.env.MYSQL_DATABASE = "accounting_test";

const { changeAccountTag, changeTransactionTag } = await import("../src/transaction-tags.js");
const { listTransactionsPage } = await import("../src/accounting.js");

function fixture(responses) {
  const queries = [];
  const lifecycle = [];
  const connection = {
    async beginTransaction() { lifecycle.push("begin"); },
    async commit() { lifecycle.push("commit"); },
    async rollback() { lifecycle.push("rollback"); },
    release() { lifecycle.push("release"); },
    async query(sql, params) {
      queries.push({ sql, params });
      assert.ok(responses.length, `Unexpected query: ${sql}`);
      return [responses.shift()];
    },
  };
  return { pool: { async getConnection() { return connection; } }, queries, lifecycle };
}

test("transaction and split assignments reuse the same owned tag", async () => {
  const assignment = { tag_id: 4, tag_key: "label", tag_value: "Conference" };
  const existing = [{ ...assignment, line_item_id: null }];
  const header = fixture([[{ transaction_id: 33 }], { insertId: 4 }, {}, existing]);
  const input = { personId: 7, transactionId: 33, action: "add" };
  const transactionTags = await changeTransactionTag({ ...input, pool: header.pool, label: " Conference " });
  assert.deepEqual(header.queries[1].params, [7, "label", "Conference"]);
  assert.match(header.queries[2].sql, /INSERT INTO transactions_tags_join.*ON DUPLICATE KEY UPDATE/u);
  assert.deepEqual(header.queries[2].params, [33, 4]);
  assert.deepEqual(transactionTags, [{ id: 4, key: "label", value: "Conference", lineItemId: null }]);

  const line = fixture([[{ transaction_id: 33 }], [{ line_item_id: 12 }], [{ tag_id: 4 }], {},
    [...existing, { ...assignment, line_item_id: 12 }]]);
  const splitTags = await changeTransactionTag({ ...input, pool: line.pool, lineItemId: 12, tagId: 4 });
  assert.deepEqual(line.queries[1].params, [12, 33]);
  assert.deepEqual(line.queries[2].params, [4, 7]);
  assert.match(line.queries[3].sql, /INSERT INTO lineitems_tags_join.*ON DUPLICATE KEY UPDATE/u);
  assert.deepEqual(line.queries[3].params, [12, 4]);
  assert.deepEqual(splitTags.map((tag) => tag.lineItemId), [null, 12]);
  assert.deepEqual(line.lifecycle, ["begin", "commit", "release"]);
});

test("removing a tag affects only the chosen assignment", async () => {
  const remaining = [{ tag_id: 4, tag_key: "label", tag_value: "Conference", line_item_id: 12 }];
  const { pool, queries } = fixture([[{ transaction_id: 33 }], [{ tag_id: 4 }], {}, remaining]);
  const result = await changeTransactionTag({ pool, personId: 7, transactionId: 33, tagId: 4, action: "remove" });
  assert.equal(queries[2].sql, "DELETE FROM transactions_tags_join WHERE tagged_transaction_id = ? AND tag_id = ?");
  assert.deepEqual(queries[2].params, [33, 4]);
  assert.equal(result[0].lineItemId, 12);
});

test("account tag edits reuse the owned tag catalog and change only the account assignment", async () => {
  const assignment = { account_id: 17, tag_id: 4, tag_key: "label", tag_value: "Working balances" };
  const account = fixture([[{ account_id: 17 }], [{ tag_id: 4 }], {}, [assignment]]);
  const input = { personId: 7, accountId: 17, tagId: 4 };
  const tags = await changeAccountTag({ ...input, pool: account.pool, action: "add" });
  assert.deepEqual(account.queries[0].params, [17, 7]);
  assert.deepEqual(account.queries[1].params, [4, 7]);
  assert.match(account.queries[1].sql, /tag_key <> 'accounting\.recurrence' FOR UPDATE/);
  assert.match(account.queries[2].sql, /INSERT INTO accounts_tags_join.*ON DUPLICATE KEY UPDATE/);
  assert.deepEqual(account.queries[2].params, [17, 4]);
  assert.deepEqual(tags, [{ id: 4, key: "label", value: "Working balances" }]);

  const removal = fixture([[{ account_id: 17 }], [{ tag_id: 4 }], {}, []]);
  assert.deepEqual(await changeAccountTag({ ...input, pool: removal.pool, action: "remove" }), []);
  assert.equal(removal.queries[2].sql, "DELETE FROM accounts_tags_join WHERE tagged_account_id = ? AND tag_id = ?");
  const forbidden = fixture([[]]);
  await assert.rejects(changeAccountTag({ ...input, pool: forbidden.pool, action: "add" }), { code: "ACCOUNT_NOT_FOUND" });
});

test("tag edits require ownership, an in-transaction split, and a non-question tag", async () => {
  const input = { personId: 7, transactionId: 33, tagId: 4, action: "remove" };
  const unauthorized = fixture([[]]);
  await assert.rejects(changeTransactionTag({ ...input, pool: unauthorized.pool }), { code: "TRANSACTION_NOT_FOUND" });
  assert.deepEqual(unauthorized.queries[0].params, [33, 7]);

  const otherSplit = fixture([[{ transaction_id: 33 }], []]);
  await assert.rejects(changeTransactionTag({ ...input, pool: otherSplit.pool, lineItemId: 12 }), { code: "LINE_ITEM_NOT_FOUND" });
  assert.equal(otherSplit.queries.length, 2);

  const protectedTag = fixture([[{ transaction_id: 33 }], []]);
  await assert.rejects(changeTransactionTag({ ...input, pool: protectedTag.pool }), { code: "TAG_NOT_FOUND" });
  assert.match(protectedTag.queries[1].sql, /tag_key NOT LIKE 'accounting\.question\.%'/);
  assert.deepEqual(protectedTag.lifecycle, ["begin", "rollback", "release"]);
});

test("the across-account tag filter checks either target without multiplying ledger rows", async () => {
  const pool = { async query(sql, params) {
    assert.match(sql, /WHERE t.owner_person_id = \? AND EXISTS/);
    assert.match(sql, /tag.owner_person_id = t.owner_person_id/);
    assert.match(sql, /EXISTS \(SELECT 1 FROM transactions_tags_join/);
    assert.match(sql, /OR EXISTS \(SELECT 1 FROM line_items posting\s+JOIN lineitems_tags_join/);
    assert.deepEqual(params, [7, 4, 39, 7, 39, 7, 39, 2]);
    return [[{ transaction_id: 33, TransactionDate: "2026-11-01", TransactionAtUtc: null,
      CurrencyAbbreviation: "USD", line_item_count: 2 }]];
  } };
  const result = await listTransactionsPage(pool, 7, { tagId: 4, beforeTransactionId: 39, limit: 1 });
  assert.equal(result.transactions[0].lineItemCount, 2);
});
