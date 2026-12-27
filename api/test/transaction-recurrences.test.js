import assert from "node:assert/strict";
import test from "node:test";
import { recurrenceDates, suggestRecurrenceCadence } from "../../shared/recurrence-calendar.mjs";

process.env.MYSQL_HOST = "127.0.0.1";
process.env.MYSQL_USER = "test";
process.env.MYSQL_DATABASE = "accounting_test";

const { dismissRecurrenceProjection, forecastRecurrences, recurrenceCandidates, saveRecurrence, setRecurrenceActive } =
  await import("../src/transaction-recurrences.js");

test("candidate search includes older merchant matches across bank wording, account, and amount changes", async () => {
  const seedDescription = "RECURRING PURCHASE AT HOSTWINDS.COM, SEATTLE, WA ON 111726 FROM CARD";
  const posting = (id, date, description, accountId, amount) => ({
    transaction_id: id, TransactionDate: date, description, valuation_currency_id: 1,
    account_id: accountId, amount_units: amount, value_units: amount, account_currency_id: 1,
  });
  const pool = { async query(sql, params) {
    if (sql.includes("FROM transactions t WHERE")) {
      assert.deepEqual(params, [30, 7]);
      return [[{ ...posting(30, "2026-11-17", seedDescription, 11, "1400"), TransactionState: "posted" }]];
    }
    if (sql.includes("FROM line_items li JOIN accounts")) return [[{
      line_item_id: 5, account_id: 11, amount_units: "1400", value_units: "1400",
      account_currency_id: 1, CurrencyAbbreviation: "USD", scale: 2,
    }]];
    if (sql.startsWith("WITH eligible")) {
      assert.match(sql, /LIMIT 2500\s+\), selected AS \(/);
      assert.match(sql, /UNION DISTINCT\s+SELECT transaction_id FROM eligible WHERE \? <> '' AND LOCATE/);
      assert.deepEqual(params, [7, "2026-12-02", 30, "accounting.recurrence", null, null, "2026-12-02", "hostwinds", "hostwinds"]);
      return [[
        posting(29, "2026-10-17", "RECURRING PURCHASE AT ADOBE PREMIERE", 11, "1400"),
        posting(28, "2026-10-17", "PRE AUTHORIZATION DEBIT AT HOSTWINDS", 42, "1300"),
        posting(18, "2024-02-17", "HOSTWINDS.COM SEATTLE WA", 43, "1200"),
        posting(12, "2020-12-17", "TO PAY HOSTWINDS", 44, "900"),
      ]];
    }
    return [[]];
  } };
  const matches = await recurrenceCandidates(pool, 7, "2026-12-02", 30);
  assert.deepEqual(matches.map(({ id }) => id), [18, 28, 12]);
  assert.ok(matches.every(({ state, postings }) => state === "posted" && postings.length === 1));
});

test("calendar recurrence repeats on the anchor day where possible", () => {
  assert.deepEqual(recurrenceDates("2026-01-31", "monthly", "2026-02-01", "2026-04-30"), [
    "2026-02-28", "2026-03-31", "2026-04-30",
  ]);
  assert.deepEqual(recurrenceDates("2026-09-15", "quarterly", "2026-12-02", "2027-03-15"), ["2026-12-15", "2027-03-15"]);
  assert.deepEqual(recurrenceDates("2026-08-31", "semiannual", "2027-01-01", "2027-08-31"), ["2027-02-28", "2027-08-31"]);
  assert.deepEqual(recurrenceDates("2024-02-29", "annual", "2027-01-01", "2028-03-01"), ["2027-02-28", "2028-02-29"]);
  assert.deepEqual(recurrenceDates("2026-11-20", "weekly", "2026-12-02", "2026-12-15"), ["2026-12-04", "2026-12-11"]);
});

test("cadence suggestion uses the dates of the selected occurrences", () => {
  assert.equal(suggestRecurrenceCadence(["2026-09-15", "2026-03-15", "2026-06-14"]), "quarterly");
  assert.equal(suggestRecurrenceCadence(["2025-12-15", "2026-06-15", "2026-12-15"]), "semiannual");
  assert.equal(suggestRecurrenceCadence(["2026-05-05", "2026-05-05"]), null);
  assert.equal(suggestRecurrenceCadence(["2026-05-05", "2026-05-22"]), null);
});

function saveFixture(transactions, matchingSeries = [], ordinaryTag = null) {
  const calls = [];
  const connection = {
    async beginTransaction() { calls.push("begin"); },
    async commit() { calls.push("commit"); },
    async rollback() { calls.push("rollback"); },
    release() { calls.push("release"); },
    async query(sql, params) {
      calls.push({ sql, params });
      if (ordinaryTag && sql.includes("SELECT tag.tag_id, tag.tag_key")) {
        return [[{ tag_id: 15, tag_key: "label", tag_value: "Internet" }]];
      }
      if (ordinaryTag && sql.includes("FROM lineitems_tags_join")) return [ordinaryTag.lines ?? []];
      if (ordinaryTag && sql.includes("FROM accounts_tags_join")) return [ordinaryTag.accounts ?? []];
      if (ordinaryTag && sql.startsWith("SELECT tagged_transaction_id FROM transactions_tags_join")) {
        return [ordinaryTag.ids.map((tagged_transaction_id) => ({ tagged_transaction_id }))];
      }
      if (sql.includes("SELECT tag.tag_id, tag.tag_value")) return [[recurrenceTag]];
      if (sql.includes("FROM transactions_tags_join")) return [matchingSeries];
      if (sql.includes("FROM transactions")) return [transactions];
      if (sql.includes("INSERT INTO tags")) return [{ insertId: 20 }];
      return [{}];
    },
  };
  return { pool: { async getConnection() { return connection; } }, calls };
}

const savedSeries = {
  personId: 7, label: "Internet", cadence: "quarterly", anchorDate: "2026-12-15",
  asOf: "2026-12-02", templateTransactionId: 2, transactionIds: [2, 1, 2],
};
const pastTransactions = [
  { transaction_id: 1, TransactionDate: "2026-06-15", TransactionState: "posted" },
  { transaction_id: 2, TransactionDate: "2026-09-15", TransactionState: "posted" },
];
const recurrenceTag = { tag_id: 20, tag_value: "Internet", recurrence_cadence: "quarterly",
  recurrence_anchor_date: "2026-09-15", recurrence_active: 1, recurrence_template_transaction_id: null };

test("confirmation writes the schedule on the tag and links only the confirmed transactions", async () => {
  const { pool, calls } = saveFixture(pastTransactions);
  assert.deepEqual(await saveRecurrence({ ...savedSeries, pool }), { tagId: 20 });
  assert.deepEqual(calls[1].params, [7, 1, 2]);
  assert.match(calls[1].sql, /FOR UPDATE/);
  assert.match(calls[3].sql, /INSERT INTO tags \(.*recurrence_cadence/);
  assert.deepEqual(calls[3].params, [7, "accounting.recurrence", "Internet", "quarterly", "2026-12-15", 2]);
  assert.match(calls[4].sql, /INSERT INTO transactions_tags_join/);
  assert.deepEqual(calls[4].params, [20, 1, 20, 2]);
  assert.deepEqual(calls.slice(-2), ["commit", "release"]);
});

test("setup can start with a missed expected date after the confirmed payments", async () => {
  const { pool, calls } = saveFixture(pastTransactions);
  await saveRecurrence({ ...savedSeries, pool, anchorDate: "2026-11-27" });
  assert.equal(calls[3].params[4], "2026-11-27");
  await assert.rejects(
    saveRecurrence({ ...savedSeries, pool, anchorDate: "2026-09-15" }),
    /first expected date must follow the selected transactions/,
  );
});

test("editing and stopping a series update its owned tag", async () => {
  const { pool, calls } = saveFixture(pastTransactions);
  await saveRecurrence({ ...savedSeries, pool, tagId: 20, cadence: "semiannual" });
  assert.deepEqual(calls[1].params, [7, "accounting.recurrence", 20]);
  assert.match(calls[4].sql, /UPDATE tags\s+SET tag_value = \?, recurrence_cadence = \?/);
  assert.deepEqual(calls[4].params, ["Internet", "semiannual", "2026-12-15", 2, 20, 7]);
  await setRecurrenceActive(pool, 7, 20, false);
  assert.match(calls.at(-3).sql, /UPDATE tags SET recurrence_active = \?/);
  assert.deepEqual(calls.at(-3).params, [false, 20, 7]);
});

test("making a saved tag recurring preserves its ID and applies the reviewed membership", async () => {
  const { pool, calls } = saveFixture(pastTransactions, [], { ids: [1, 3] });
  const result = await saveRecurrence({ ...savedSeries, pool, sourceTagId: 15, reviewedTagTransactionIds: [1, 3] });
  assert.deepEqual(result, { tagId: 15 });
  const lookup = calls.find((call) => call.sql?.includes("SELECT tag.tag_id, tag.tag_key"));
  assert.deepEqual(lookup.params, [15, 7]);
  assert.match(lookup.sql, /FOR UPDATE/);
  const update = calls.find((call) => call.sql?.startsWith("UPDATE tags"));
  assert.match(update.sql, /tag_key = \?, recurrence_active = 1/);
  assert.deepEqual(update.params, ["Internet", "quarterly", "2026-12-15", 2, "accounting.recurrence", 15, 7]);
  assert.deepEqual(calls.find((call) => call.sql?.startsWith("DELETE FROM transactions_tags_join")).params, [15, 1, 2]);
  assert.ok(!calls.some((call) => call.sql?.startsWith("INSERT INTO tags")));
});

test("a saved tag can only be converted after its assignments have been safely reviewed", async () => {
  const input = { ...savedSeries, sourceTagId: 15, reviewedTagTransactionIds: [1, 3] };
  const changed = saveFixture(pastTransactions, [], { ids: [1, 4] });
  await assert.rejects(saveRecurrence({ ...input, pool: changed.pool }), /assignments changed/);
  const split = saveFixture(pastTransactions, [], { ids: [1, 3], lines: [{ tag_id: 15 }] });
  await assert.rejects(saveRecurrence({ ...input, pool: split.pool }), /used on splits/);
  const account = saveFixture(pastTransactions, [], { ids: [1, 3], accounts: [{ tag_id: 15 }] });
  await assert.rejects(saveRecurrence({ ...input, pool: account.pool }), /groups accounts/);
  for (const { calls } of [changed, split, account]) {
    assert.ok(!calls.some((call) => call.sql?.startsWith("UPDATE tags")));
    assert.deepEqual(calls.slice(-2), ["rollback", "release"]);
  }
});

test("a transaction must be owned, posted, and available for the series", async () => {
  const otherSeries = saveFixture(pastTransactions, [{ tagged_transaction_id: 1 }]);
  await assert.rejects(saveRecurrence({ ...savedSeries, pool: otherSeries.pool }), { status: 409 });
  const otherOwner = saveFixture(pastTransactions.slice(0, 1));
  await assert.rejects(saveRecurrence({ ...savedSeries, pool: otherOwner.pool }), /your ledger/);
  assert.deepEqual(otherOwner.calls.slice(-2), ["rollback", "release"]);
});

function forecastFixture(rule, latestDate) {
  return { async query(sql, params) {
    assert.match(sql.trim(), /^SELECT /u);
    if (sql.includes("SELECT tag.tag_id, tag.tag_value")) return [[rule, { ...rule, tag_id: 21, recurrence_active: 0 }]];
    if (sql.includes("SELECT tag.tag_id, t.transaction_id")) return [[{
      tag_id: rule.tag_id, transaction_id: 2, TransactionDate: latestDate, TransactionState: "posted",
    }]];
    if (sql.includes("FROM transactions t WHERE")) {
      assert.deepEqual(params, [2, 7]);
      return [[{ ...pastTransactions[1], TransactionDate: latestDate, description: rule.tag_value, valuation_currency_id: 1 }]];
    }
    if (sql.includes("FROM line_items li JOIN accounts")) {
      return [[
        { line_item_id: 51, account_id: 2, AccountName: "Internet", amount_units: 7000, CurrencyAbbreviation: "USD", scale: 2 },
        { line_item_id: 52, account_id: 1, AccountName: "Checking", amount_units: -7000, CurrencyAbbreviation: "USD", scale: 2 },
      ]];
    }
    return [[]];
  } };
}

test("forecast generates complete read-only projections and omits stopped series", async () => {
  const pool = forecastFixture(recurrenceTag, "2026-12-15");
  const forecast = await forecastRecurrences(pool, 7, "2026-12-02", 365);
  assert.deepEqual(forecast.projected.map((item) => item.date), ["2027-03-15", "2027-06-15", "2027-09-15"]);
  assert.equal(forecast.projected[0].transaction.lineItems.length, 2);
  assert.equal("id" in forecast.projected[0].transaction, false);
  assert.equal(forecast.series.length, 2);
});

test("forecast keeps overdue rent visible until the series includes the posted payment", async () => {
  const rent = { ...recurrenceTag, tag_value: "Rent", recurrence_cadence: "monthly", recurrence_anchor_date: "2026-12-01" };
  const pending = forecastFixture(rent, "2026-11-01");
  const onDueDate = await forecastRecurrences(pending, 7, "2026-12-01", 30);
  assert.deepEqual(onDueDate.projected.map(({ date, overdue }) => [date, overdue]), [["2026-12-01", false]]);
  const fiveDaysLate = await forecastRecurrences(pending, 7, "2026-12-06", 30);
  assert.deepEqual(fiveDaysLate.projected.map(({ date, overdue }) => [date, overdue]), [
    ["2026-12-01", true], ["2027-01-01", false],
  ]);
  const paidLate = await forecastRecurrences(forecastFixture(rent, "2026-12-06"), 7, "2026-12-06", 30);
  assert.deepEqual(paidLate.projected.map(({ date, overdue }) => [date, overdue]), [["2027-01-01", false]]);
});

test("dismissing through an overdue date advances the tag cutoff and leaves later cycles visible", async () => {
  const rent = { ...recurrenceTag, tag_value: "Rent", recurrence_cadence: "monthly", recurrence_anchor_date: "2026-10-01" };
  const reads = forecastFixture(rent, "2026-09-01");
  const connection = {
    async beginTransaction() {}, async commit() {}, async rollback() {}, release() {},
    async query(sql, params) {
      if (sql.includes("FOR UPDATE")) {
        assert.deepEqual(params, [7, "accounting.recurrence", 20]);
      }
      if (sql.startsWith("UPDATE tags SET recurrence_dismissed_through")) {
        assert.deepEqual(params, ["2026-11-01", 20, 7]);
        rent.recurrence_dismissed_through = params[0];
        return [{}];
      }
      return reads.query(sql, params);
    },
  };
  const pool = { ...reads, async getConnection() { return connection; } };
  await assert.rejects(dismissRecurrenceProjection(pool, 7, 20, "2027-01-01", "2026-12-06"), /Only overdue/);
  assert.deepEqual(await dismissRecurrenceProjection(pool, 7, 20, "2026-11-01", "2026-12-06"),
    { tagId: 20, dismissedThrough: "2026-11-01" });
  assert.deepEqual(await dismissRecurrenceProjection(pool, 7, 20, "2026-10-01", "2026-12-06"),
    { tagId: 20, dismissedThrough: "2026-11-01" });
  const forecast = await forecastRecurrences(pool, 7, "2026-12-06", 30);
  assert.deepEqual(forecast.projected.map(({ date }) => date), ["2026-12-01", "2027-01-01"]);
});

test("forecast recovers a missed cycle skipped by older setup when the saved date follows the same schedule", async () => {
  const rent = { ...recurrenceTag, tag_value: "Rent", recurrence_cadence: "monthly", recurrence_anchor_date: "2026-12-28" };
  const pending = await forecastRecurrences(forecastFixture(rent, "2026-10-28"), 7, "2026-12-02", 30);
  assert.deepEqual(pending.projected.map(({ date, overdue }) => [date, overdue]), [
    ["2026-11-28", true], ["2026-12-28", false],
  ]);
  const paid = await forecastRecurrences(forecastFixture(rent, "2026-11-28"), 7, "2026-12-02", 30);
  assert.deepEqual(paid.projected.map(({ date, overdue }) => [date, overdue]), [["2026-12-28", false]]);

  const changedSchedule = { ...rent, recurrence_anchor_date: "2026-12-15" };
  const forecast = await forecastRecurrences(forecastFixture(changedSchedule, "2026-10-28"), 7, "2026-12-02", 30);
  assert.deepEqual(forecast.projected.map(({ date, overdue }) => [date, overdue]), [["2026-12-15", false]]);
});
