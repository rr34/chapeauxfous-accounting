import { Fragment, useEffect, useMemo, useState, type FormEvent } from "react";
import AccountCombobox from "./AccountCombobox";
import { accountFullNames } from "./account-names";
import { api, downloadWorkListEstimate } from "./api";
import { InvoiceDialog, invoiceCurrencyScale, invoiceLinePricing, invoiceLineUnits } from "./InvoiceEditor";
import { decimalToUnits, unitsToDecimal } from "./money";
import type { Account } from "./types";

export type WorkListSummary = {
  id: string; revision: string; name: string; payerName: string | null; currency: string; receivableAccountId: number;
};
type WorkState = "planned" | "checklist" | "complete";
type WorkLine = {
  id: string; description: string; accountId: number; amountMinor: number; state: WorkState;
  quantityMillionths: number | null; unitPriceMinor: number | null; billingInvoiceId: string | null;
};
type Bill = {
  id: string; number: number; kind: "bill" | "advance"; status: string; online: boolean;
  postingDate: string | null; amountMinor: number; paidMinor: number; outstandingMinor: number;
};
type Payment = {
  id: string; invoiceId: string; date: string; amountMinor: number; description: string | null;
  receivingAccounts: { accountId: number; accountName: string }[];
};
type WorkList = WorkListSummary & { work: WorkLine[]; bills: Bill[]; payments: Payment[]; externalCreditsMinor: number };
type EditLine = { id?: string; state: WorkState; description: string; accountId: string; amount: string; quantity: string; unitPrice: string };
const sections = [["planned", "Planned"], ["checklist", "Checklist"], ["complete", "Completed work and payments"]] as const;
const json = (body: unknown, method = "POST") => ({ method, body: JSON.stringify(body) });
const message = (error: unknown) => error instanceof Error ? error.message : "The request failed.";
function today() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

export default function InvoiceWorkList({ id, token, accounts, onOpenInvoice, onLedgerChanged, onClose }: {
  id: string; token: string; accounts: Account[];
  onOpenInvoice: (invoiceId: string, payment?: boolean) => Promise<void>;
  onLedgerChanged: () => Promise<void>; onClose: () => void;
}) {
  const path = `/invoice-work-lists/${id}`;
  const [data, setData] = useState<WorkList | null>(null);
  const [edit, setEdit] = useState<EditLine | null>(null);
  const [showPricing, setShowPricing] = useState(false);
  const [order, setOrder] = useState<"manual" | "account" | "group">("manual");
  const [selection, setSelection] = useState<string[]>([]);
  const [billDate, setBillDate] = useState(today);
  const [due, setDue] = useState("");
  const [advance, setAdvance] = useState(false);
  const [advanceDate, setAdvanceDate] = useState(today);
  const [advanceAmount, setAdvanceAmount] = useState("");
  const [liability, setLiability] = useState("");
  const [receiving, setReceiving] = useState("");
  const [advanceMemo, setAdvanceMemo] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const names = useMemo(() => accountFullNames(accounts), [accounts]);

  useEffect(() => {
    let current = true;
    void api<WorkList>(path, {}, token).then((result) => { if (current) setData(result); })
      .catch((failure) => { if (current) setError(message(failure)); })
      .finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [path, token]);

  async function run(operation: () => Promise<void>) {
    setBusy(true); setError("");
    try { await operation(); } catch (failure) { setError(message(failure)); }
    finally { setBusy(false); }
  }
  async function reload() { setData(await api<WorkList>(path, {}, token)); }
  async function write<T = unknown>(suffix: string, body: object = {}, method = "POST") {
    return api<T>(path + suffix, json({ ...body, revision: data?.revision }, method), token);
  }

  if (!data) return <InvoiceDialog title="Running invoice" busy={busy} onClose={onClose}>
    {busy ? <p role="status">Loading…</p> : <p className="error" role="alert">{error}</p>}
    {!busy && <button type="button" className="secondary" onClick={() => void run(reload)}>Retry</button>}
  </InvoiceDialog>;

  const currency = data.currency;
  const scale = invoiceCurrencyScale(currency);
  const money = (amount: number) => new Intl.NumberFormat(undefined, { style: "currency", currency }).format(amount / 10 ** scale);
  const choice = (account: Account) => ({ value: String(account.id), label: names.get(account.id) ?? account.name, currencyCode: currency });
  const eligible = accounts.filter((account) => account.currencyCode === currency && !account.archivedAt && !account.placeholder
    && account.id !== data.receivableAccountId);
  const accountChoices = eligible.map(choice);
  const completed = data.work.filter((line) => line.state === "complete");
  const unbilled = data.work.filter((line) => !line.billingInvoiceId);
  const ready = completed.filter((line) => !line.billingInvoiceId);
  const selectedIds = ready.filter((line) => selection.includes(line.id)).map((line) => line.id);
  const paid = data.bills.reduce((sum, bill) => sum + bill.paidMinor, 0) + data.externalCreditsMinor;
  const outstanding = data.bills.reduce((sum, bill) => sum + bill.outstandingMinor, 0);
  const total = completed.reduce((sum, line) => sum + line.amountMinor, 0);
  const balance = total - paid;
  const accountName = (line: WorkLine) => names.get(line.accountId) ?? "Split account unavailable";
  const decimals = (amount: number | null, places: number) => amount == null ? "" : unitsToDecimal(String(amount), places);
  function startEdit(stage: WorkState, line?: WorkLine) {
    setEdit({ id: line?.id, state: stage, description: line?.description ?? "", accountId: String(line?.accountId ?? ""),
      amount: decimals(line?.amountMinor ?? null, scale), quantity: decimals(line?.quantityMillionths ?? null, 6),
      unitPrice: decimals(line?.unitPriceMinor ?? null, scale) });
    setShowPricing(line?.quantityMillionths != null);
  }
  function saveWork(event: FormEvent) {
    event.preventDefault();
    if (!edit) return;
    void run(async () => {
      const pricing = invoiceLinePricing(edit, scale);
      await write("/work", { line_id: edit.id, state: edit.state, description: edit.description,
        amount_minor: Number(invoiceLineUnits(edit, scale)), account_id: Number(edit.accountId) || null, pricing });
      setEdit(null); await reload();
    });
  }
  function moveLine(line: WorkLine, direction: number, visible: WorkLine[]) {
    const neighbors = visible.filter((item) => !item.billingInvoiceId);
    const neighbor = neighbors[neighbors.indexOf(line) + direction];
    if (!neighbor) return;
    const ids = unbilled.map((item) => item.id === line.id ? neighbor.id : item.id === neighbor.id ? line.id : item.id);
    void run(async () => { await write("/order", { line_ids: ids }); await reload(); });
  }
  function setState(line: WorkLine, state: WorkState) {
    void run(async () => {
      await write(`/work/${line.id}/state`, { state }, "PATCH");
      setSelection((current) => current.filter((lineId) => lineId !== line.id));
      await reload();
    });
  }
  let editAmount = edit?.amount ?? "";
  const priced = Boolean(edit?.quantity.trim() || edit?.unitPrice.trim());
  if (edit && priced) {
    try { editAmount = unitsToDecimal(String(invoiceLineUnits(edit, scale)), scale); }
    catch { editAmount = ""; }
  }

  return <InvoiceDialog title={data.name} eyebrow="Running invoice" busy={busy} onClose={onClose}>
    {busy && <p role="status">Working…</p>}
    {error && <p role="alert" className="error">{error}</p>}
    <div className="invoice-work-list">
      <div className="invoice-actions">
        {data.payerName && <span>{data.payerName}</span>}
        <button type="button" className="secondary" disabled={busy} onClick={() => void run(() => onOpenInvoice(id))}>Open original invoice</button>
        <button type="button" className="secondary" disabled={busy} onClick={() => setAdvance(!advance)}>Record advance</button>
        <label>Line order<select value={order} onChange={(event) => setOrder(event.target.value as typeof order)}>
          <option value="manual">Manual order</option><option value="account">Sort by split account</option>
          <option value="group">Group by split account</option>
        </select></label>
      </div>
      <dl className="invoice-account-amounts invoice-work-balances">
        <div><dt>Completed work</dt><dd>{money(total)}</dd></div>
        <div><dt>Payments and credits received</dt><dd>{money(paid)}</dd></div>
        <div><dt><strong>Running balance</strong></dt><dd><strong>{money(balance)}</strong></dd></div>
        {outstanding !== balance && <div><dt>Outstanding on issued bills</dt><dd>{money(outstanding)}</dd></div>}
      </dl>
      {advance && <form className="invoice-editor-form" onSubmit={(event) => {
        event.preventDefault();
        void run(async () => {
          await write("/advance", { payment_date: advanceDate, amount_minor: Number(decimalToUnits(advanceAmount, scale)),
            account_id: Number(liability), receiving_account_id: Number(receiving), memo: advanceMemo });
          setAdvance(false); setAdvanceAmount(""); setAdvanceMemo("");
          await Promise.all([reload(), onLedgerChanged()]);
        });
      }}>
        <fieldset disabled={busy}>
          <div className="invoice-create-grid">
            <label>Advance amount ({currency})<input inputMode="decimal" required value={advanceAmount}
              onChange={(event) => setAdvanceAmount(event.target.value)} /></label>
            <label>Payment date<input type="date" required value={advanceDate} onChange={(event) => setAdvanceDate(event.target.value)} /></label>
            <AccountCombobox label="Deferred revenue account" value={liability} onChange={setLiability} clearOnType={false}
              choices={eligible.filter((account) => account.type === "liability" && !account.suspense).map(choice)} />
            <AccountCombobox label="Receiving account" value={receiving} onChange={setReceiving} clearOnType={false}
              choices={eligible.filter((account) => account.type === "asset" && !account.suspense).map(choice)} />
          </div>
          <label>Memo<input value={advanceMemo} maxLength={500} onChange={(event) => setAdvanceMemo(event.target.value)} /></label>
          <div className="invoice-actions">
            <button className="primary" disabled={!liability || !receiving}>Record payment received</button>
            <button type="button" className="secondary" onClick={() => setAdvance(false)}>Cancel</button>
          </div>
        </fieldset>
      </form>}
      {sections.map(([stage, title]) => {
        const lines = data.work.filter((line) => line.state === stage);
        if (order !== "manual") lines.sort((left, right) => accountName(left).localeCompare(accountName(right)) || left.accountId - right.accountId);
        const editableLines = lines.filter((line) => !line.billingInvoiceId);
        return <section key={stage} className="invoice-work-section" aria-label={title}>
          <div className="invoice-line-heading">
            <h3>{title}</h3>
            <div className="invoice-actions">
              <button className="secondary" type="button" disabled={busy} onClick={() => startEdit(stage)}>Add line</button>
              {stage === "planned" && lines.length > 0 && <button type="button" className="secondary" disabled={busy}
                onClick={() => void run(() => downloadWorkListEstimate(id, token))}>Download fillable estimate</button>}
            </div>
          </div>
          {edit?.state === stage && <form className="invoice-editor-form" onSubmit={saveWork}>
            <fieldset disabled={busy}>
              <label>Description<textarea required maxLength={1000} value={edit.description}
                onChange={(event) => setEdit({ ...edit, description: event.target.value })} /></label>
              <div className="invoice-create-grid">
                <AccountCombobox label="Split account" value={edit.accountId} onChange={(value) => setEdit({ ...edit, accountId: value })}
                  choices={[{ value: "", label: "Default suspense account", currencyCode: currency }, ...accountChoices]} clearOnType={false} />
                <label>Amount ({currency})<input inputMode="decimal" value={editAmount} readOnly={priced}
                  onChange={(event) => setEdit({ ...edit, amount: event.target.value })} /></label>
              </div>
              <div className="invoice-actions">
                <label><input type="checkbox" checked={showPricing} onChange={(event) => {
                  setShowPricing(event.target.checked);
                  if (!event.target.checked) setEdit({ ...edit, amount: editAmount || edit.amount, quantity: "", unitPrice: "" });
                }} /> Quantity and unit price</label>
                {showPricing && <>
                  <label>Quantity<input inputMode="decimal" placeholder="1" value={edit.quantity}
                    onChange={(event) => setEdit({ ...edit, quantity: event.target.value })} /></label>
                  <label>Unit price<input inputMode="decimal" value={edit.unitPrice}
                    onChange={(event) => setEdit({ ...edit, unitPrice: event.target.value })} /></label>
                </>}
              </div>
              <div className="invoice-actions"><button className="primary">Save line</button>
                <button type="button" className="secondary" onClick={() => setEdit(null)}>Cancel</button></div>
            </fieldset>
          </form>}
          {lines.length > 0 && <ul className="invoice-list invoice-work-items">{lines.map((line, index) => {
            const bill = data.bills.find((item) => item.id === line.billingInvoiceId);
            const editableIndex = editableLines.indexOf(line);
            return <li key={line.id}>
              {order === "group" && (index === 0 || lines[index - 1].accountId !== line.accountId)
                && <h4 className="invoice-line-group">{accountName(line)}</h4>}
              <div className="invoice-work-line">
                {stage === "complete" && !line.billingInvoiceId && <input type="checkbox" checked={selection.includes(line.id)}
                  disabled={busy} aria-label={`Select ${line.description} for billing`} onChange={() =>
                    setSelection((current) => current.includes(line.id) ? current.filter((value) => value !== line.id) : [...current, line.id])} />}
                <strong>{line.description}</strong><span>{accountName(line)}</span>
                {line.quantityMillionths != null && line.unitPriceMinor != null && <span>
                  {new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 }).format(line.quantityMillionths / 1000000)}
                  {" × "}{money(line.unitPriceMinor)}</span>}
                <strong>{money(line.amountMinor)}</strong>
              </div>
              {bill ? <button type="button" className="link-button" disabled={busy} onClick={() => void run(() => onOpenInvoice(bill.id))}>
                {bill.status === "draft" ? "Billing draft" : "Invoice"} #{bill.number}</button> : <div className="invoice-actions">
                {stage !== "complete" && <button className="secondary" type="button" disabled={busy}
                  onClick={() => setState(line, stage === "planned" ? "checklist" : "complete")}>
                  {stage === "planned" ? "Move to checklist" : "Mark complete"}</button>}
                {stage !== "planned" && <button className="secondary" type="button" disabled={busy}
                  onClick={() => setState(line, stage === "complete" ? "checklist" : "planned")}>
                  {stage === "complete" ? "Return to checklist" : "Return to planned"}</button>}
                <button className="secondary" type="button" disabled={busy} onClick={() => startEdit(stage, line)}>Edit line</button>
                <button className="secondary" type="button" disabled={busy} onClick={() => void run(async () => {
                  await write(`/work/${line.id}`, {}, "DELETE"); setEdit(null); await reload();
                })}>Remove line</button>
                {order === "manual" && editableLines.length > 1 && <>
                  <button type="button" className="secondary" disabled={busy || editableIndex === 0}
                    aria-label={`Move ${line.description} up`} onClick={() => moveLine(line, -1, lines)}>↑</button>
                  <button type="button" className="secondary" disabled={busy || editableIndex === editableLines.length - 1}
                    aria-label={`Move ${line.description} down`} onClick={() => moveLine(line, 1, lines)}>↓</button>
                </>}
              </div>}
            </li>;
          })}</ul>}
          {stage === "complete" && <Fragment>
            {ready.length > 0 && <form className="invoice-actions" onSubmit={(event) => {
              event.preventDefault();
              void run(async () => {
                const result = await write<{ invoiceId: string }>("/bill", {
                  line_ids: selectedIds, posting_date: billDate, due_on: due || null,
                });
                await onOpenInvoice(result.invoiceId);
              });
            }}>
              <label>Billing date<input type="date" required value={billDate} onChange={(event) => setBillDate(event.target.value)} /></label>
              <label>Due date<input type="date" value={due} onChange={(event) => setDue(event.target.value)} /></label>
              <button className="primary" disabled={busy || !selectedIds.length}>Prepare bill for selected lines</button>
            </form>}
            {data.bills.length > 0 && <details>
              <summary>Billing batches</summary>
              <div className="invoice-table-wrap"><table className="invoice-table">
                <thead><tr><th>Document</th><th>Posted</th><th>Status</th><th>Total</th><th>Outstanding</th><th>Actions</th></tr></thead>
                <tbody>{data.bills.map((bill) => <tr key={bill.id}>
                  <td><button type="button" className="link-button" disabled={busy} onClick={() => void run(() => onOpenInvoice(bill.id))}>
                    {bill.kind === "advance" ? "Advance" : "Invoice"} #{bill.number}</button></td>
                  <td>{bill.postingDate ?? "—"}</td><td>{bill.status}</td><td>{money(bill.amountMinor)}</td>
                  <td>{bill.status === "draft" ? "—" : money(bill.outstandingMinor)}</td>
                  <td>{bill.outstandingMinor > 0 && !bill.online && <button type="button" className="secondary" disabled={busy}
                    onClick={() => void run(() => onOpenInvoice(bill.id, true))}>Record payment</button>}</td>
                </tr>)}</tbody>
              </table></div>
            </details>}
            {data.payments.length > 0 && <div>
              <h4>Payments received</h4>
              <ul className="invoice-list invoice-work-items">{data.payments.map((payment) => <li key={payment.id}>
                <button type="button" className="link-button" disabled={busy} onClick={() => void run(() => onOpenInvoice(payment.invoiceId))}>
                  <time dateTime={payment.date}>{payment.date}</time> · {money(payment.amountMinor)}
                </button>
                {payment.description && <span>{payment.description}</span>}
                <span>{payment.receivingAccounts.map(({ accountId, accountName }) => names.get(accountId) ?? accountName).join(", ")}</span>
              </li>)}</ul>
            </div>}
          </Fragment>}
        </section>;
      })}
    </div>
  </InvoiceDialog>;
}
