import { useState } from "react";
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

export default function InvoiceAdvanceForm({ options, total, currency, scale, postingDate, busy,
  accountNames, onSearch, onPost, onCancel }: {
  options: InvoiceAdvanceOption[]; total: number; currency: string; scale: number; postingDate: string; busy: boolean;
  accountNames: Map<number, string>; onSearch: (number?: number) => void;
  onPost: (date: string, input: InvoiceAdvanceInput) => void; onCancel: () => void;
}) {
  const [search, setSearch] = useState("");
  const [choice, setChoice] = useState("");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(postingDate);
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
      <label>Original invoice number<input inputMode="numeric" value={search} disabled={busy}
        onChange={(event) => setSearch(event.target.value)} /></label>
      <button type="button" className="secondary" disabled={busy || !/^[1-9]\d*$/.test(search.trim())
        || !Number.isSafeInteger(Number(search))} onClick={() => onSearch(Number(search))}>Find invoice</button>
      <button type="button" className="secondary" disabled={busy}
        onClick={() => { setSearch(""); onSearch(); }}>Recent advances</button>
    </div>
    {options.length === 0 ? <p>No available advances found for this customer and currency.</p> :
      <label>Advance<select value={selected ? choice : ""} disabled={busy} onChange={(event) => {
        const key = event.target.value;
        const option = options.find((item) => optionKey(item) === key);
        setChoice(key);
        setAmount(option ? unitsToDecimal(String(Math.min(total, option.availableMinor)), scale) : "");
        if (option) setDate((current) => current >= option.date ? current : option.date);
      }}>
        <option value="">Choose an advance</option>
        {options.map((option) => <option key={optionKey(option)} value={optionKey(option)}>
          #{option.sourceInvoiceNumber} · {option.description || "Customer advance"}
          {accountNames.get(option.accountId) ? ` · ${accountNames.get(option.accountId)}` : ""}
          {" · "}{money(option.availableMinor)} available
        </option>)}
      </select></label>}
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
