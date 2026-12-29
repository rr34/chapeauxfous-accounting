import test from "node:test";
import assert from "node:assert/strict";
import { importRateSourceCsv, listExchangeImportRateSources, parseRateSourceCsv } from "../src/exchange-rate-sources.js";

const source = {
  id: 3, fromCurrencyId: 8, toCurrencyId: 1, timestampColumn: "Time", priceColumn: "Close",
  timestampFormat: "iso", latestAt: null, intervalMinutes: 30,
};
const csv = Buffer.from("Time,Close\n2024-01-01T00:00Z,42000.50\n2024-01-01T01:00Z,42050.00\n");

test("CSV mappings handle quoted fields and normalize supported times to UTC", () => {
  const rates = parseRateSourceCsv('\uFEFF"Time","Close","note"\r\n"2024-01-01T00:00:00-05:00","42,000.50","a\nb"\r\n', source);
  assert.deepEqual(rates, [{
    valid_at: "2024-01-01T05:00:00.000Z", from_currency_id: 8, to_currency_id: 1,
    from_decimal: "1", to_decimal: "42,000.50", source_record_number: 2,
  }]);
  for (const [timestampFormat, input] of [
    ["utc", "2024-01-01 05:00"], ["unix_seconds", "1704085200"], ["unix_milliseconds", "1704085200000"],
  ]) {
    assert.equal(parseRateSourceCsv(`Time,Close\n${input},1`, { ...source, timestampFormat })[0].valid_at, rates[0].valid_at);
  }
  assert.throws(() => parseRateSourceCsv("Time,Close\n2024-02-30T12:00Z,1", source), /Invalid timestamp/);
  assert.throws(() => parseRateSourceCsv("Time,Close\n2024-01-01T12:00,1", source), /Invalid timestamp/);
  assert.throws(() => parseRateSourceCsv('Time,Close\n2024-01-01T12:00Z,"invalid', source), /quoting/);
  assert.throws(() => parseRateSourceCsv("Time,Close,Close\n", source), /each occur once/);
});

test("saved-source preview and import preserve freshness, provenance, and an atomic replay", async () => {
  const rows = [{ xrate_id: 1, ValidAt: "2024-01-01 00:00:00", from_units: "100000000", to_units: "4200050" }];
  const connection = {
    async beginTransaction() {}, async commit() {}, async rollback() {}, release() {},
    async query(sql, values) {
      if (sql.includes("FROM people2_people")) return [[{ person_id: 7 }]];
      if (sql.includes("FROM currencies")) return [[{ currency_id: 8, scale: 8 }, { currency_id: 1, scale: 2 }]];
      if (sql.includes("FROM xrates")) return [rows];
      if (sql.includes("INSERT INTO xrates")) {
        assert.match(sql, /xrate_source_id/);
        assert.deepEqual(values, [7, "2024-01-01 01:00:00.000", "100000000", 8, "4205000", 1, 3]);
        rows.push({ xrate_id: 2, ValidAt: values[1].slice(0, 19), from_units: values[2], to_units: values[4] });
        return [{ affectedRows: 1 }];
      }
      throw new Error(sql);
    },
  };
  const pool = {
    async query(sql, [personId, sourceId]) {
      assert.match(sql, /WHERE s\.owner_person_id = \? AND s\.xrate_source_id = \?/);
      return [personId === 7 && sourceId === 3 ? [source] : []];
    },
    async getConnection() { return connection; },
  };
  const input = { pool, personId: 7, sourceId: 3, csv };
  await assert.rejects(importRateSourceCsv({ ...input, personId: 10 }), { status: 404 });
  await assert.rejects(importRateSourceCsv({ ...input, csv: Buffer.from([255]) }), /UTF-8/);
  const preview = await importRateSourceCsv({ ...input, preview: true });
  assert.deepEqual([preview.submittedCount, preview.createdCount, preview.reusedCount], [2, 1, 1]);
  assert.equal(preview.lastAt, "2024-01-01T01:00:00.000Z");
  assert.equal(preview.gapCount, 1);
  assert.equal(rows.length, 1);
  assert.deepEqual(await importRateSourceCsv(input), { ...preview, gapCount: 0 });
  const replay = await importRateSourceCsv(input);
  assert.deepEqual([replay.createdCount, replay.reusedCount], [0, 2]);
  await assert.rejects(importRateSourceCsv({ ...input, csv: Buffer.from(String(csv).replace("42000.50", "41000.50")) }),
    { code: "REFERENCE_RATE_CONFLICT" });
  assert.equal(rows.length, 2);
});

test("the exchange import picker includes saved sources and reference rates without a saved source", async () => {
  const pool = { async query(sql, params) {
    if (sql.includes("FROM xrate_sources")) {
      assert.deepEqual(params, [7]);
      return [[{ ...source, name: "Daily BTC" }, { ...source, id: 4, fromCurrencyId: 9 }]];
    }
    assert.match(sql, /x\.xrate_type = 'reference'/);
    assert.match(sql, /x\.xrate_source_id IS NULL/);
    assert.deepEqual(params, [8, 7]);
    return [[{ currency_id: "1", CurrencyAbbreviation: "USD", anchorCode: "BTC" }]];
  } };

  assert.deepEqual(await listExchangeImportRateSources(pool, 7, 8), [
    { id: 3, name: "Daily BTC", settlementCurrencyId: 1 },
    { id: null, name: "BTC/USD reference rates (no saved source)", settlementCurrencyId: 1 },
  ]);
});
