import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { formatRegisterDate } from "./LedgerTransactionRows";
import { formatExchangeRate, unitsToGroupedDecimal } from "./money";
import ExchangeRateSources, { type RateSource } from "./ExchangeRateSources";
import type { Currency } from "./types";

type RateType = "reference" | "transaction";
type ExchangeRate = {
  id: number;
  type: RateType;
  validAt: string | null;
  fromUnits: string;
  fromCurrencyCode: string;
  fromScale: number;
  toUnits: string;
  toCurrencyCode: string;
  toScale: number;
  transactionId: string | null;
  transactionDate: string | null;
  sourceName: string | null;
};
type ExchangeRatesPage = { rates: ExchangeRate[]; nextCursor: string | null };
const rateColumns = [
  ["date", "Date"], ["type", "Type"], ["from", "From"], ["to", "To"],
  ["forward", "Forward rate"], ["inverse", "Inverse rate"], ["source", "Source"], ["transaction", "Transaction"],
] as const;
type RateSort = typeof rateColumns[number][0];
type SortDirection = "asc" | "desc";

function rateDate(rate: Pick<ExchangeRate, "transactionDate" | "validAt">) {
  if (rate.transactionDate) return formatRegisterDate(rate.transactionDate);
  if (!rate.validAt) return "—";
  const [date, time] = rate.validAt.split("T");
  return `${formatRegisterDate(date)} ${time.replace(/(?:\.0+)?Z$/, "")} UTC`;
}

function ratePair(rate: ExchangeRate, inverse = false) {
  const from = { units: rate.fromUnits, scale: rate.fromScale, code: rate.fromCurrencyCode };
  const to = { units: rate.toUnits, scale: rate.toScale, code: rate.toCurrencyCode };
  const [base, quote] = inverse ? [to, from] : [from, to];
  const value = formatExchangeRate(base.units, base.scale, quote.units, quote.scale);
  return value == null ? "—" : `1 ${base.code} ${value.relation} ${value.amount} ${quote.code}`;
}

export default function ExchangeRatesWorkspace({ token, currencies, onOpenTransaction }: {
  token: string;
  currencies: Currency[];
  onOpenTransaction: (id: string, signal: AbortSignal) => Promise<void>;
}) {
  const [type, setType] = useState<RateType | "">("");
  const [sourceId, setSourceId] = useState("");
  const [sources, setSources] = useState<RateSource[] | null>(null);
  const [sourcePanel, setSourcePanel] = useState(false);
  const [sourceLoadError, setSourceLoadError] = useState("");
  const [sourceRevision, setSourceRevision] = useState(0);
  const [sort, setSort] = useState<{ column: RateSort; direction: SortDirection }>({ column: "date", direction: "desc" });
  const [cursors, setCursors] = useState<string[]>([]);
  const [page, setPage] = useState<ExchangeRatesPage | null>(null);
  const [loadError, setLoadError] = useState("");
  const [retry, setRetry] = useState(0);
  const [openingId, setOpeningId] = useState<string | null>(null);
  const [transactionError, setTransactionError] = useState("");
  const openRequest = useRef<AbortController | null>(null);
  const tableScroll = useRef<HTMLDivElement>(null);
  const cursor = cursors.at(-1);

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams();
    if (type) query.set("type", type);
    if (cursor) query.set("cursor", cursor);
    if (sourceId) query.set("sourceId", sourceId);
    query.set("sort", sort.column);
    query.set("direction", sort.direction);
    api<ExchangeRatesPage>(`/exchange-rates?${query}`, { signal: controller.signal }, token).then((result) => {
      if (!controller.signal.aborted) setPage(result);
    }).catch((error) => {
      if (!controller.signal.aborted) setLoadError(error instanceof Error ? error.message : "Unable to load exchange rates.");
    });
    return () => controller.abort();
  }, [token, type, cursor, sourceId, retry, sort]);

  useEffect(() => {
    const controller = new AbortController();
    api<{ sources: RateSource[] }>("/exchange-rate-sources", { signal: controller.signal }, token).then((result) => {
      if (!controller.signal.aborted) {
        setSources(result.sources);
        setSourceLoadError("");
      }
    }).catch((error) => {
      if (!controller.signal.aborted) setSourceLoadError(error instanceof Error ? error.message : "Unable to load rate sources.");
    });
    return () => controller.abort();
  }, [token, sourceRevision]);

  useEffect(() => () => openRequest.current?.abort(), []);

  function changePage(nextCursors: string[]) {
    setCursors(nextCursors);
    setPage(null);
    setLoadError("");
    setTransactionError("");
    if (tableScroll.current) tableScroll.current.scrollTop = 0;
  }

  function changeSort(column: RateSort) {
    const direction = sort.column === column ? (sort.direction === "asc" ? "desc" : "asc")
      : column === "date" ? "desc" : "asc";
    setSort({ column, direction });
    changePage([]);
  }

  async function openTransaction(id: string) {
    const controller = new AbortController();
    openRequest.current = controller;
    setOpeningId(id);
    setTransactionError("");
    try {
      await onOpenTransaction(id, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) setTransactionError(error instanceof Error ? error.message : "Unable to open transaction.");
    } finally {
      if (!controller.signal.aborted) setOpeningId(null);
    }
  }

  return <section className="exchange-rates-workspace" aria-labelledby="exchange-rates-title">
    <div className="section-heading">
      <h2 id="exchange-rates-title">Exchange Rates</h2>
      <button type="button" className="secondary" aria-expanded={sourcePanel}
        onClick={() => setSourcePanel(!sourcePanel)}>Manage sources and import</button>
    </div>
    {sourcePanel && (sourceLoadError ? <div>
      <p className="error" role="alert">{sourceLoadError}</p>
      <button type="button" className="secondary" onClick={() => setSourceRevision((value) => value + 1)}>Retry loading sources</button>
    </div> : sources == null ? <p role="status">Loading rate sources…</p>
      : <ExchangeRateSources token={token} currencies={currencies} sources={sources} initialSourceId={sourceId}
      onChanged={(updated) => {
        setSources((current) => [...(current ?? []).filter((source) => source.id !== updated.id), updated]
          .sort((a, b) => a.name.localeCompare(b.name)));
        if (cursor) changePage([]);
        setRetry((value) => value + 1);
      }}
      onImported={(id) => {
        setType("reference");
        setSourceId(String(id));
        changePage([]);
        setRetry((value) => value + 1);
        setSourceRevision((value) => value + 1);
      }} />)}
    <div className="exchange-rates-filters">
      <label>Rate type
        <select value={type} disabled={openingId != null} onChange={(event) => {
          setType(event.target.value as RateType | "");
          if (event.target.value === "transaction") setSourceId("");
          changePage([]);
        }}>
          <option value="">All rates</option>
          <option value="reference">Reference</option>
          <option value="transaction">Transaction</option>
        </select>
      </label>
      {sources && sources.length > 0 && <label>Source
        <select value={sourceId} disabled={openingId != null} onChange={(event) => {
          setSourceId(event.target.value);
          if (event.target.value) setType("reference");
          changePage([]);
          setRetry((value) => value + 1);
        }}>
          <option value="">All sources</option>
          {sources.map((source) => <option key={source.id} value={source.id}>{source.name}</option>)}
        </select>
      </label>}
    </div>
    <div className="exchange-rates-table-wrap" ref={tableScroll}>
        <table className="exchange-rates-table" aria-labelledby="exchange-rates-title">
          <thead><tr>
            {rateColumns.map(([column, label]) => <th key={column} scope="col"
              className={column === "from" || column === "to" ? "amount" : undefined}
              aria-sort={sort.column === column ? (sort.direction === "asc" ? "ascending" : "descending") : undefined}>
              <button type="button" disabled={openingId != null} onClick={() => changeSort(column)}>
                {label}{sort.column === column && <span aria-hidden="true"> {sort.direction === "asc" ? "▲" : "▼"}</span>}
              </button>
            </th>)}
          </tr></thead>
          <tbody>{page?.rates.map((rate) => <tr key={rate.id}>
            <td>{rateDate(rate)}</td>
            <td>{rate.type === "reference" ? "Reference" : "Transaction"}</td>
            <td className="amount">{unitsToGroupedDecimal(rate.fromUnits, rate.fromScale)} {rate.fromCurrencyCode}</td>
            <td className="amount">{unitsToGroupedDecimal(rate.toUnits, rate.toScale)} {rate.toCurrencyCode}</td>
            <td>{ratePair(rate)}</td>
            <td>{ratePair(rate, true)}</td>
            <td>{rate.sourceName ?? "—"}</td>
            <td>{rate.transactionId && <button type="button" className="link-button" disabled={openingId != null}
              onClick={() => { if (rate.transactionId) void openTransaction(rate.transactionId); }}>
              {openingId === rate.transactionId ? "Opening…" : `Open #${rate.transactionId}`}
            </button>}</td>
          </tr>)}</tbody>
        </table>
    </div>
    {loadError ? <div>
      <p role="alert">{loadError}</p>
      <button type="button" className="secondary" onClick={() => { setLoadError(""); setRetry(retry + 1); }}>Retry</button>
    </div> : !page ? <p className="register-message" role="status">Loading exchange rates…</p>
      : !page.rates.length && <p className="register-message">No exchange rates found.</p>}
    {transactionError && <p role="alert">{transactionError}</p>}
    {(cursors.length > 0 || page?.nextCursor) && <div className="exchange-rates-pagination">
      <button type="button" className="secondary" disabled={!cursors.length || openingId != null}
        onClick={() => changePage(cursors.slice(0, -1))}>Previous page</button>
      <span>Page {cursors.length + 1}</span>
      <button type="button" className="secondary" disabled={!page?.nextCursor || openingId != null}
        onClick={() => { if (page?.nextCursor) changePage([...cursors, page.nextCursor]); }}>Next page</button>
    </div>}
  </section>;
}
