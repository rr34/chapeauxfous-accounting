import { type FormEvent, useState } from "react";
import { api, ApiError } from "./api";
import type { Currency } from "./types";

export type RateSource = {
  id: number;
  name: string;
  url: string | null;
  notes: string | null;
  fromCurrencyId: number;
  toCurrencyId: number;
  timestampColumn: string;
  priceColumn: string;
  timestampFormat: string;
  intervalMinutes: number | null;
  latestAt: string | null;
};

type ImportPreview = {
  submittedCount: number;
  createdCount: number;
  reusedCount: number;
  roundedCount: number;
  gapCount: number;
  firstAt: string;
  lastAt: string;
  samples: { at: string; price: string }[];
};

function displayTime(value: string) {
  return value.replace("T", " ").replace(/(?:\.0+)?Z$/, " UTC");
}

function importError(error: unknown) {
  if (!(error instanceof Error)) return "The request failed.";
  if (error instanceof ApiError && error.status === 413) return "Choose a CSV file no larger than 16 MiB.";
  const details = error instanceof ApiError
    ? error.details as { source_record_number?: number; index?: number; valid_at?: string } | undefined
    : undefined;
  const record = details?.source_record_number ?? (details?.index == null ? null : details.index + 2);
  return [error.message, record == null ? "" : `CSV record ${record}.`,
    details?.valid_at ? displayTime(details.valid_at) : ""].filter(Boolean).join(" ");
}

export default function ExchangeRateSources({
  token, currencies, sources, initialSourceId, onChanged, onImported,
}: {
  token: string;
  currencies: Currency[];
  sources: RateSource[];
  initialSourceId: string;
  onChanged: (source: RateSource) => void;
  onImported: (sourceId: number) => void;
}) {
  const [sourceId, setSourceId] = useState(initialSourceId || String(sources[0]?.id ?? ""));
  const [editing, setEditing] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState("");
  const source = sources.find((item) => String(item.id) === sourceId);
  const currencyCode = (id: number) => currencies.find((currency) => currency.id === id)?.code ?? String(id);

  function selectSource(id: string) {
    setSourceId(id);
    setEditing(false);
    setFile(null);
    setPreview(null);
    setError("");
    setReceipt("");
  }

  async function saveSource(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const data = Object.fromEntries(form);
    const body = source ? data : {
      ...data, fromCurrencyId: Number(data.fromCurrencyId), toCurrencyId: Number(data.toCurrencyId),
      intervalMinutes: data.intervalMinutes ? Number(data.intervalMinutes) : null,
    };
    setBusy("Saving…");
    setError("");
    try {
      const path = source ? `/exchange-rate-sources/${source.id}` : "/exchange-rate-sources";
      const result = await api<{ source: RateSource }>(path, {
        method: source ? "PATCH" : "POST", body: JSON.stringify(body),
      }, token);
      onChanged(result.source);
      selectSource(String(result.source.id));
    } catch (failure) {
      setError(importError(failure));
    } finally {
      setBusy("");
    }
  }

  async function submitFile(action: "preview" | "import") {
    if (!source || !file) return;
    setBusy(action === "preview" ? "Checking file…" : "Importing…");
    setError("");
    setReceipt("");
    try {
      const result = await api<ImportPreview>(`/exchange-rate-sources/${source.id}/${action}`, {
        method: "POST", headers: { "Content-Type": "text/csv; charset=utf-8" }, body: file,
      }, token);
      if (action === "preview") {
        setPreview(result);
      } else {
        setReceipt(`Imported ${result.createdCount.toLocaleString()} prices and skipped ${result.reusedCount.toLocaleString()} existing matches.`);
        setPreview(null);
        onImported(source.id);
      }
    } catch (failure) {
      setError(importError(failure));
    } finally {
      setBusy("");
    }
  }

  return <section className="card rate-source-panel" aria-labelledby="rate-sources-title">
    <div className="section-heading">
      <h2 id="rate-sources-title">Rate sources</h2>
      <label>Saved source
        <select value={sourceId} disabled={Boolean(busy)} onChange={(event) => selectSource(event.target.value)}>
          <option value="">Add a source</option>
          {sources.map((item) => <option value={item.id} key={item.id}>{item.name}</option>)}
        </select>
      </label>
    </div>
    {!source || editing ? <form className="rate-source-form" key={sourceId} onSubmit={(event) => void saveSource(event)}>
      <fieldset disabled={Boolean(busy)}>
        <label>Source name<input name="name" required maxLength={120} defaultValue={source?.name} /></label>
        <label>Provider or download URL<input name="url" type="url" maxLength={2048} defaultValue={source?.url ?? ""} /></label>
        <label>Source notes<textarea name="notes" maxLength={2000} defaultValue={source?.notes ?? ""}
          placeholder="Provider, original filename, download instructions, or price and timestamp conventions" /></label>
        {!source && <>
          <div className="form-row">
            {([["fromCurrencyId", "Priced unit"], ["toCurrencyId", "Quote currency"]] as const).map(([key, label]) =>
              <label key={key}>{label}
                <select name={key} required defaultValue="">
                  <option value="" disabled>Choose a currency</option>
                  {currencies.map((currency) => <option key={currency.id} value={currency.id}>
                    {currency.code} · {currency.displayName}
                  </option>)}
                </select>
              </label>)}
          </div>
          <div className="form-row">
            <label>Timestamp header<input name="timestampColumn" required maxLength={120} /></label>
            <label>Price header<input name="priceColumn" required maxLength={120} /></label>
          </div>
          <label>Timestamp format
            <select name="timestampFormat" defaultValue="iso">
              <option value="iso">ISO timestamp with Z or UTC offset</option>
              <option value="utc">Date or timestamp in UTC</option>
              <option value="unix_seconds">Unix seconds</option>
              <option value="unix_milliseconds">Unix milliseconds</option>
            </select>
          </label>
          <label>Expected interval in minutes (optional)
            <input name="intervalMinutes" type="number" min={1} max={525600} placeholder="60 for hourly prices" />
          </label>
          <p className="muted">Use a comma-separated CSV with a header row and a price for one unit in the quote currency.</p>
        </>}
        <div className="rate-source-actions">
          <button type="submit" className="secondary">{busy || "Save source"}</button>
          {source && <button type="button" className="secondary" onClick={() => { setEditing(false); setError(""); }}>Cancel</button>}
        </div>
      </fieldset>
    </form> : <>
      <div className="rate-source-details">
        <strong>{currencyCode(source.fromCurrencyId)} → {currencyCode(source.toCurrencyId)}</strong>
        <span>CSV headers {source.timestampColumn}, {source.priceColumn}</span>
        {source.intervalMinutes != null && <span>Expected interval {source.intervalMinutes} minutes</span>}
        {source.latestAt && <span>Latest saved price {displayTime(source.latestAt)}</span>}
        {source.url && <a href={source.url} target="_blank" rel="noreferrer">Open provider or download page</a>}
        {source.notes && <span className="rate-source-notes">{source.notes}</span>}
        <button type="button" className="link-button" disabled={Boolean(busy)}
          onClick={() => { setEditing(true); setFile(null); setPreview(null); setError(""); setReceipt(""); }}>Edit source details</button>
      </div>
      <form className="rate-source-form" onSubmit={(event) => { event.preventDefault(); void submitFile("preview"); }}>
        <label>Price CSV
          <input type="file" accept=".csv,text/csv" required disabled={Boolean(busy)} onChange={(event) => {
            setFile(event.target.files?.[0] ?? null); setPreview(null); setError(""); setReceipt("");
          }} />
        </label>
        <button type="submit" className="secondary" disabled={!file || Boolean(busy)}>Preview import</button>
      </form>
      {preview && <div className="rate-source-preview">
        <strong>{preview.submittedCount.toLocaleString()} prices from {displayTime(preview.firstAt)} to {displayTime(preview.lastAt)}</strong>
        <span>{preview.createdCount.toLocaleString()} new · {preview.reusedCount.toLocaleString()} already stored</span>
        {preview.roundedCount > 0 && <span>{preview.roundedCount.toLocaleString()} prices rounded to the quote currency’s precision.</span>}
        {preview.gapCount > 0 && <span>Intervals longer than {source.intervalMinutes} minutes · {preview.gapCount.toLocaleString()}</span>}
        <ul>{preview.samples.map(({ at, price }) => <li key={at}>{displayTime(at)} · {price} {currencyCode(source.toCurrencyId)}</li>)}</ul>
        <button type="button" className="secondary" disabled={!preview.createdCount || Boolean(busy)}
          onClick={() => void submitFile("import")}>Import prices</button>
      </div>}
      {busy && <p role="status">{busy}</p>}
      {receipt && <p role="status">{receipt}</p>}
    </>}
    {error && <p className="error" role="alert">{error}</p>}
  </section>;
}
