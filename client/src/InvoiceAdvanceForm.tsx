import { useEffect, useId, useRef, useState } from "react";
import { api } from "./api";
import { decimalToUnits, unitsToDecimal } from "./money";

export type InvoiceAdvanceOption = {
  sourceInvoiceId: string;
  sourceInvoiceNumber: number;
  sourceInvoiceLineId: string;
  description: string;
  date: string;
  accountId: number;
  availableMinor: number;
};

export type AppliedInvoiceAdvance = Pick<InvoiceAdvanceOption,
  "sourceInvoiceId" | "sourceInvoiceNumber" | "sourceInvoiceLineId" | "availableMinor"> & { amountMinor: number };

export type InvoiceAdvanceInput = {
  source_invoice_id: string;
  source_invoice_line_id: string;
  amount_minor: number;
};

type AdvanceLookup =
  | { status: "loading" }
  | { status: "ready"; options: InvoiceAdvanceOption[] }
  | { status: "error"; message: string };

export default function InvoiceAdvanceForm({ invoiceId, token, total, currency, scale, postingDate, busy,
  accountNames, onPost, onCancel }: {
  invoiceId: string; token: string; total: number; currency: string; scale: number; postingDate: string; busy: boolean;
  accountNames: Map<number, string>;
  onPost: (date: string, input: InvoiceAdvanceInput) => void; onCancel: () => void;
}) {
  const searchInput = useRef<HTMLInputElement>(null);
  const choiceName = useId();
  const [search, setSearch] = useState("");
  const [request, setRequest] = useState<{ invoiceNumber?: number }>({});
  const [lookup, setLookup] = useState<AdvanceLookup>({ status: "loading" });
  const [choice, setChoice] = useState("");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(postingDate);

  useEffect(() => { searchInput.current?.focus(); }, []);
  useEffect(() => {
    const controller = new AbortController();
    const query = request.invoiceNumber == null ? "" : `?invoiceNumber=${request.invoiceNumber}`;
    void api<{ options: InvoiceAdvanceOption[] }>(`/invoices/${invoiceId}/advance-options${query}`,
      { signal: controller.signal }, token).then(({ options }) => {
      if (!controller.signal.aborted) setLookup({ status: "ready", options });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        setLookup({ status: "error", message: error instanceof Error ? error.message : "Could not load advances." });
      }
    });
    return () => controller.abort();
  }, [invoiceId, request, token]);

  function findAdvances(invoiceNumber?: number) {
    setChoice("");
    setAmount("");
    setLookup({ status: "loading" });
    setRequest({ invoiceNumber });
  }

  const options = lookup.status === "ready" ? lookup.options : [];
  const searchNumber = Number(search);
  const validSearch = /^[1-9]\d*$/.test(search.trim()) && Number.isSafeInteger(searchNumber);
  const searchLabel = request.invoiceNumber == null ? "recent advances" : `invoice #${request.invoiceNumber}`;
  const optionKey = (option: InvoiceAdvanceOption) => `${option.sourceInvoiceId}/${option.sourceInvoiceLineId}`;
  const selected = options.find((option) => optionKey(option) === choice);
  const money = (minor: number) => new Intl.NumberFormat(undefined, { style: "currency", currency }).format(minor / 10 ** scale);
  let amountMinor = 0;
  try { amountMinor = Number(decimalToUnits(amount.trim(), scale)); } catch { /* Incomplete amount input. */ }
  const validAmount = selected && Number.isSafeInteger(amountMinor) && amountMinor > 0
    && amountMinor <= Math.min(total, selected.availableMinor);
  const canPost = validAmount && date >= selected.date;

  return <section className="invoice-confirmation" aria-label="Apply advance">
    <h3>Apply advance</h3>
    <div className="invoice-actions">
      <label>Original invoice number<input ref={searchInput} inputMode="numeric" value={search} disabled={busy}
        onChange={(event) => setSearch(event.target.value)} onKeyDown={(event) => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          if (validSearch) findAdvances(searchNumber);
        }} /></label>
      <button type="button" className="secondary" disabled={busy || !validSearch}
        onClick={() => findAdvances(searchNumber)}>Find invoice</button>
      <button type="button" className="secondary" disabled={busy}
        onClick={() => { setSearch(""); findAdvances(); }}>Recent advances</button>
    </div>
    <p role="status" className="invoice-advance-status">
      {busy ? "Posting invoice…" : lookup.status === "loading" ? `Looking up ${searchLabel}…` :
        lookup.status === "ready" ? (options.length > 0
          ? `${options.length} available advance ${options.length === 1 ? "line" : "lines"} found.`
          : request.invoiceNumber == null ? "No recent advances available for this customer and currency."
            : `No advance available on invoice #${request.invoiceNumber} for this customer and currency.`) : ""}
    </p>
    {lookup.status === "error" && <p className="error" role="alert">Could not find {searchLabel}. {lookup.message}</p>}
    {options.length > 0 && <fieldset disabled={busy} className="invoice-advance-results">
      <legend>{request.invoiceNumber == null ? "Recent available advances" : `Available on invoice #${request.invoiceNumber}`}</legend>
      <div className="invoice-advance-options">
        {options.map((option) => {
          const key = optionKey(option);
          const account = accountNames.get(option.accountId);
          return <label className="invoice-advance-option" key={key}>
            <input type="radio" name={choiceName} checked={choice === key} onChange={() => {
              setChoice(key);
              setAmount(unitsToDecimal(String(Math.min(total, option.availableMinor)), scale));
              setDate((current) => current >= option.date ? current : option.date);
            }} />
            <span><strong>#{option.sourceInvoiceNumber} · {option.description || "Customer advance"}</strong>
              {account && <small>{account}</small>}
            </span>
            <span>{money(option.availableMinor)} available</span>
          </label>;
        })}
      </div>
    </fieldset>}
    {selected && <>
      <label>Amount to apply ({currency})<input inputMode="decimal" value={amount} disabled={busy}
        onChange={(event) => setAmount(event.target.value)} /></label>
      <label>Posting date<input type="date" value={date} min={selected.date} disabled={busy}
        onChange={(event) => setDate(event.target.value)} /></label>
      {validAmount ? <p>Balance due <strong>{money(total - amountMinor)}</strong>
        {" · "}Advance remaining <strong>{money(selected.availableMinor - amountMinor)}</strong></p> :
        <p>Enter an amount up to {money(Math.min(total, selected.availableMinor))}.</p>}
    </>}
    <div className="invoice-actions">
      <button type="button" className="primary" disabled={busy || !canPost} onClick={() => {
        if (canPost) onPost(date, { source_invoice_id: selected.sourceInvoiceId,
          source_invoice_line_id: selected.sourceInvoiceLineId, amount_minor: amountMinor });
      }}>Apply advance and post</button>
      <button type="button" className="secondary" disabled={busy} onClick={onCancel}>Cancel</button>
    </div>
  </section>;
}
