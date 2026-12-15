import { useEffect, useMemo, useState, type FormEvent } from "react";
import AccountCombobox from "./AccountCombobox";
import { accountFullNames } from "./account-names";
import { api, downloadProjectEstimate } from "./api";
import { InvoiceDialog, invoiceCurrencyScale, invoiceLinePricing, invoiceLineUnits } from "./InvoiceEditor";
import { decimalToUnits, unitsToDecimal } from "./money";
import type { Account } from "./types";

export type ProjectSummary = {
  id: string; revision: string; name: string; closedAt: string | null; payerName: string | null;
  payerEmail: string | null; currency: string; receivableAccountId: number | null;
};
type Work = {
  id: string; description: string; amountMinor: number; accountId: number | null;
  quantityMillionths: number | null; unitPriceMinor: number | null;
  state: "estimated" | "approved" | "complete"; completedOn: string | null; billingInvoiceId: string | null;
};
type Bill = {
  id: string; number: number; kind: "existing" | "work" | "advance";
  status: string; postingDate: string | null; online: boolean; amountMinor: number; paidMinor: number;
  advanceAppliedMinor: number; advanceDrawnMinor: number; outstandingMinor: number;
};
type Estimate = { id: string; createdAt: string; answered: boolean };
type ProjectPayment = { id: string; invoiceId: string; date: string; amountMinor: number; description: string | null;
  receivingAccounts: { accountId: number; accountName: string }[] };
type Project = ProjectSummary & { work: Work[]; bills: Bill[]; payments: ProjectPayment[]; estimates: Estimate[] };
type EstimateNote = { workId: string | null; label: string | null; note: string };
type WorkDraft = Omit<Work, "amountMinor" | "billingInvoiceId"> & { amount: string; quantity: string; unitPrice: string };

const send = (body: unknown, method = "POST") => ({ method, body: JSON.stringify(body) });
const today = () => {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};
const errorMessage = (error: unknown) => error instanceof Error ? error.message : "The request failed.";

export function ProjectSettings({ project, accounts, busy, onSave, onCancel }: {
  project?: ProjectSummary; accounts: Account[]; busy: boolean;
  onSave: (fields: { name: string; payer_name: string | null; payer_email: string | null;
    receivable_account_id: number | null; currency: string }) => void;
  onCancel: () => void;
}) {
  const [name, setName] = useState(project?.name ?? "");
  const [payerName, setPayerName] = useState(project?.payerName ?? "");
  const [payerEmail, setPayerEmail] = useState(project?.payerEmail ?? "");
  const [currency, setCurrency] = useState(project?.currency ?? "");
  const [receivableId, setReceivableId] = useState(String(project?.receivableAccountId ?? ""));
  const names = useMemo(() => accountFullNames(accounts), [accounts]);
  const eligible = accounts.filter((account) => account.type === "asset" && account.receivable && !account.placeholder && !account.suspense && !account.archivedAt);
  const currencies = Array.from(new Set(eligible.map((account) => account.currencyCode))).sort();
  const choices = eligible.filter((account) => account.currencyCode === currency)
    .map((account) => ({ value: String(account.id), label: names.get(account.id) ?? account.name, currencyCode: account.currencyCode }));
  return <form className="invoice-editor-form" onSubmit={(event) => {
    event.preventDefault();
    if (!receivableId || choices.some(({ value }) => value === receivableId)) {
      onSave({ name, payer_name: payerName.trim() || null, payer_email: payerEmail.trim() || null,
        receivable_account_id: Number(receivableId) || null, currency });
    }
  }}>
    <fieldset disabled={busy}>
      <label>Project name<input required maxLength={255} value={name} onChange={(event) => setName(event.target.value)} /></label>
      <label>Customer<input maxLength={500} value={payerName} onChange={(event) => setPayerName(event.target.value)} /></label>
      <label>Customer email<input type="email" maxLength={320} value={payerEmail} onChange={(event) => setPayerEmail(event.target.value)} /></label>
      <label>Currency<input required value={currency} placeholder="USD" maxLength={3} pattern="[A-Z]{3}"
        list="project-currencies" readOnly={Boolean(project)} onChange={(event) => {
          setCurrency(event.target.value.toUpperCase()); setReceivableId("");
        }} /></label>
      <datalist id="project-currencies">{currencies.map((code) => <option key={code} value={code} />)}</datalist>
      <AccountCombobox id="project-receivable" label="Accounts receivable" value={receivableId}
        choices={[{ value: "", label: "Choose later", currencyCode: currency }, ...choices]} selectedLabel={names.get(Number(receivableId))} onChange={setReceivableId} clearOnType={false} />
      <div className="invoice-actions">
        <button className="primary" disabled={Boolean(receivableId) && !choices.some(({ value }) => value === receivableId)}>
          {project ? "Save project" : "Create project"}</button>
        <button className="secondary" type="button" onClick={onCancel}>Cancel</button>
      </div>
    </fieldset>
  </form>;
}

export default function InvoiceProjectLog({ id, token, accounts, onOpenInvoice, onLedgerChanged, onClose }: {
  id: string; token: string; accounts: Account[];
  onOpenInvoice: (id: string, payment?: boolean) => Promise<void>; onLedgerChanged: () => Promise<void>; onClose: () => void;
}) {
  const path = `/invoice-projects/${id}`;
  const [project, setProject] = useState<Project | null>(null);
  const [tab, setTab] = useState<"estimate" | "checklist" | "billing">("checklist");
  const [order, setOrder] = useState<"manual" | "account" | "group">("manual");
  const [showPricing, setShowPricing] = useState(false);
  const [bulkAccount, setBulkAccount] = useState("");
  const [bulkPrice, setBulkPrice] = useState("");
  const [settings, setSettings] = useState(false);
  const [work, setWork] = useState<WorkDraft | null>(null);
  const [checked, setChecked] = useState<string[]>([]);
  const [billDate, setBillDate] = useState(today);
  const [due, setDue] = useState("");
  const [advance, setAdvance] = useState<"request" | "record" | null>(null);
  const [advanceReceivingAccount, setAdvanceReceivingAccount] = useState("");
  const [advanceMemo, setAdvanceMemo] = useState("");
  const [advanceAmount, setAdvanceAmount] = useState("");
  const [advanceAccount, setAdvanceAccount] = useState("");
  const [notes, setNotes] = useState<{ estimateId: string; values: EstimateNote[] } | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const names = useMemo(() => accountFullNames(accounts), [accounts]);
  const currency = project?.currency;
  const accountChoices = (type: Account["type"]) => accounts.filter((account) =>
    account.type === type && account.currencyCode === currency && !account.archivedAt && !account.placeholder && !account.suspense)
    .map((account) => ({ value: String(account.id), label: names.get(account.id) ?? account.name, currencyCode: account.currencyCode }));

  useEffect(() => {
    let current = true;
    void api<Project>(path, {}, token).then((value) => { if (current) setProject(value); })
      .catch((failure) => { if (current) setError(errorMessage(failure)); })
      .finally(() => { if (current) setBusy(false); });
    return () => { current = false; };
  }, [path, token]);

  async function run(operation: () => Promise<void>) {
    setBusy(true); setError("");
    try { await operation(); } catch (failure) { setError(errorMessage(failure)); }
    finally { setBusy(false); }
  }
  async function reload() {
    setProject(await api<Project>(path, {}, token));
  }
  async function mutate<T = unknown>(suffix: string, body: object = {}, method = "POST") {
    return api<T>(path + suffix, send({ ...body, revision: project?.revision }, method), token);
  }
  function money(amount: number) {
    if (!currency) return "";
    return new Intl.NumberFormat(undefined, { style: "currency", currency })
      .format(amount / 10 ** invoiceCurrencyScale(currency));
  }
  function workFields(item: Work) {
    return { work_id: item.id, description: item.description, amount_minor: item.amountMinor,
      account_id: item.accountId, state: item.state, completed_on: item.completedOn,
      pricing: item.quantityMillionths == null ? null : {
        quantity_millionths: item.quantityMillionths, unit_price_minor: item.unitPriceMinor,
      } };
  }
  function startWork(state: Work["state"]) {
    setWork({ id: "", description: "", amount: "", quantity: "", unitPrice: "", quantityMillionths: null,
      unitPriceMinor: null, accountId: null, state, completedOn: state === "complete" ? today() : null });
  }
  function saveWork(event: FormEvent) {
    event.preventDefault();
    if (!work || !currency) return;
    void run(async () => {
      const scale = invoiceCurrencyScale(currency);
      const amountMinor = Number(invoiceLineUnits(work, scale));
      if (amountMinor < 0 || amountMinor > 99999999) throw new Error("Enter a nonnegative work amount within the supported range.");
      await mutate("/work", { ...workFields({ ...work, amountMinor, billingInvoiceId: null }),
        pricing: invoiceLinePricing(work, scale), work_id: work.id || undefined });
      setWork(null);
      await reload();
    });
  }
  function toggleCheck(id: string) {
    setChecked((current) => current.includes(id) ? current.filter((value) => value !== id) : [...current, id]);
  }
  function changeWorkState(item: Work, state: Work["state"]) {
    void run(async () => {
      await mutate("/work", { ...workFields(item), state, completed_on: state === "complete" ? today() : null });
      await reload();
    });
  }
  const active = Boolean(project && !project.closedAt);
  const outstanding = project?.bills.reduce((sum, bill) => sum + bill.outstandingMinor, 0) ?? 0;
  const posted = project?.bills.filter((bill) => (bill.postingDate || bill.online)
    && ["open", "paid", "uncollectible"].includes(bill.status)) ?? [];
  const billed = posted.filter((bill) => bill.kind !== "advance");
  const paid = billed.reduce((sum, bill) => sum + bill.paidMinor + bill.advanceAppliedMinor, 0);
  const advances = posted.filter((bill) => bill.kind === "advance");
  const advancesAvailable = advances.reduce((sum, bill) => sum + (bill.status === "paid"
    ? Math.max(0, bill.paidMinor - bill.advanceDrawnMinor) : 0), 0);
  const advancesReceived = advances.reduce((sum, bill) => sum + bill.paidMinor, 0);
  const unappliedAdvancePayments = advances.reduce((sum, bill) => sum + Math.max(0, bill.paidMinor - bill.advanceDrawnMinor), 0);
  const draftIds = new Set(project?.bills.filter((bill) => bill.status === "draft").map((bill) => bill.id));
  const pendingWork = project?.work.filter((item) => item.state === "complete"
    && (item.billingInvoiceId == null || draftIds.has(item.billingInvoiceId)))
    .reduce((sum, item) => sum + item.amountMinor, 0) ?? 0;
  const runningBalance = pendingWork + billed.reduce((sum, bill) => sum + bill.outstandingMinor, 0) - unappliedAdvancePayments;
  const ready = project?.work.filter((item) => item.state === "complete" && !item.billingInvoiceId) ?? [];
  const billSelection = ready.filter((item) => checked.includes(item.id));

  const stageWork = project?.work.filter((item) => tab === "estimate" ? item.state === "estimated" : item.state !== "estimated") ?? [];
  const workAccountName = (item: Work) => names.get(item.accountId ?? 0) ?? "No split account";
  const workAccountKey = (item: Work) => String(item.accountId ?? "none");
  const visibleWork = order === "manual" ? stageWork : [...stageWork].sort((left, right) =>
    workAccountName(left).localeCompare(workAccountName(right)) || workAccountKey(left).localeCompare(workAccountKey(right)));
  const bulkItems = stageWork.filter((item) => !item.billingInvoiceId && (bulkAccount === "*" || workAccountKey(item) === bulkAccount));
  let bulkPreview: string | null = null;
  let bulkPriceMinor = 0;
  let workDisplayedAmount = work?.amount ?? "";
  const workPriced = Boolean(work?.quantity.trim() || work?.unitPrice.trim());
  if (project && bulkPrice.trim() && bulkItems.length) {
    try {
      const scale = invoiceCurrencyScale(project.currency);
      bulkPriceMinor = Number(decimalToUnits(bulkPrice, scale));
      if (bulkPriceMinor >= 0 && bulkPriceMinor <= 99999999) {
        const total = bulkItems.reduce((sum, item) => sum + invoiceLineUnits({ amount: "", unitPrice: bulkPrice,
          quantity: item.quantityMillionths == null ? "" : unitsToDecimal(String(item.quantityMillionths), 6),
        }, scale), 0n);
        bulkPreview = money(Number(total));
      }
    } catch { /* Keep the price editable while incomplete. */ }
  }
  if (project && work && workPriced) {
    try {
      const scale = invoiceCurrencyScale(project.currency);
      workDisplayedAmount = unitsToDecimal(String(invoiceLineUnits(work, scale)), scale);
    } catch { workDisplayedAmount = ""; }
  }
  function saveOrder(items: Work[]) {
    const ids = new Set(items.map((item) => item.id));
    const order = [...items];
    const workIds = project?.work.map((item) => ids.has(item.id) ? order.shift()!.id : item.id);
    void run(async () => { await mutate("/work-order", { work_ids: workIds }); setOrder("manual"); await reload(); });
  }
  function moveItem(index: number, direction: number) {
    const items = [...visibleWork];
    const next = index + direction;
    [items[index], items[next]] = [items[next], items[index]];
    saveOrder(items);
  }

  return <InvoiceDialog title={project?.name ?? "Project log"} eyebrow="Project log" busy={busy} onClose={onClose}>
    {busy && <p role="status">Working…</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {!project && !busy && <button className="secondary" type="button" onClick={() => void run(reload)}>Retry</button>}
    {project && <div className="invoice-project">
      <div className="invoice-actions">
        {project.payerName && <span>{project.payerName}</span>}
        <strong>{active ? "Open" : "Closed"}</strong>
        {active && <button type="button" className="secondary" disabled={busy}
          onClick={() => setSettings((visible) => !visible)}>Project settings</button>}
        <button type="button" className="secondary" disabled={busy} onClick={() => void run(async () => {
          await mutate("/close", { closed: active });
          await reload();
        })}>{active ? "Close project" : "Reopen project"}</button>
      </div>
      {settings && active && <ProjectSettings key={project.revision} project={project} accounts={accounts} busy={busy}
        onCancel={() => setSettings(false)} onSave={(fields) => void run(async () => {
          await mutate("", fields, "PATCH"); setSettings(false); await reload();
        })} />}
      <dl className="invoice-account-amounts invoice-project-balances">
        <div><dt>Work billed</dt><dd>{money(billed.reduce((sum, bill) => sum + bill.amountMinor, 0))}</dd></div>
        <div><dt>Payments and advances applied to work</dt><dd>{money(paid)}</dd></div>
        {advancesReceived > 0 && <div><dt>Advances received</dt><dd>{money(advancesReceived)}</dd></div>}
        {advancesAvailable > 0 && <div><dt>Advances available</dt><dd>{money(advancesAvailable)}</dd></div>}
        <div><dt>Outstanding on posted invoices</dt><dd>{money(outstanding)}</dd></div>
        {pendingWork > 0 && <div><dt>Completed work awaiting posting</dt><dd>{money(pendingWork)}</dd></div>}
        <div><dt>Running project balance</dt>
          <dd>{runningBalance < 0 ? `${money(-runningBalance)} credit` : money(runningBalance)}</dd>
        </div>
      </dl>
      <nav aria-label="Project views" className="invoice-actions">{(["estimate", "checklist", "billing"] as const).map((view) =>
        <button key={view} type="button" className={tab === view ? "primary" : "secondary"} aria-pressed={tab === view}
          disabled={busy} onClick={() => { setTab(view); setWork(null); }}>{view === "estimate" ? "Estimate" : view === "checklist" ? "Checklist" : "Billing"}</button>)}</nav>
      {tab !== "billing" && <>
        <div className="invoice-actions">
          {active && <button type="button" className="secondary" disabled={busy}
            onClick={() => startWork(tab === "estimate" ? "estimated" : "approved")}>
            {tab === "estimate" ? "Add estimate item" : "Add checklist item"}</button>}
          {active && tab === "checklist" && <button type="button" className="secondary" disabled={busy}
            onClick={() => startWork("complete")}>Log completed work</button>}
          {active && tab === "estimate" && <button type="button" className="primary"
            disabled={busy || !project.work.some((item) => item.state === "estimated")}
            onClick={() => void run(async () => {
              const { estimateId } = await mutate<{ estimateId: string }>("/estimates");
              await reload();
              await downloadProjectEstimate(id, estimateId, token);
            })}>Create fillable estimate PDF</button>}
        </div>
        {stageWork.length > 0 && <div className="invoice-actions">
          <label>Work order<select value={order} disabled={busy} onChange={(event) => setOrder(event.target.value as typeof order)}>
            <option value="manual">Manual order</option><option value="account">Sort by split account</option>
            <option value="group">Group by split account</option>
          </select></label>
          {active && order !== "manual" && <button type="button" className="secondary" disabled={busy}
            onClick={() => saveOrder(visibleWork)}>Use this order</button>}
          {active && <label><input type="checkbox" checked={showPricing} disabled={busy}
            onChange={(event) => setShowPricing(event.target.checked)} /> Quantity and unit price</label>}
        </div>}
        {active && showPricing && stageWork.some((item) => !item.billingInvoiceId) && <div className="invoice-actions">
          <label>Change unit price for<select value={bulkAccount} disabled={busy} onChange={(event) => setBulkAccount(event.target.value)}>
            <option value="">Choose work</option><option value="*">All unbilled work in this view</option>
            {[...new Map(stageWork.filter((item) => !item.billingInvoiceId)
              .map((item) => [workAccountKey(item), workAccountName(item)]))].map(([key, name]) =>
              <option key={key} value={key}>{name}</option>)}
          </select></label>
          <label>New unit price<input inputMode="decimal" value={bulkPrice} disabled={busy} onChange={(event) => setBulkPrice(event.target.value)} /></label>
          {bulkPreview != null && <output>{bulkItems.length} items · {bulkPreview} combined</output>}
          <button type="button" className="secondary" disabled={busy || bulkPreview == null} onClick={() => void run(async () => {
            await mutate("/work-prices", { work_ids: bulkItems.map((item) => item.id), unit_price_minor: bulkPriceMinor });
            setBulkPrice(""); setWork(null); await reload();
          })}>Apply unit price</button>
        </div>}
        {work && <form className="invoice-editor-form" onSubmit={saveWork}>
          <fieldset disabled={busy}>
            <label>Work description<textarea value={work.description} required maxLength={1000}
              onChange={(event) => setWork({ ...work, description: event.target.value })} /></label>
            <label>Amount ({currency})<input value={workDisplayedAmount} inputMode="decimal" readOnly={workPriced}
              onChange={(event) => setWork({ ...work, amount: event.target.value })} /></label>
            <div className="invoice-actions">
              <label><input type="checkbox" checked={showPricing || workPriced}
                onChange={(event) => {
                  setShowPricing(event.target.checked);
                  if (!event.target.checked) setWork({ ...work, quantity: "", unitPrice: "", amount: workDisplayedAmount });
                }} /> Price this item by quantity</label>
              {(showPricing || workPriced) && <>
                <label>Quantity<input inputMode="decimal" placeholder="1" value={work.quantity}
                  onChange={(event) => setWork({ ...work, quantity: event.target.value })} /></label>
                <label>Unit price<input inputMode="decimal" value={work.unitPrice}
                  onChange={(event) => setWork({ ...work, unitPrice: event.target.value })} /></label>
              </>}
            </div>
            <AccountCombobox id="project-work-account" label="Income account" value={String(work.accountId ?? "")}
              selectedLabel={names.get(work.accountId ?? 0)} choices={accountChoices("income")} clearOnType={false}
              onChange={(value) => setWork({ ...work, accountId: Number(value) || null })} />
            {work.state === "complete" && <label>Completed on<input type="date" value={work.completedOn ?? ""} required
              onChange={(event) => setWork({ ...work, completedOn: event.target.value })} /></label>}
            <div className="invoice-actions">
              <button className="primary">Save work</button>
              <button type="button" className="secondary" onClick={() => setWork(null)}>Cancel</button>
            </div>
          </fieldset>
        </form>}
        <ul className="invoice-list invoice-project-items">
          {visibleWork.map((item, index) =>
            <li key={item.id}>
              {order === "group" && (index === 0 || item.accountId !== visibleWork[index - 1].accountId)
                && <h4 className="invoice-line-group">{workAccountName(item)}</h4>}
              <strong>{item.description}</strong> <span>{money(item.amountMinor)}</span>
              <span>{item.billingInvoiceId ? (draftIds.has(item.billingInvoiceId) ? "Billing draft" : "Billed") : item.completedOn ? `Completed ${item.completedOn}`
                : item.state === "approved" ? "Approved" : "Estimated"}</span>
              {item.accountId != null && <span>{names.get(item.accountId)}</span>}
              {item.billingInvoiceId && <button type="button" className="link-button" disabled={busy}
                onClick={() => void run(() => onOpenInvoice(item.billingInvoiceId!))}>
                View invoice #{project.bills.find((bill) => bill.id === item.billingInvoiceId)?.number}
              </button>}
              {item.quantityMillionths != null && item.unitPriceMinor != null && <span>
                {new Intl.NumberFormat(undefined, { maximumFractionDigits: 6 }).format(item.quantityMillionths / 1000000)}
                {" × "}{money(item.unitPriceMinor)}</span>}
              {active && !item.billingInvoiceId && <div className="invoice-actions">
                {item.state !== "complete" && <button type="button" className="secondary" disabled={busy}
                  onClick={() => changeWorkState(item, item.state === "estimated" ? "approved" : "complete")}>
                  {item.state === "estimated" ? "Approve for checklist" : "Mark complete"}</button>}
                {item.state === "complete" && <button type="button" className="secondary" disabled={busy}
                  onClick={() => changeWorkState(item, "approved")}>Mark incomplete</button>}
                {item.state === "approved" && <button type="button" className="secondary" disabled={busy}
                  onClick={() => changeWorkState(item, "estimated")}>Return to estimate</button>}
                <button type="button" className="secondary" disabled={busy} onClick={() => setWork({
                  ...item, amount: unitsToDecimal(String(item.amountMinor), invoiceCurrencyScale(project.currency)),
                  quantity: item.quantityMillionths == null ? "" : unitsToDecimal(String(item.quantityMillionths), 6),
                  unitPrice: item.unitPriceMinor == null ? "" : unitsToDecimal(String(item.unitPriceMinor), invoiceCurrencyScale(project.currency)),
                })}>Edit work</button>
                <button type="button" className="secondary" disabled={busy} onClick={() => void run(async () => {
                  await mutate(`/work/${item.id}`, {}, "DELETE"); setWork(null); await reload();
                })}>Remove work</button>
              </div>}
              {active && order === "manual" && visibleWork.length > 1 && <div className="invoice-actions">
                <button type="button" className="secondary" disabled={busy || index === 0}
                  aria-label={`Move ${item.description} up`} onClick={() => moveItem(index, -1)}>↑</button>
                <button type="button" className="secondary" disabled={busy || index === visibleWork.length - 1}
                  aria-label={`Move ${item.description} down`} onClick={() => moveItem(index, 1)}>↓</button>
              </div>}
            </li>)}
        </ul>
      </>}
      {tab === "estimate" && project.estimates.length > 0 && <section>
        <h3>Saved estimates</h3>
        <ul className="invoice-list invoice-project-items">{project.estimates.map((estimate) => <li key={estimate.id}>
          <time>{estimate.createdAt.slice(0, 16).replace(" ", " at ")}</time>
          <div className="invoice-actions">
            <button type="button" className="secondary" disabled={busy}
              onClick={() => void run(() => downloadProjectEstimate(id, estimate.id, token))}>Download estimate</button>
            {estimate.answered ? <button type="button" className="secondary" disabled={busy} onClick={() => void run(async () => {
              const values = await api<EstimateNote[]>(`${path}/estimates/${estimate.id}/notes`, {}, token);
              setNotes({ estimateId: estimate.id, values });
            })}>View recipient notes</button>
              : <label>Upload returned PDF<input type="file" accept="application/pdf,.pdf" disabled={busy} onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (!file) return;
                void run(async () => {
                  const values = await api<EstimateNote[]>(`${path}/estimates/${estimate.id}/notes`, {
                    method: "POST", body: file, headers: { "Content-Type": "application/pdf" },
                  }, token);
                  setNotes({ estimateId: estimate.id, values }); await reload();
                });
              }} /></label>}
          </div>
          {notes?.estimateId === estimate.id && <dl>{notes.values.map((entry) => <div key={entry.workId ?? "overall"}>
            <dt>{entry.label || "Estimate item"}</dt>
            <dd className="invoice-project-note">{entry.note}</dd>
          </div>)}</dl>}
        </li>)}</ul>
      </section>}
      {tab === "billing" && <>
        {active && ready.length > 0 && <form className="invoice-editor-form" onSubmit={(event) => {
          event.preventDefault();
          void run(async () => {
            const { invoiceId } = await mutate<{ invoiceId: string }>("/bill", {
              work_ids: billSelection.map((item) => item.id), posting_date: billDate, due_on: due || null,
            });
            setChecked([]); await onOpenInvoice(invoiceId);
          });
        }}>
          <fieldset disabled={busy}>
            <legend>Completed work ready to bill</legend>
            {ready.map((item) => <label key={item.id} className="project-work-selection">
              <input type="checkbox" checked={checked.includes(item.id)} onChange={() => toggleCheck(item.id)} />
              {item.description} · {money(item.amountMinor)}{item.accountId == null ? " · Choose an income account in Checklist" : ""}
            </label>)}
            <div className="invoice-actions">
              <label>Posting date<input type="date" value={billDate} required onChange={(event) => setBillDate(event.target.value)} /></label>
              <label>Due date<input type="date" value={due} onChange={(event) => setDue(event.target.value)} /></label>
              <button className="primary" disabled={!billSelection.length || billSelection.some((item) => !item.accountId)}>
                Create billing draft
              </button>
            </div>
          </fieldset>
        </form>}
        {active && <div className="invoice-actions">
          <button type="button" className="secondary" disabled={busy}
            onClick={() => setAdvance((mode) => mode === "record" ? null : "record")}>Record advance received</button>
          <button type="button" className="secondary" disabled={busy}
            onClick={() => setAdvance((mode) => mode === "request" ? null : "request")}>Request advance</button>
        </div>}
        {active && advance && <form className="invoice-editor-form" onSubmit={(event) => {
          event.preventDefault();
          void run(async () => {
            const { invoiceId } = await mutate<{ invoiceId: string }>("/advance", {
              posting_date: billDate, account_id: Number(advanceAccount),
              amount_minor: Number(decimalToUnits(advanceAmount, invoiceCurrencyScale(project.currency))),
              ...(advance === "record" ? { payment: { receiving_account_id: Number(advanceReceivingAccount), memo: advanceMemo } } : {}),
            });
            setAdvance(null); setAdvanceAmount(""); setAdvanceMemo("");
            if (advance === "record") await Promise.all([reload(), onLedgerChanged()]);
            else await onOpenInvoice(invoiceId);
          });
        }}>
          <fieldset disabled={busy}>
            <label>Advance amount ({currency})<input inputMode="decimal" required value={advanceAmount}
              onChange={(event) => setAdvanceAmount(event.target.value)} /></label>
            <AccountCombobox id="project-advance-account" label="Deferred revenue account" value={advanceAccount}
              choices={accountChoices("liability")} onChange={setAdvanceAccount} clearOnType={false} />
            {advance === "record" && <>
              <AccountCombobox id="project-advance-receiving-account" label="Receiving account" value={advanceReceivingAccount}
                choices={accountChoices("asset").filter(({ value }) => Number(value) !== project.receivableAccountId)}
                onChange={setAdvanceReceivingAccount} clearOnType={false} />
              <label>Memo<input value={advanceMemo} maxLength={500} onChange={(event) => setAdvanceMemo(event.target.value)} /></label>
            </>}
            <label>{advance === "record" ? "Payment date" : "Posting date"}
              <input type="date" value={billDate} required onChange={(event) => setBillDate(event.target.value)} />
            </label>
            <button className="primary" disabled={!advanceAccount || (advance === "record" && !advanceReceivingAccount)}>
              {advance === "record" ? "Record advance" : "Create advance draft"}</button>
          </fieldset>
        </form>}
        {project.bills.length ? <div className="invoice-table-wrap"><table className="invoice-table">
          <thead><tr><th>Document</th><th>Posted</th><th>Status</th><th>Total</th><th>Outstanding</th><th>Actions</th></tr></thead>
          <tbody>{project.bills.map((bill) => <tr key={bill.id}>
            <td><button type="button" className="link-button" disabled={busy} onClick={() => void run(() => onOpenInvoice(bill.id))}>
              {bill.kind === "advance" ? "Advance" : "Invoice"} #{bill.number}</button></td>
            <td>{bill.postingDate ?? "—"}</td><td>{bill.status}</td><td>{money(bill.amountMinor)}</td>
            <td>{bill.status === "draft" ? "—" : money(bill.outstandingMinor)}</td>
            <td>{active && bill.outstandingMinor > 0 && !bill.online &&
              <button type="button" className="secondary" disabled={busy} onClick={() => void run(() => onOpenInvoice(bill.id, true))}>Record payment</button>}
              {active && bill.status === "draft" && bill.kind !== "existing" &&
              <button type="button" className="secondary" disabled={busy} onClick={() => {
                if (!window.confirm(`Discard draft #${bill.number}?`)) return;
                void run(async () => { await mutate(`/bills/${bill.id}`, {}, "DELETE"); await reload(); });
              }}>Discard draft</button>}</td>
          </tr>)}</tbody>
        </table></div> : <p>No billing documents yet.</p>}
        {project.payments.length > 0 && <section>
          <h3>Payment history</h3>
          <ul className="invoice-list invoice-project-items">{project.payments.map((payment) => {
            const bill = project.bills.find((document) => document.id === payment.invoiceId);
            return <li key={payment.id}>
              <button type="button" className="link-button" disabled={busy}
                onClick={() => void run(() => onOpenInvoice(payment.invoiceId))}>
                <time dateTime={payment.date}>{payment.date}</time> · {money(payment.amountMinor)}
                {bill ? ` · #${bill.number}` : ""}
              </button>
              {payment.description && <span>{payment.description}</span>}
              {payment.receivingAccounts.length > 0 && <span>
                {payment.receivingAccounts.map((account) => names.get(account.accountId) ?? account.accountName).join(", ")}
              </span>}
            </li>;
          })}</ul>
        </section>}
      </>}
    </div>}
  </InvoiceDialog>;
}
