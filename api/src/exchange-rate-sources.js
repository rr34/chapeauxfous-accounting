import { z } from "zod";
import { createReferenceRates, SAVED_RATE_SOURCE_MAX_ROWS } from "./reference-rates.js";

const sourceMetadata = z.object({
  name: z.string().trim().min(1, "Enter a source name.").max(120),
  url: z.string().trim().max(2048).refine((value) => {
    if (!value) return true;
    try { return ["https:", "http:"].includes(new URL(value).protocol); } catch { return false; }
  }, "Enter a valid HTTP or HTTPS source URL."),
  notes: z.string().trim().max(2000),
});

const sourceDefinition = sourceMetadata.extend({
  fromCurrencyId: z.number().int().positive(),
  toCurrencyId: z.number().int().positive(),
  timestampColumn: z.string().trim().min(1).max(120),
  priceColumn: z.string().trim().min(1).max(120),
  timestampFormat: z.enum(["iso", "utc", "unix_seconds", "unix_milliseconds"]),
  intervalMinutes: z.number().int().positive().max(525600).nullish(),
}).refine((source) => source.fromCurrencyId !== source.toCurrencyId, "Choose two different currencies.")
  .refine((source) => source.timestampColumn !== source.priceColumn, "Choose two different CSV columns.");

function sourceError(message, status = 400) {
  return Object.assign(new Error(message), { status, code: status === 404 ? "RATE_SOURCE_NOT_FOUND" : "INVALID_RATE_SOURCE" });
}

function validate(schema, body) {
  const result = schema.safeParse(body);
  if (!result.success) throw sourceError(result.error.issues[0].message);
  return result.data;
}

const sourceSelect = `
  SELECT s.xrate_source_id AS id, s.source_name AS name, s.source_url AS url, s.source_notes AS notes,
         s.from_currency_id AS fromCurrencyId, s.to_currency_id AS toCurrencyId,
         s.timestamp_column AS timestampColumn, s.price_column AS priceColumn,
         s.timestamp_format AS timestampFormat, s.interval_minutes AS intervalMinutes,
         (SELECT MAX(x.ValidAt) FROM xrates x WHERE x.xrate_source_id = s.xrate_source_id
           AND x.owner_person_id = s.owner_person_id) AS latestAt
    FROM xrate_sources s WHERE s.owner_person_id = ?`;

function mapSource(row) {
  return {
    ...row,
    id: Number(row.id),
    fromCurrencyId: Number(row.fromCurrencyId),
    toCurrencyId: Number(row.toCurrencyId),
    latestAt: row.latestAt == null ? null : row.latestAt.replace(" ", "T") + "Z",
  };
}

export async function listRateSources(pool, personId) {
  const [rows] = await pool.query(`${sourceSelect} ORDER BY s.source_name, s.xrate_source_id`, [personId]);
  return rows.map(mapSource);
}

export async function listExchangeImportRateSources(pool, personId, currencyId) {
  const sources = (await listRateSources(pool, personId))
    .filter((source) => source.fromCurrencyId === currencyId || source.toCurrencyId === currencyId)
    .map((source) => ({ id: source.id, name: source.name, settlementCurrencyId:
      source.fromCurrencyId === currencyId ? source.toCurrencyId : source.fromCurrencyId }));
  const [pairs] = await pool.query(
    `SELECT DISTINCT counter_currency.currency_id, counter_currency.CurrencyAbbreviation, anchor.CurrencyAbbreviation AS anchorCode
       FROM xrates x
       JOIN currencies anchor ON anchor.currency_id = ?
       JOIN currencies counter_currency ON counter_currency.currency_id = IF(x.from_currency_id = anchor.currency_id,
         x.to_currency_id, x.from_currency_id)
      WHERE x.owner_person_id = ? AND x.xrate_type = 'reference'
        AND x.transaction_id IS NULL AND x.xrate_source_id IS NULL
        AND (x.from_currency_id = anchor.currency_id OR x.to_currency_id = anchor.currency_id)
        AND counter_currency.currency_id <> anchor.currency_id
      ORDER BY counter_currency.CurrencyAbbreviation, counter_currency.currency_id`, [currencyId, personId],
  );
  return [...sources, ...pairs.map((pair) => ({
    id: null,
    name: `${pair.anchorCode.trim()}/${pair.CurrencyAbbreviation.trim()} reference rates (no saved source)`,
    settlementCurrencyId: Number(pair.currency_id),
  }))];
}

async function getRateSource(pool, personId, sourceId) {
  const [rows] = await pool.query(`${sourceSelect} AND s.xrate_source_id = ?`, [personId, sourceId]);
  if (!rows.length) throw sourceError("Exchange rate source not found.", 404);
  return mapSource(rows[0]);
}

export async function createRateSource(pool, personId, input) {
  const source = validate(sourceDefinition, input);
  const [currencies] = await pool.query(
    `SELECT currency_id FROM currencies WHERE currency_id IN (?, ?)
       AND (owner_person_id IS NULL OR owner_person_id = ?)`,
    [source.fromCurrencyId, source.toCurrencyId, personId],
  );
  if (currencies.length !== 2) throw sourceError("Choose currencies accessible to this ledger.");
  const [result] = await pool.query(
    `INSERT INTO xrate_sources (owner_person_id, source_name, source_url, source_notes,
         from_currency_id, to_currency_id, timestamp_column, price_column, timestamp_format, interval_minutes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [personId, source.name, source.url || null, source.notes || null, source.fromCurrencyId,
      source.toCurrencyId, source.timestampColumn, source.priceColumn, source.timestampFormat, source.intervalMinutes ?? null],
  );
  return getRateSource(pool, personId, result.insertId);
}

export async function updateRateSource(pool, personId, sourceId, input) {
  const source = validate(sourceMetadata, input);
  await pool.query(
    "UPDATE xrate_sources SET source_name = ?, source_url = ?, source_notes = ? WHERE owner_person_id = ? AND xrate_source_id = ?",
    [source.name, source.url || null, source.notes || null, personId, sourceId],
  );
  return getRateSource(pool, personId, sourceId);
}

function* csvRecords(csv) {
  // Sticky matching consumes one CSV field and its separator, including quoted newlines.
  const field = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|\r\n|\n|\r|$)/y;
  let values = [];
  let position = csv.startsWith("\uFEFF") ? 1 : 0;
  let record = 1;
  while (position < csv.length) {
    field.lastIndex = position;
    const match = field.exec(csv);
    if (!match || field.lastIndex === position) throw sourceError(`Invalid CSV quoting in record ${record}.`);
    values.push(match[1] == null ? match[2] : match[1].replaceAll('""', '"'));
    position = field.lastIndex;
    if (match[3] === "," && position === csv.length) values.push("");
    if (match[3] !== "," || position === csv.length) {
      if (!(values.length === 1 && values[0].trim() === "")) yield { values, record };
      record += 1;
      values = [];
    }
  }
}

function csvTimestamp(value, format, record) {
  let instant;
  if (format === "unix_seconds" || format === "unix_milliseconds") {
    if (/^-?\d{1,13}$/.test(value)) {
      instant = new Date(Number(value) * (format === "unix_seconds" ? 1000 : 1));
    }
  } else {
    const parts = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2})?)(Z|[+-]\d{2}:\d{2})?)?$/.exec(value);
    if (parts && (format === "utc" ? !parts[3] || parts[3] === "Z" : parts[3])) {
      const clock = (parts[2] ?? "00:00:00").padEnd(8, ":00");
      const local = `${parts[1]}T${clock}`;
      const calendar = new Date(`${local}Z`);
      if (Number.isFinite(calendar.getTime()) && calendar.toISOString().slice(0, 19) === local) {
        instant = new Date(`${local}${parts[3] ?? "Z"}`);
      }
    }
  }
  if (!instant || !Number.isFinite(instant.getTime()) || instant.getUTCFullYear() < 1000
    || instant.getUTCFullYear() > 9999 || instant.getUTCMilliseconds() !== 0) {
    throw sourceError(`Invalid timestamp in CSV record ${record}. Use the saved timestamp format and whole seconds.`);
  }
  return instant.toISOString();
}

export function parseRateSourceCsv(csv, source) {
  if (typeof csv !== "string") throw sourceError("Upload a UTF-8 CSV file.");
  const records = csvRecords(csv);
  const header = records.next().value?.values.map((value) => value.trim()) ?? [];
  const timestampIndex = header.indexOf(source.timestampColumn);
  const priceIndex = header.indexOf(source.priceColumn);
  if (timestampIndex < 0 || timestampIndex !== header.lastIndexOf(source.timestampColumn)
    || priceIndex < 0 || priceIndex !== header.lastIndexOf(source.priceColumn)) {
    throw sourceError("The saved timestamp and price headers must each occur once in the CSV.");
  }
  const rates = [];
  for (const { values, record } of records) {
    if (rates.length >= SAVED_RATE_SOURCE_MAX_ROWS) throw sourceError(`Use at most ${SAVED_RATE_SOURCE_MAX_ROWS.toLocaleString("en-US")} prices per file.`);
    if (values.length !== header.length) throw sourceError(`CSV record ${record} has a different number of fields than the header.`);
    rates.push({
      valid_at: csvTimestamp(values[timestampIndex].trim(), source.timestampFormat, record),
      from_currency_id: source.fromCurrencyId,
      to_currency_id: source.toCurrencyId,
      from_decimal: "1",
      to_decimal: values[priceIndex].trim(),
      source_record_number: record,
    });
  }
  if (!rates.length) throw sourceError("The CSV contains no prices.");
  return rates;
}

export async function importRateSourceCsv({ pool, personId, sourceId, csv, preview }) {
  const source = await getRateSource(pool, personId, sourceId);
  let text;
  if (!Buffer.isBuffer(csv)) throw sourceError("Upload a UTF-8 CSV file.");
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(csv); } catch {
    throw sourceError("The CSV is not valid UTF-8.");
  }
  const rates = parseRateSourceCsv(text, source);
  const { submittedCount, createdCount, reusedCount, roundedCount } =
    await createReferenceRates({ pool, personId, rates, sourceId, preview });
  let firstAt = rates[0].valid_at;
  let lastAt = firstAt;
  for (const { valid_at: at } of rates) {
    if (at < firstAt) firstAt = at;
    if (at > lastAt) lastAt = at;
  }
  let gapCount = 0;
  if (preview && source.intervalMinutes != null) {
    const times = rates.map((rate) => rate.valid_at).sort();
    for (let index = 1; index < times.length; index += 1) {
      if (Date.parse(times[index]) - Date.parse(times[index - 1]) > source.intervalMinutes * 60000) gapCount += 1;
    }
  }
  return { submittedCount, createdCount, reusedCount, roundedCount, firstAt, lastAt, gapCount,
    samples: rates.slice(0, 5).map((rate) => ({ at: rate.valid_at, price: rate.to_decimal })) };
}
