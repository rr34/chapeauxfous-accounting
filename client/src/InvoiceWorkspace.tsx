import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { accountFullNames } from "./account-names";
import { api, fetchInvoicePdf, uploadInvoiceReceipt } from "./api";
import { unitsToDecimal } from "./money";
import type { Account } from "./types";
import InvoiceAdvanceForm, { type AppliedInvoiceAdvance } from "./InvoiceAdvanceForm";
import InvoiceEditor, { blankInvoiceLine, InvoiceAccountAmounts, invoiceLinePricing, invoiceLineUnits, InvoiceDialog, invoiceCurrencyScale as scale,
  type InvoiceDraftFields, type InvoiceReceiptOption, type PaymentMethods } from "./InvoiceEditor";
import InvoiceProjectLog, { ProjectSettings, type ProjectSummary } from "./InvoiceProjectLog";
import InvoicePaymentForm, { type InvoicePayment, type InvoicePaymentCredit, type InvoicePaymentReturn,
  type InvoicePaymentTarget } from "./InvoicePaymentForm";

type StripeConnection = { configured: boolean; stripeAccountId: string | null;
  webhookConfigured?: boolean; missingConnectSettings?: string[] };
type InvoiceLine = { id: string; description: string; amountMinor: number; accountId: number;
  receiptRef: string | null; quantityMillionths?: number; unitPriceMinor?: number; availableAdvanceMinor?: number };
type Invoice = {
  id: string; invoiceNumber: number; revision: string; displayName: string;
  status: "draft" | "open" | "paid" | "void" | "uncollectible"; payerName: string | null;
  payerEmail: string | null; description: string | null; currency: string; dueOn: string | null;
  amountMinor: number; amountPaidMinor: number; amountRemainingMinor: number;
  paymentMethods: PaymentMethods; stripeInvoiceId: string | null; refreshFailed: boolean;
  hostedInvoiceUrl: string | null; stripePdfUrl: string | null; adoptedAt: string | null;
  sentAt: string | null; lines?: InvoiceLine[];
  sendPending: boolean; sendReviewRequired: boolean;
  receivableAccountId: number;
  postingDate?: string | null;
  postingTransactionId?: number | null;
  hasReconciledLines?: boolean;
  payments?: InvoicePayment[];
  appliedAdvance?: AppliedInvoiceAdvance;
  advanceDrawnMinor?: number;
  projectId?: string;
  projectInvoiceKind?: "existing" | "work" | "advance";
};
type Draft = InvoiceDraftFields & { invoice: Invoice | null };
type InvoiceRow = Pick<Invoice, "id" | "invoiceNumber" | "payerName" | "payerEmail" | "status" | "amountMinor" | "currency">
  & { outstandingMinor: number | null; receivableAccountId: number; postingDate: string | null; splitAccounts: { accountId: number; accountName: string; amountMinor: number }[] };
type Page = { objects: InvoiceRow[]; nextOffset: number | null };
const defaultFilters = () => new URLSearchParams({ needsAttention: "true" });
const sortColumns = [
  ["postingDate", "Posting date"], ["invoiceNumber", "Invoice number"], ["customer", "Customer"], ["status", "Payment status"], ["outstanding", "Outstanding"],
] as const;
type InvoiceSort = { sort: typeof sortColumns[number][0]; direction: "asc" | "desc" };
type ReceiptPage = { objects: InvoiceReceiptOption[]; nextCursor: string | null };
type Confirmation = { instruction: string; onApproval: { arguments: { send_token: string } } };

const browserKeyName = "accounting-stripe-browser-key";
const errorMessage = (error: unknown) => error instanceof Error ? error.message : "The request failed.";
const json = (body: unknown, method = "POST") => ({ method, body: JSON.stringify(body) });
const formatter = (currency: string) => new Intl.NumberFormat(undefined, { style: "currency", currency });
const money = (amount: number, currency: string) => formatter(currency).format(amount / 10 ** scale(currency));
function localDate() {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}
const statusLabel = (status: Invoice["status"]) => ({
  draft: "Draft", open: "Open", paid: "Paid", void: "Void", uncollectible: "Uncollectible",
}[status]);

function invoiceDraft(invoice: Invoice | null = null): Draft {
  return {
    invoice, payer: invoice?.payerName ?? "", email: invoice?.payerEmail ?? "", description: invoice?.description ?? "",
    currency: invoice?.currency ?? "USD", due: invoice?.dueOn ?? "", methods: invoice?.paymentMethods ?? "ach_only",
    postingDate: invoice?.postingDate ?? localDate(),
    receivableAccountId: invoice?.receivableAccountId,
    lines: invoice?.lines?.length ? invoice.lines.map((line) => ({
      key: line.id, description: line.description, amount: unitsToDecimal(String(line.amountMinor), scale(invoice.currency)),
      receiptRef: line.receiptRef, accountId: line.accountId,
      quantity: line.quantityMillionths == null ? undefined : unitsToDecimal(String(line.quantityMillionths), 6).replace(/\.?0+$/, ""),
      unitPrice: line.unitPriceMinor == null ? undefined : unitsToDecimal(String(line.unitPriceMinor), scale(invoice.currency)),
    })) : [blankInvoiceLine()],
  };
}

function canPostLocally(invoice: Invoice) {
  return invoice.status === "draft" && !invoice.stripeInvoiceId && !invoice.sendPending && !invoice.sendReviewRequired;
}

function canReturnToDraft(invoice: Invoice) {
  return !invoice.projectId && (invoice.status === "open" || (invoice.status === "paid" && Boolean(invoice.appliedAdvance)))
    && invoice.postingTransactionId != null && !invoice.hasReconciledLines
    && !invoice.stripeInvoiceId && !invoice.sentAt && !invoice.adoptedAt && !invoice.sendPending
    && !invoice.sendReviewRequired && invoice.amountPaidMinor === 0 && !invoice.payments?.length;
}

function invoiceEditLock(invoice: Invoice | null) {
  if (invoice?.projectId && (invoice.projectInvoiceKind !== "existing" || invoice.status !== "draft")) {
    return "Add or update work in the project log.";
  }
  if (invoice?.hasReconciledLines) return "This invoice has reconciled ledger lines. Undo reconciliation before editing.";
  if (invoice?.appliedAdvance) return "Return this invoice to draft to change its advance or billing details.";
  if (invoice?.advanceDrawnMinor) return "This advance is in use. Release its applications before editing this invoice.";
  if (invoice?.sendPending && invoice.postingTransactionId == null) {
    return "Resolve the pending Stripe send before editing its unposted ledger draft.";
  }
  return undefined;
}

async function openInvoicePdf(invoice: Invoice, token: string, download: boolean) {
  const tab = download ? null : window.open("about:blank", "_blank");
  if (!download && !tab) throw new Error("Allow pop-ups for Accounting to open the invoice PDF.");
  if (tab) {
    tab.opener = null;
    tab.document.title = "Opening invoice PDF…";
    if (tab.document.body) tab.document.body.textContent = "Opening invoice PDF…";
  }
  try {
    const { pdf, filename } = await fetchInvoicePdf(invoice.id, token, download);
    if (tab?.closed) return;
    const url = URL.createObjectURL(pdf);
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    if (tab) {
      tab.location.replace(url);
    } else {
      const link = document.createElement("a");
      link.href = url;
      link.download = filename ?? `invoice-${invoice.invoiceNumber}.pdf`;
      document.body.append(link);
      link.click();
      link.remove();
    }
  } catch (error) {
    tab?.close();
    throw error;
  }
}

async function finishStripeReturn(token: string) {
  const { hash } = window.location;
  if (!hash.startsWith("#invoices?")) return;
  const params = new URLSearchParams(hash.slice("#invoices?".length));
  window.history.replaceState(null, "", "#invoices");
  const completionCode = params.get("stripe_completion");
  const failure = params.get("stripe_error");
  if (failure) throw new Error(failure === "cancelled" ? "Stripe setup was canceled." : "Stripe authorization failed. Try connecting again.");
  if (!completionCode) return;
  const browserKey = sessionStorage.getItem(browserKeyName);
  if (!browserKey) throw new Error("Start and complete Stripe setup in the same tab.");
  try {
    await api("/payments/stripe/complete", json({ completionCode, browserKey }), token);
  } finally {
    sessionStorage.removeItem(browserKeyName);
  }
}

export default function InvoiceWorkspace({ token, accounts, onOpenPosting, onPostingChanged,
  paymentReturn, onPaymentReturnHandled, onFindPayment }: {
  token: string; accounts: Account[]; onOpenPosting: (id: number) => Promise<void>; onPostingChanged: () => Promise<void>;
  paymentReturn: InvoicePaymentReturn | null; onPaymentReturnHandled: (value: null) => void;
  onFindPayment: (target: InvoicePaymentTarget) => void;
}) {
  const fullAccountNames = useMemo(() => accountFullNames(accounts), [accounts]);
  const [connection, setConnection] = useState<StripeConnection | null>(null);
  const [page, setPage] = useState<Page>({ objects: [], nextOffset: null });
  const [filters, setFilters] = useState<URLSearchParams>(defaultFilters);
  const [sort, setSort] = useState<InvoiceSort>({ sort: "invoiceNumber", direction: "desc" });
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [returnProjectId, setReturnProjectId] = useState<string | null>(null);
  const [creatingProject, setCreatingProject] = useState(false);
  const [showReceivable, setShowReceivable] = useState(false);
  const [selected, setSelected] = useState<Invoice | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [receipts, setReceipts] = useState<ReceiptPage>({ objects: [], nextCursor: null });
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const [issueDate, setIssueDate] = useState<string | null>(null);
  const [applyingAdvance, setApplyingAdvance] = useState(false);
  const [returningToDraft, setReturningToDraft] = useState(false);
  const [applyingPayment, setApplyingPayment] = useState(false);
  const [unapplyingPayment, setUnapplyingPayment] = useState<InvoicePayment | null>(null);
  const [paymentCredit, setPaymentCredit] = useState<InvoicePaymentCredit | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const stripeReturn = useRef<Promise<void> | null>(null);

  async function fetchPage(activeFilters = filters, activeSort = sort, offset = 0) {
    const params = new URLSearchParams(activeFilters);
    params.set("sort", activeSort.sort);
    params.set("direction", activeSort.direction);
    params.set("offset", String(offset));
    return api<Page>(`/invoices/table?${params}`, {}, token);
  }

  function applyFilters(next: URLSearchParams) {
    return run(async () => {
      setPage(await fetchPage(next));
      setFilters(next);
    });
  }

  function sortBy(column: InvoiceSort["sort"]) {
    const next: InvoiceSort = { sort: column, direction: sort.sort === column
      ? (sort.direction === "asc" ? "desc" : "asc")
      : (column === "postingDate" || column === "invoiceNumber" ? "desc" : "asc") };
    return run(async () => {
      setPage(await fetchPage(filters, next));
      setSort(next);
    });
  }

  useEffect(() => {
    let current = true;
    stripeReturn.current ??= finishStripeReturn(token);
    const pending = stripeReturn.current.catch((error) => {
      if (current) setError(errorMessage(error));
    });
    void pending.then(async () => {
      const [stripe, initial, receiptPage] = await Promise.allSettled([
        api<StripeConnection>("/payments/stripe", {}, token), api<Page>(`/invoices/table?${defaultFilters()}`, {}, token),
        api<ReceiptPage>("/invoice-receipts", {}, token),
      ]);
      if (!current) return;
      if (stripe.status === "fulfilled") setConnection(stripe.value);
      else setError(errorMessage(stripe.reason));
      if (initial.status === "fulfilled") setPage(initial.value);
      else setError(errorMessage(initial.reason));
      if (receiptPage.status === "fulfilled") setReceipts(receiptPage.value);
      else setError(errorMessage(receiptPage.reason));
      setBusy(false);
    });
    return () => { current = false; };
  }, [token]);

  useEffect(() => {
    let current = true;
    void api<{ projects: ProjectSummary[] }>("/invoice-projects", {}, token)
      .then((result) => { if (current) setProjects(result.projects); })
      .catch((failure) => { if (current) setError(errorMessage(failure)); });
    return () => { current = false; };
  }, [token, projectId, creatingProject]);

  useEffect(() => {
    if (!paymentReturn) return;
    let current = true;
    void api<{ invoice: Invoice }>(`/invoices/${paymentReturn.invoiceId}`, {}, token)
      .then(({ invoice }) => {
        if (!current) return;
        setProjectId(null);
        showInvoice(invoice);
        setReturnProjectId(invoice.projectId ?? null);
        setFocusId(paymentReturn.focusId ?? null);
        if (paymentReturn.credit && invoice.status === "open" && invoice.amountRemainingMinor > 0
          && invoice.postingTransactionId != null && !invoice.stripeInvoiceId
          && paymentReturn.credit.receivableAccountId === invoice.receivableAccountId) {
          setPaymentCredit(paymentReturn.credit);
          setApplyingPayment(true);
        } else if (paymentReturn.credit) {
          setError("The invoice changed while you were browsing. Select the deposit again if the invoice is still open.");
        }
      })
      .catch((error) => { if (current) setError(errorMessage(error)); })
      .finally(() => { if (current) onPaymentReturnHandled(null); });
    return () => { current = false; };
  }, [token, paymentReturn, onPaymentReturnHandled]);

  useEffect(() => {
    if (!focusId || busy || paymentReturn) return;
    const frame = requestAnimationFrame(() => {
      const target = document.getElementById(focusId);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: "nearest" });
      setFocusId(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [focusId, busy, paymentReturn]);

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try { await work(); } catch (error) { setError(errorMessage(error)); }
    finally { setBusy(false); }
  }

  async function connectStripe() {
    const browserKey = crypto.randomUUID();
    sessionStorage.setItem(browserKeyName, browserKey);
    const { url } = await api<{ url: string }>("/payments/stripe/connect", json({ browserKey }), token);
    window.location.assign(url);
  }

  async function openInvoice(id: string) {
    const { invoice } = await api<{ invoice: Invoice }>(`/invoices/${id}`, {}, token);
    showInvoice(invoice);
    const row = page.objects.find((item) => item.id === id);
    if (row && (row.status !== invoice.status
      || row.postingDate !== (invoice.postingTransactionId != null ? invoice.postingDate : null))) {
      setPage(await fetchPage());
    }
  }

  function findPaymentInLedger(invoice: Invoice) {
    onFindPayment({ invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber,
      currency: invoice.currency, scale: scale(invoice.currency), receivableAccountId: invoice.receivableAccountId });
  }

  function showInvoice(invoice: Invoice) {
    setSelected(invoice);
    setDraft(invoiceDraft(invoice));
    setConfirm(null);
    setReturningToDraft(false);
    setApplyingPayment(false);
    setUnapplyingPayment(null);
    setPaymentCredit(null);
    setApplyingAdvance(false);
  }

  async function reloadAfterChange(invoice: Invoice, message: string) {
    setSelected(invoice);
    setDraft(invoiceDraft(invoice));
    setConfirm(null);
    setNotice(message);
    setPage(await fetchPage());
  }

  function setLineReceipt(lineId: string, receiptRef: string | null) {
    setDraft((current) => current && { ...current, lines: current.lines.map((line) =>
      line.key === lineId ? { ...line, receiptRef } : line) });
  }

  function saveInvoice(event: FormEvent, value: Draft) {
    event.preventDefault();
    if (invoiceEditLock(value.invoice)) return;
    void run(async () => {
      const digits = scale(value.currency);
      const savedIds = new Set(value.invoice?.lines?.map((line) => line.id));
      const payload = {
        payer_name: value.payer.trim() || null, payer_email: value.email.trim() || null,
        description: value.description.trim() || null, currency: value.currency, due_on: value.due || null,
        posting_date: value.postingDate || undefined,
        payment_methods: value.methods, revision: value.invoice?.revision,
        receivable_account_id: value.receivableAccountId ?? (value.invoice ? null : undefined),
        lines: value.lines.filter((line) => savedIds.has(line.key)
          || line.description.trim() || line.amount.trim() || line.quantity?.trim() || line.unitPrice?.trim() || line.receiptRef?.trim())
          .map((line) => ({
            id: savedIds.has(line.key) ? line.key : undefined,
            description: line.description, amount_minor: Number(invoiceLineUnits(line, digits)),
            pricing: invoiceLinePricing(line, digits),
            account_id: line.accountId ?? (value.invoice ? null : undefined),
            receipt_ref: line.receiptRef?.trim() || null,
          })),
      };
      const path = value.invoice ? `/invoices/${value.invoice.id}/edit` : "/invoices";
      const { invoice } = await api<{ invoice: Invoice }>(path, json(payload, value.invoice ? "PATCH" : "POST"), token);
      await reloadAfterChange(invoice, value.invoice ? "Invoice changes saved." : "Draft saved.");
      if (invoice.postingTransactionId != null) await onPostingChanged();
    });
  }

  const disabled = busy || paymentReturn !== null || confirm !== null || issueDate !== null || applyingAdvance
    || applyingPayment || returningToDraft || unapplyingPayment !== null;
  const postingTransactionId = selected?.postingTransactionId;
  const dirty = Boolean(draft && (!draft.invoice || JSON.stringify(draft) !== JSON.stringify(invoiceDraft(draft.invoice))));
  const closeEditor = () => {
    setProjectId(returnProjectId); setReturnProjectId(null);
    setDraft(null); setSelected(null); setConfirm(null); setIssueDate(null); setReturningToDraft(false);
    setApplyingAdvance(false);
    setApplyingPayment(false); setUnapplyingPayment(null); setPaymentCredit(null); setError("");
  };
  return <section className="account-register invoice-workspace" aria-label="Projects and invoices">
    <div className="section-heading"><h2>Projects and invoices</h2><div className="invoice-actions">
      <button className="primary" type="button" disabled={disabled} onClick={() => {
        setError(""); setCreatingProject(true);
      }}>New project</button>
      <button className="secondary" type="button" disabled={disabled} onClick={() => {
        setDraft(invoiceDraft()); setSelected(null);
      }}>New invoice</button>
    </div></div>
    {projects.length > 0 && <div className="invoice-actions invoice-project-links">
      {projects.map((project) => <button key={project.id} className="secondary" type="button" disabled={disabled}
        onClick={() => { setError(""); setProjectId(project.id); }}>{project.name}{project.closedAt ? " · Closed" : ""}</button>)}
    </div>}
    {creatingProject && <InvoiceDialog title="New project" busy={busy} onClose={() => setCreatingProject(false)}>
      {error && <p className="error" role="alert">{error}</p>}
      <ProjectSettings accounts={accounts} busy={busy} onCancel={() => setCreatingProject(false)}
        onSave={(fields) => void run(async () => {
          const result = await api<{ id: string }>("/invoice-projects", json(fields), token);
          setCreatingProject(false); setProjectId(result.id);
        })} />
    </InvoiceDialog>}
    {projectId && <InvoiceProjectLog key={projectId} id={projectId} token={token} accounts={accounts} onLedgerChanged={onPostingChanged}
      onClose={() => { setProjectId(null); void run(async () => setPage(await fetchPage())); }}
      onOpenInvoice={async (id, payment) => {
        await openInvoice(id);
        setReturnProjectId(projectId);
        setProjectId(null);
        if (payment) setApplyingPayment(true);
      }} />}
    {connection && !connection.stripeAccountId && (connection.configured || connection.missingConnectSettings?.length === 0) &&
      <div className="invoice-actions">
        <button className="primary" type="button" disabled={disabled}
          onClick={() => void run(connectStripe)}>Connect Stripe</button>
      </div>}
    {connection && (!connection.configured || !connection.stripeAccountId) && <details className="invoice-setup"
      open={Boolean(connection.missingConnectSettings?.length)}>
      <summary>Stripe setup</summary>
      <p>Use the existing live Stripe Connect platform and choose the connected account that owns your invoices.</p>
      {!!connection.missingConnectSettings?.length &&
        <p>Set these in Accounting’s server environment: <code>{connection.missingConnectSettings.join(", ")}</code>.</p>}
      <p>Register the OAuth redirect <code>{window.location.origin}/api/payments/stripe/oauth/callback</code> on the platform.</p>
      {connection.webhookConfigured !== true && <p>Add a connected-account webhook at <code>{window.location.origin}/api/payments/stripe/webhook</code>.
        Save its signing secret as <code>STRIPE_CONNECT_WEBHOOK_SECRET</code> to enable sending.</p>}
    </details>}
    {error && <p className="error" role="alert">{error}</p>}
    {notice && <p role="status">{notice}</p>}
    {busy && <p role="status">Working…</p>}
    {draft && <InvoiceEditor key={draft.invoice?.id ?? "new"} draft={draft}
      creating={!draft.invoice}
      invoiceId={draft.invoice?.id} token={token}
      invoiceNumber={draft.invoice?.invoiceNumber}
      accounts={accounts} editLock={invoiceEditLock(draft.invoice)}
      receipts={receipts.objects} hasMoreReceipts={receipts.nextCursor != null}
      onMoreReceipts={() => void run(async () => {
        const next = await api<ReceiptPage>(`/invoice-receipts?cursor=${encodeURIComponent(receipts.nextCursor ?? "")}`, {}, token);
        setReceipts((current) => ({ nextCursor: next.nextCursor,
          objects: [...current.objects, ...next.objects.filter((file) => !current.objects.some((known) => known.sourceRef === file.sourceRef))] }));
      })}
      onReceiptChange={setLineReceipt}
      onUploadReceipt={(lineId, file) => void run(async () => {
        const { receipt } = await uploadInvoiceReceipt<{ receipt: InvoiceReceiptOption }>(file, token);
        setReceipts((current) => ({ ...current,
          objects: [receipt, ...current.objects.filter((entry) => entry.sourceRef !== receipt.sourceRef)] }));
        setLineReceipt(lineId, receipt.sourceRef);
      })}
      paidMinor={selected?.amountPaidMinor} advanceMinor={selected?.appliedAdvance?.amountMinor}
      showOutstanding={Boolean(selected?.postingTransactionId || selected?.stripeInvoiceId)}
      savedOutstanding={selected?.stripeInvoiceId ? selected.amountRemainingMinor : undefined}
      paymentStatus={selected && statusLabel(selected.status) || undefined}
      busy={busy} dirty={dirty} error={error} onChange={(fields) => setDraft({ ...fields, invoice: draft.invoice })}
      onClose={closeEditor} onSave={(event) => saveInvoice(event, draft)}
      actions={selected && <>
        <button type="button" className="secondary" disabled={disabled || dirty}
          onClick={() => void run(async () => {
            const id = selected.projectId ?? (await api<{ id: string }>("/invoice-projects", json({ invoice_id: selected.id }), token)).id;
            closeEditor(); setProjectId(id);
          })}>{selected.projectId ? "Project log" : "Start project log"}</button>
        <button type="button" className="secondary" disabled={disabled || dirty}
          onClick={() => void run(() => openInvoicePdf(selected, token, false))}>Preview PDF</button>
        <button type="button" className="secondary" disabled={disabled || dirty}
          onClick={() => void run(() => openInvoicePdf(selected, token, true))}>Download PDF</button>
        {!canPostLocally(selected) && !selected.sendPending
          && selected.lines?.length && selected.lines.length <= 100
          && selected.lines.every((line) => line.amountMinor >= 0) ? <button type="button" className="secondary"
          disabled={disabled || dirty} onClick={() => {
            setDraft({ ...invoiceDraft(selected), invoice: null, due: "", postingDate: localDate() });
            setSelected(null);
            setError("");
          }}>Copy to new draft</button> : null}
        {canPostLocally(selected) && !selected.hasReconciledLines && selected.amountMinor > 0 && selected.payerName
          && !confirm && issueDate === null && !applyingAdvance && <>
          <button className="secondary" type="button" disabled={busy || dirty} onClick={() => {
            setIssueDate(selected.postingDate || localDate());
            setError("");
          }}>Post invoice</button>
          {selected.projectInvoiceKind !== "advance" && <button className="secondary" type="button" disabled={busy || dirty}
            onClick={() => { setApplyingAdvance(true); setError(""); }}>Apply advance</button>}
        </>}
        {selected.status === "open" && selected.amountRemainingMinor > 0 && postingTransactionId != null
          && !selected.stripeInvoiceId && !applyingPayment &&
          <button className="primary" type="button" disabled={disabled || dirty}
            onClick={() => { setApplyingPayment(true); setError(""); }}>Payments</button>}
        {connection?.configured && connection.stripeAccountId && !selected.sentAt && !selected.adoptedAt
          && !selected.sendReviewRequired && (selected.status === "draft" || selected.sendPending)
          && !confirm && issueDate === null && !applyingAdvance &&
          <button className="primary" type="button" disabled={busy || dirty} onClick={() => void run(async () => {
            const result = await api<{ nextAction: Confirmation }>(`/invoices/${selected.id}/prepare-send`, json({}), token);
            setConfirm(result.nextAction);
          })}>{selected.sendPending ? "Resume sending" : "Send invoice"}</button>}
        {selected.stripeInvoiceId && <button type="button" className="secondary" disabled={disabled || dirty}
          onClick={() => void run(() => openInvoice(selected.id))}>Refresh Stripe status</button>}
        {postingTransactionId != null && <button type="button" className="secondary" disabled={disabled || dirty}
          onClick={() => void run(() => onOpenPosting(postingTransactionId))}>View ledger posting</button>}
        {canReturnToDraft(selected) && !returningToDraft && <button type="button" className="secondary" disabled={disabled || dirty}
          onClick={() => { setReturningToDraft(true); setError(""); }}>Return to draft</button>}
        {selected.hostedInvoiceUrl && <a href={selected.hostedInvoiceUrl} target="_blank" rel="noreferrer">Hosted invoice</a>}
        {selected.stripePdfUrl && <a href={selected.stripePdfUrl} target="_blank" rel="noreferrer">Stripe PDF</a>}
      </>}
      details={<>
        {selected?.sendReviewRequired && <p className="error">Review the previous delivery attempt before sending this invoice.</p>}
        {selected?.refreshFailed && <p className="error">Stripe could not be refreshed. Showing the last saved status.</p>}
        {selected?.appliedAdvance && <div>
          <h3>Advance applied</h3>
          <p><strong>{money(selected.appliedAdvance.amountMinor, selected.currency)}</strong> from{" "}
            <button type="button" className="secondary" disabled={disabled || dirty}
              onClick={() => void run(() => openInvoice(selected.appliedAdvance!.sourceInvoiceId))}>
              Invoice #{selected.appliedAdvance.sourceInvoiceNumber}
            </button>
            {" · "}{money(selected.appliedAdvance.availableMinor, selected.currency)} remaining on this advance
          </p>
        </div>}
        {selected?.advanceDrawnMinor ? <p>{money(selected.advanceDrawnMinor, selected.currency)} applied to work invoices.</p> : null}
        {selected?.lines?.some((line) => line.availableAdvanceMinor) && <div>
          <h3>Available advances</h3>
          <ul>{selected.lines.filter((line) => line.availableAdvanceMinor).map((line) => <li key={line.id}>
            {line.description || fullAccountNames.get(line.accountId)} · {money(line.availableAdvanceMinor!, selected.currency)}
          </li>)}</ul>
        </div>}
        {selected?.payments && selected.payments.length > 0 && <div>
          <h3>Payments</h3>
          <ul className="invoice-list invoice-payment-list">{selected.payments.map((payment) => {
            const names = payment.receivingAccounts?.map(({ accountId, accountName }) => fullAccountNames.get(accountId) ?? accountName)
              ?? payment.receivingAccountNames ?? [];
            return <li key={payment.id}>
              <button type="button" id={`invoice-payment-${payment.id}`} className="invoice-payment-row" disabled={disabled || dirty}
                onClick={() => void run(() => onOpenPosting(payment.transactionId))}>
                <time dateTime={payment.date}>{payment.date}</time>
                <span className="invoice-payment-description">{payment.description || "Payment"}</span>
                <span className="invoice-payment-account" title={names.join("\n") || undefined}>
                  {names.join(", ") || "Receiving account unavailable"}
                </span>
                <strong className="invoice-payment-amount">{money(payment.amountMinor, selected.currency)}</strong>
              </button>
              {!selected.stripeInvoiceId && !selected.advanceDrawnMinor && (selected.status === "open" || selected.status === "paid") &&
                <div className="invoice-payment-actions">
                  <button type="button" className="secondary" disabled={disabled || dirty}
                    aria-label={`Unapply payment of ${money(payment.amountMinor, selected.currency)} on ${payment.date}`}
                    onClick={() => { setUnapplyingPayment(payment); setError(""); }}>Unapply payment</button>
                </div>}
            </li>;
          })}</ul>
        </div>}
        {selected?.stripeInvoiceId &&
          <p className="muted">Edits apply to Accounting and new Accounting PDF exports. Stripe retains its own invoice and payment details.</p>}
        {selected && !selected.stripeInvoiceId && selected.amountPaidMinor > selected.amountMinor &&
          <p className="muted">{money(selected.amountPaidMinor - selected.amountMinor, selected.currency)} paid above the current invoice total.</p>}
      </>}
      confirmation={applyingAdvance && selected ? <InvoiceAdvanceForm invoiceId={selected.id} token={token}
        total={selected.amountMinor} currency={selected.currency} scale={scale(selected.currency)}
        postingDate={selected.postingDate || localDate()} accountNames={fullAccountNames} busy={busy}
        onCancel={() => { setApplyingAdvance(false); setError(""); }}
        onPost={(date, advance) => void run(async () => {
          const { invoice } = await api<{ invoice: Invoice }>(`/invoices/${selected.id}/issue`,
            json({ revision: selected.revision, issue_date: date, advance }), token);
          setApplyingAdvance(false);
          await Promise.all([reloadAfterChange(invoice, "Advance applied and invoice posted."), onPostingChanged()]);
        })}
      /> : applyingPayment && selected ? <InvoicePaymentForm key={paymentCredit?.lineItemId ?? "record"} currency={selected.currency}
        scale={scale(selected.currency)} remaining={selected.amountRemainingMinor} revision={selected.revision}
        receivableAccountId={selected.receivableAccountId} accounts={accounts} today={localDate()} busy={busy}
        credit={paymentCredit}
        onFindPayment={() => findPaymentInLedger(selected)}
        onApply={(input) => void run(async () => {
          const { invoice } = await api<{ invoice: Invoice }>(`/invoices/${selected.id}/payments`, json(input), token);
          setApplyingPayment(false);
          setPaymentCredit(null);
          await reloadAfterChange(invoice, "Payment applied.");
          await onPostingChanged();
        })}
        onCancel={() => { setApplyingPayment(false); setPaymentCredit(null); setError(""); }}
      /> : unapplyingPayment && selected ? <div className="invoice-confirmation" role="group" aria-label="Unapply payment">
        <p>Unapply the {money(unapplyingPayment.amountMinor, selected.currency)} payment from {unapplyingPayment.date}?
          The receipt stays in the ledger as an available Accounts Receivable credit.</p>
        <div className="invoice-actions">
          <button className="primary" type="button" disabled={busy} onClick={() => void run(async () => {
            const { invoice } = await api<{ invoice: Invoice }>(
              `/invoices/${selected.id}/payments/${unapplyingPayment.id}/unapply`, json({ revision: selected.revision }), token);
            setUnapplyingPayment(null);
            await Promise.all([reloadAfterChange(invoice, "Payment unapplied."), onPostingChanged()]);
          })}>Confirm unapply</button>
          <button className="secondary" type="button" disabled={busy} onClick={() => setUnapplyingPayment(null)}>Cancel</button>
        </div>
      </div> : confirm ? <div className="invoice-confirmation" role="group" aria-label="Confirm sending">
          <p>{confirm.instruction}</p>
          <div className="invoice-actions">
            <button className="primary" type="button" disabled={busy} onClick={() => void run(async () => {
              setConfirm(null);
              const { invoice } = await api<{ invoice: Invoice }>("/invoices/send",
                json({ sendToken: confirm.onApproval.arguments.send_token }), token);
              await reloadAfterChange(invoice, "Stripe accepted the invoice send.");
            })}>Yes, send invoice</button>
            <button className="secondary" type="button" disabled={busy} onClick={() => setConfirm(null)}>Not yet</button>
          </div>
        </div>
        : returningToDraft && selected ? <div className="invoice-confirmation" role="group" aria-label="Return to draft">
          <p>Return invoice #{selected.invoiceNumber} to Draft? Its ledger lines will stop counting toward posted balances until you post or send it again.</p>
          {selected.appliedAdvance && <p>{money(selected.appliedAdvance.amountMinor, selected.currency)}
            {" "}will be available again on advance invoice #{selected.appliedAdvance.sourceInvoiceNumber}.</p>}
          <div className="invoice-actions">
            <button className="primary" type="button" disabled={busy} onClick={() => void run(async () => {
              const { invoice } = await api<{ invoice: Invoice }>(`/invoices/${selected.id}/return-to-draft`,
                json({ revision: selected.revision }), token);
              setReturningToDraft(false);
              await Promise.all([reloadAfterChange(invoice, "Invoice returned to draft."), onPostingChanged()]);
            })}>Return to draft</button>
            <button className="secondary" type="button" disabled={busy} onClick={() => setReturningToDraft(false)}>Cancel</button>
          </div>
        </div> : issueDate !== null && selected && <div className="invoice-confirmation" role="group" aria-label="Post invoice">
        <p>Post {money(selected.amountMinor, selected.currency)} to Accounts Receivable on {issueDate} for invoice #{selected.invoiceNumber}. This action records the invoice in the ledger without sending it to the customer.</p>
        <div className="invoice-actions">
          <button className="primary" type="button" disabled={busy || !issueDate} onClick={() => void run(async () => {
            const { invoice } = await api<{ invoice: Invoice }>(`/invoices/${selected.id}/issue`,
              json({ revision: selected.revision, issue_date: issueDate }), token);
            setIssueDate(null);
            await reloadAfterChange(invoice, "Invoice posted to the ledger.");
            await onPostingChanged();
          })}>Post invoice</button>
          <button className="secondary" type="button" disabled={busy} onClick={() => setIssueDate(null)}>Cancel</button>
        </div>
      </div>} />}
    <form className="invoice-inline-form" onSubmit={(event) => {
      event.preventDefault();
      const next = new URLSearchParams();
      for (const [key, value] of new FormData(event.currentTarget)) {
        if (typeof value === "string" && value.trim()) next.set(key, value.trim());
      }
      if (next.has("status")) next.delete("needsAttention");
      const from = next.get("postedFrom");
      const through = next.get("postedThrough");
      if (from && through && from > through) {
        setError("The posting date range must end on or after its start.");
        return;
      }
      void applyFilters(next);
    }}>
      <label>Posted from<input name="postedFrom" type="date" disabled={disabled} /></label>
      <label>Posted through<input name="postedThrough" type="date" disabled={disabled} /></label>
      <label>Invoice number<input name="invoiceNumber" type="number" min="1" step="1" disabled={disabled} /></label>
      <label>Customer<input name="customer" type="search" maxLength={500} disabled={disabled} /></label>
      <label>Show<select name="needsAttention" defaultValue="true" disabled={disabled}>
        <option value="true">Needs attention</option><option value="">All invoices</option>
      </select></label>
      <label>Payment status<select name="status" disabled={disabled}>
        <option value="">All statuses</option>
        <option value="paid">Paid</option>
        <option value="open">Open (balance due)</option>
        <option value="draft">Draft</option>
        <option value="void">Void</option>
        <option value="uncollectible">Uncollectible</option>
      </select></label>
      <label>Find invoices<input name="text" type="search" maxLength={255} disabled={disabled} /></label>
      <button className="secondary" disabled={disabled}>Apply filters</button>
      <button className="secondary" type="reset" disabled={disabled}
        onClick={() => void applyFilters(defaultFilters())}>Clear filters</button>
    </form>
    <label className="invoice-table-option"><input type="checkbox" checked={showReceivable}
      onChange={(event) => setShowReceivable(event.target.checked)} /> Show A/R account</label>
    <div className="invoice-table-wrap">
      <table className="invoice-table" aria-label="Invoices">
        <thead><tr>{sortColumns.filter(([column]) => column !== "outstanding").map(([column, label]) => {
          const active = sort.sort === column;
          return <th key={column} scope="col" aria-sort={active
            ? (sort.direction === "asc" ? "ascending" : "descending") : undefined}>
            <button type="button" disabled={disabled} onClick={() => void sortBy(column)}>
              {label} <span aria-hidden="true">{active ? (sort.direction === "asc" ? "↑" : "↓") : "↕"}</span>
            </button>
          </th>;
        })}{showReceivable && <th scope="col">A/R account</th>}<th scope="col">Split accounts</th><th scope="col" className="amount">Total</th>
          <th scope="col" className="amount" aria-sort={sort.sort === "outstanding"
            ? (sort.direction === "asc" ? "ascending" : "descending") : undefined}>
            <button type="button" disabled={disabled} onClick={() => void sortBy("outstanding")}>Outstanding</button>
          </th></tr></thead>
        <tbody>
          {page.objects.map((invoice) => <tr key={invoice.id}>
            <td>{invoice.postingDate ?? "Unposted"}</td>
            <td><button className="link-button" type="button" disabled={disabled}
              aria-label={`Open invoice #${invoice.invoiceNumber}`}
              onClick={() => void run(() => openInvoice(invoice.id))}>#{invoice.invoiceNumber}</button></td>
            <td>{invoice.payerName || invoice.payerEmail || "—"}</td>
            <td>{statusLabel(invoice.status)}</td>
            {showReceivable && <td>{fullAccountNames.get(invoice.receivableAccountId) ?? "—"}</td>}
            <td>{invoice.splitAccounts?.length ? <InvoiceAccountAmounts currency={invoice.currency}
              amounts={invoice.splitAccounts.map((split) => ({
                ...split, accountName: fullAccountNames.get(split.accountId) ?? split.accountName,
              }))} /> : <span className="muted">—</span>}</td>
            <td className="amount">{money(invoice.amountMinor, invoice.currency)}</td>
            <td className="amount">{invoice.outstandingMinor == null ? "—" : money(invoice.outstandingMinor, invoice.currency)}</td>
          </tr>)}
          {!busy && page.objects.length === 0 && <tr><td colSpan={showReceivable ? 8 : 7}>No invoices found.</td></tr>}
        </tbody>
      </table>
    </div>
    {page.nextOffset != null && <button className="secondary" disabled={disabled} type="button" onClick={() => void run(async () => {
      const next = await fetchPage(filters, sort, page.nextOffset ?? 0);
      setPage({ objects: [...page.objects, ...next.objects], nextOffset: next.nextOffset });
    })}>Load more</button>}
  </section>;
}
