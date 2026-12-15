import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { accountFullNames } from "./account-names";
import { api, downloadInvoiceEstimate, fetchInvoicePdf, uploadInvoiceReceipt } from "./api";
import { decimalToUnits, unitsToDecimal } from "./money";
import type { Account } from "./types";
import InvoiceAdvanceForm, { type AppliedInvoiceAdvance } from "./InvoiceAdvanceForm";
import InvoiceEditor, { blankInvoiceLine, InvoiceAccountAmounts, invoiceLinePricing, invoiceLineUnits, invoiceCurrencyScale as scale, workStatusLabels,
  type InvoiceDraftFields, type InvoiceLineBill, type InvoiceReceiptOption, type InvoiceWorkStatus, type PaymentMethods } from "./InvoiceEditor";
import InvoicePaymentForm, { type InvoicePayment, type InvoicePaymentCredit, type InvoicePaymentReturn,
  type InvoicePaymentTarget } from "./InvoicePaymentForm";

type StripeConnection = { configured: boolean; stripeAccountId: string | null;
  webhookConfigured?: boolean; missingConnectSettings?: string[] };
type InvoiceLine = { id: string; description: string; amountMinor: number; accountId: number;
  receiptRef: string | null; quantityMillionths?: number; unitPriceMinor?: number; availableAdvanceMinor?: number;
  workStatus?: InvoiceWorkStatus; billedOn?: InvoiceLineBill };
type Invoice = {
  id: string; invoiceNumber: number; revision: string; displayName: string;
  status: "draft" | "open" | "paid" | "void" | "uncollectible"; payerName: string | null;
  payerEmail: string | null; description: string | null; currency: string; dueOn: string | null;
  amountMinor: number; amountPaidMinor: number; amountRemainingMinor: number;
  paymentMethods: PaymentMethods; stripeInvoiceId: string | null; refreshFailed: boolean;
  hostedInvoiceUrl: string | null; stripePdfUrl: string | null; adoptedAt: string | null;
  sentAt: string | null; lines?: InvoiceLine[]; invoicedWork?: InvoiceLine[];
  sendPending: boolean; sendReviewRequired: boolean;
  receivableAccountId: number;
  postingDate?: string | null;
  postingTransactionId?: number | null;
  hasReconciledLines?: boolean;
  payments?: InvoicePayment[];
  appliedAdvance?: AppliedInvoiceAdvance;
  advanceDrawnMinor?: number;
  workListId?: string;
  workListRole?: "work" | "bill" | "advance" | "snapshot";
  billingSourceId?: string;
  linkedInvoices?: { id: string; number: number; status: Invoice["status"]; role: Invoice["workListRole"];
    amountMinor: number; paidMinor: number; outstandingMinor: number }[];
};
type Draft = InvoiceDraftFields & { invoice: Invoice | null };
type InvoiceRow = Pick<Invoice, "id" | "invoiceNumber" | "payerName" | "payerEmail" | "status" | "amountMinor" | "currency" | "workListId" | "workListRole">
  & { description?: string | null; unbilledMinor?: number | null; hasStripeInvoice?: boolean; outstandingMinor: number | null; receivableAccountId: number; postingDate: string | null;
    splitAccounts: { accountId: number; accountName: string; amountMinor: number }[] };
type Page = { objects: InvoiceRow[]; nextOffset: number | null };
const defaultFilters = () => new URLSearchParams({ view: "mixed" });
const defaultSort = { sort: "invoiceNumber", direction: "desc" } as const;
const sortColumns = [
  ["postingDate", "Posting date"], ["invoiceNumber", "Number"], ["customer", "Customer"], ["status", "Payment status"], ["outstanding", "Outstanding"],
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

function isProjectLog(document: Pick<Invoice, "id" | "status" | "workListId" | "workListRole">, hasStripeInvoice: boolean) {
  return document.workListRole === "work"
    || (!document.workListRole && document.status === "draft" && !hasStripeInvoice);
}

function invoiceDraft(invoice: Invoice | null = null): Draft {
  return {
    invoice, payer: invoice?.payerName ?? "", email: invoice?.payerEmail ?? "", description: invoice?.description ?? "",
    currency: invoice?.currency ?? "USD", due: invoice?.dueOn ?? "", methods: invoice?.paymentMethods ?? "ach_only",
    postingDate: invoice?.postingDate ?? localDate(),
    receivableAccountId: invoice?.receivableAccountId,
    lines: invoice?.lines ? invoice.lines.map((line) => ({
      key: line.id, description: line.description, amount: unitsToDecimal(String(line.amountMinor), scale(invoice.currency)),
      receiptRef: line.receiptRef, accountId: line.accountId, workStatus: line.workStatus, billedOn: line.billedOn,
      quantity: line.quantityMillionths == null ? undefined : unitsToDecimal(String(line.quantityMillionths), 6).replace(/\.?0+$/, ""),
      unitPrice: line.unitPriceMinor == null ? undefined : unitsToDecimal(String(line.unitPriceMinor), scale(invoice.currency)),
    })) : [blankInvoiceLine()],
  };
}

function canPostLocally(invoice: Invoice) {
  return invoice.workListRole !== "work" && invoice.status === "draft" && !invoice.stripeInvoiceId && !invoice.sendPending && !invoice.sendReviewRequired;
}

function canReturnToDraft(invoice: Invoice) {
  return invoice.workListRole !== "bill" && invoice.workListRole !== "snapshot" && (invoice.status === "open" || (invoice.status === "paid" && Boolean(invoice.appliedAdvance)))
    && invoice.postingTransactionId != null && !invoice.hasReconciledLines
    && !invoice.stripeInvoiceId && !invoice.sentAt && !invoice.adoptedAt && !invoice.sendPending
    && !invoice.sendReviewRequired && invoice.amountPaidMinor === 0 && !invoice.payments?.length;
}

function invoiceEditLock(invoice: Invoice | null) {
  if (invoice?.workListRole === "snapshot") return "This bill keeps the details captured when its lines were selected.";
  if (invoice?.workListRole === "bill" && invoice.status !== "draft") {
    return "The posted lines are preserved. Use Add work for the next bill.";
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
  const [sort, setSort] = useState<InvoiceSort>(defaultSort);
  const [continuation, setContinuation] = useState<Invoice | null>(null);
  const [selectedForBilling, setSelectedForBilling] = useState<Set<string>>(new Set());
  const [billing, setBilling] = useState<{ date: string; due: string; description: string } | null>(null);
  const [discardingBill, setDiscardingBill] = useState(false);
  const [receivedAdvance, setReceivedAdvance] = useState<{ amount: string; date: string; liability: string; receiving: string } | null>(null);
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
    if (!paymentReturn) return;
    let current = true;
    void api<{ invoice: Invoice }>(`/invoices/${paymentReturn.invoiceId}`, {}, token)
      .then(({ invoice }) => {
        if (!current) return;
        showInvoice(invoice);
        setFocusId(paymentReturn.focusId ?? null);
        const canApply = paymentReturn.postingDraft
          ? canPostLocally(invoice) && !isProjectLog(invoice, Boolean(invoice.stripeInvoiceId))
            && !invoice.hasReconciledLines && Boolean(invoice.payerName) && invoice.amountMinor > 0
          : invoice.status === "open" && invoice.amountRemainingMinor > 0
            && invoice.postingTransactionId != null && !invoice.stripeInvoiceId;
        if (paymentReturn.credit && canApply && paymentReturn.credit.receivableAccountId === invoice.receivableAccountId) {
          setPaymentCredit(paymentReturn.credit);
          setApplyingPayment(true);
        } else if (paymentReturn.credit) {
          setError("The invoice changed while you were browsing. Reopen its payment action to select the deposit again.");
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
      currency: invoice.currency, scale: scale(invoice.currency), receivableAccountId: invoice.receivableAccountId,
      postingDraft: invoice.status === "draft" });
  }

  function showInvoice(invoice: Invoice) {
    setContinuation(null); setSelectedForBilling(new Set()); setBilling(null); setDiscardingBill(false); setReceivedAdvance(null);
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
    setSelectedForBilling(new Set());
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
        payment_methods: value.methods, revision: value.invoice?.revision ?? continuation?.revision,
        receivable_account_id: value.receivableAccountId ?? (value.invoice ? null : undefined),
        lines: value.lines.filter((line) => savedIds.has(line.key)
          || line.description.trim() || line.amount.trim() || line.quantity?.trim() || line.unitPrice?.trim() || line.receiptRef?.trim())
          .map((line) => ({
            id: savedIds.has(line.key) ? line.key : undefined,
            description: line.description, amount_minor: Number(invoiceLineUnits(line, digits)),
            pricing: invoiceLinePricing(line, digits),
            work_status: line.workStatus ?? (editingProjectLog ? "noted" : undefined),
            account_id: line.accountId ?? (value.invoice ? null : undefined),
            receipt_ref: line.receiptRef?.trim() || null,
          })),
      };
      const path = value.invoice ? `/invoices/${value.invoice.id}/edit`
        : continuation ? `/invoices/${continuation.id}/continue-work` : "/invoices";
      if (continuation && !value.invoice) {
        const result = await api<{ invoiceId: string }>(path, json(payload), token);
        await openInvoice(result.invoiceId);
        setPage(await fetchPage());
        return;
      }
      const { invoice } = await api<{ invoice: Invoice }>(path, json(payload, value.invoice ? "PATCH" : "POST"), token);
      await reloadAfterChange(invoice, value.invoice ? "Changes saved." : "Project log created.");
      if (invoice.postingTransactionId != null) await onPostingChanged();
    });
  }

  const disabled = busy || paymentReturn !== null || confirm !== null || issueDate !== null || applyingAdvance
    || applyingPayment || returningToDraft || unapplyingPayment !== null || billing !== null || discardingBill || receivedAdvance !== null;
  const postingTransactionId = selected?.postingTransactionId;
  const editingProjectLog = !draft?.invoice || isProjectLog(draft.invoice, Boolean(draft.invoice.stripeInvoiceId));
  const dirty = Boolean(draft && (!draft.invoice || JSON.stringify(draft) !== JSON.stringify(invoiceDraft(draft.invoice))));
  const canSelectForBilling = selected?.status === "draft" && !selected.stripeInvoiceId && !selected.sendPending
    && !selected.sendReviewRequired && (selected.workListRole == null || selected.workListRole === "work");
  const billableLines = selected?.lines?.filter((line) => line.amountMinor >= 0
    && line.workStatus === "complete" && (!line.billedOn || line.billedOn.status === "void")) ?? [];
  const billableLineIds = new Set(billableLines.map((line) => line.id));
  const billLines = billableLines.filter((line) => selectedForBilling.has(line.id));
  const billTotalMinor = billLines.reduce((sum, line) => sum + line.amountMinor, 0);
  const closeEditor = () => {
    const source = continuation?.id ?? selected?.billingSourceId;
    setContinuation(null); setSelectedForBilling(new Set()); setBilling(null); setDiscardingBill(false); setReceivedAdvance(null);
    setDraft(null); setSelected(null); setConfirm(null); setIssueDate(null); setReturningToDraft(false);
    setApplyingAdvance(false); setApplyingPayment(false); setUnapplyingPayment(null); setPaymentCredit(null); setError("");
    if (source) void run(() => openInvoice(source));
  };
  return <section className="account-register invoice-workspace" aria-label="Project logs and invoices">
    <div className="section-heading"><h2>Project logs and invoices</h2>
      <button className="primary" type="button" disabled={disabled} onClick={() => {
        setError(""); setContinuation(null); setDraft(invoiceDraft()); setSelected(null);
      }}>New project log</button>
    </div>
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
      creating={!draft.invoice} continuationNumber={continuation?.invoiceNumber}
      invoiceId={draft.invoice?.id} token={token}
      invoiceNumber={draft.invoice?.invoiceNumber}
      projectLog={editingProjectLog}
      reservedWork={editingProjectLog ? selected?.invoicedWork?.filter((line) => line.billedOn?.status === "draft") : undefined}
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
      snapshot={selected?.workListRole === "snapshot"} alreadyPosted={postingTransactionId != null}
      selectedForBilling={selectedForBilling} billableLineIds={billableLineIds}
      onSelectAllForBilling={canSelectForBilling ? (checked) => setSelectedForBilling(checked ? billableLineIds : new Set()) : undefined}
      onSelectForBilling={canSelectForBilling ? (id) => setSelectedForBilling((current) => {
        const next = new Set(current);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }) : undefined}
      onOpenBill={(id) => void run(() => openInvoice(id))}
      onChangeSavedStatus={selected && !selected.sendPending && selected.workListRole !== "snapshot"
        ? (id, state) => void run(async () => {
          await api(`/invoices/${selected.id}/line-status/${id}`, json({ state, revision: selected.revision }, "PATCH"), token);
          await openInvoice(selected.id);
        }) : undefined}
      busy={busy} dirty={dirty} error={error} onChange={(fields) => setDraft({ ...fields, invoice: draft.invoice })}
      onClose={closeEditor} onSave={(event) => saveInvoice(event, draft)}
      actions={selected && <>
        {canSelectForBilling && <button type="button" className="primary" disabled={disabled || dirty || billTotalMinor <= 0 || billLines.length > 100}
          onClick={() => { setBilling({ date: localDate(), due: selected.dueOn ?? "", description: "" }); setError(""); }}>
          Bill selected lines</button>}
        {canSelectForBilling && billLines.length > 100 && <span>Select up to 100 lines per invoice.</span>}
        {selected.workListRole !== "snapshot" && selected.lines?.some((line) => line.workStatus === "planned")
          && <button type="button" className="secondary" disabled={disabled || dirty}
            onClick={() => void run(() => downloadInvoiceEstimate(selected.id, token))}>Download estimate</button>}
        {selected.payerName && selected.workListRole !== "snapshot" && selected.workListRole !== "advance"
          && <button type="button" className="secondary" disabled={disabled || dirty} onClick={() => {
            setReceivedAdvance({ amount: "", date: localDate(), liability: "", receiving: "" }); setError("");
          }}>Record advance</button>}
        {selected.billingSourceId && <button type="button" className="secondary" disabled={disabled || dirty}
          onClick={() => void run(() => openInvoice(selected.billingSourceId!))}>Open project log</button>}
        {selected.workListRole === "snapshot" && selected.status === "draft" && !selected.stripeInvoiceId
          && !selected.sendPending && !selected.sendReviewRequired && <button type="button" className="secondary"
            disabled={disabled} onClick={() => setDiscardingBill(true)}>Discard invoice draft</button>}
        {postingTransactionId != null && selected.workListRole !== "snapshot" && selected.workListRole !== "advance"
          && <button type="button" className="secondary" disabled={disabled || dirty} onClick={() => {
            const work = selected.linkedInvoices?.find((invoice) => invoice.role === "work");
            if (work) { void run(() => openInvoice(work.id)); return; }
            setContinuation(selected); setDraft({ ...invoiceDraft(selected), invoice: null, postingDate: localDate(), due: "",
              lines: [blankInvoiceLine()] }); setSelected(null); setError("");
          }}>Add work</button>}
        {!editingProjectLog && <>
          <button type="button" className="secondary" disabled={disabled || dirty}
            onClick={() => void run(() => openInvoicePdf(selected, token, false))}>Preview PDF</button>
          <button type="button" className="secondary" disabled={disabled || dirty}
            onClick={() => void run(() => openInvoicePdf(selected, token, true))}>Download PDF</button>
        </>}
        {selected.workListRole !== "snapshot" && !canPostLocally(selected) && !selected.sendPending
          && selected.lines?.length && selected.lines.length <= 100
          && selected.lines.every((line) => line.amountMinor >= 0) ? <button type="button" className="secondary"
          disabled={disabled || dirty} onClick={() => {
            setDraft({ ...invoiceDraft(selected), invoice: null, due: "", postingDate: localDate(),
              lines: invoiceDraft(selected).lines.map((line) => ({ ...line, billedOn: undefined, workStatus: undefined })) });
            setSelected(null);
            setError("");
          }}>Copy to new draft</button> : null}
        {!editingProjectLog && canPostLocally(selected) && !selected.hasReconciledLines && selected.amountMinor > 0 && selected.payerName
          && !confirm && issueDate === null && !applyingAdvance && !applyingPayment && <>
          <button className="secondary" type="button" disabled={disabled || dirty}
            onClick={() => findPaymentInLedger(selected)}>Apply existing payment</button>
          <button className="secondary" type="button" disabled={busy || dirty} onClick={() => {
            setIssueDate(selected.postingDate || localDate());
            setError("");
          }}>Post invoice</button>
          {selected.workListRole !== "advance" && <button className="secondary" type="button" disabled={busy || dirty}
            onClick={() => { setApplyingAdvance(true); setError(""); }}>Apply advance</button>}
        </>}
        {selected.status === "open" && selected.amountRemainingMinor > 0 && postingTransactionId != null
          && !selected.stripeInvoiceId && !applyingPayment &&
          <button className="primary" type="button" disabled={disabled || dirty}
            onClick={() => { setApplyingPayment(true); setError(""); }}>Payments</button>}
        {!editingProjectLog && connection?.configured && connection.stripeAccountId && !selected.sentAt && !selected.adoptedAt
          && selected.workListRole !== "work" && !selected.sendReviewRequired && (selected.status === "draft" || selected.sendPending)
          && !confirm && issueDate === null && !applyingAdvance && !applyingPayment &&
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
        {editingProjectLog && selected?.invoicedWork?.length ? <section aria-label="Work on invoices">
          <h3>Work on invoices</h3>
          <ul className="invoice-list">{selected.invoicedWork.map((line) => <li key={line.id} className="invoice-actions">
            <span>{line.description} · {money(line.amountMinor, selected.currency)}
              {line.workStatus && ` · ${workStatusLabels[line.workStatus]}`}</span>
            {line.billedOn && <button type="button" className="link-button" disabled={disabled || dirty}
              onClick={() => void run(() => openInvoice(line.billedOn!.id))}>
              {line.billedOn.status === "draft" ? "Draft invoice" : line.billedOn.status === "void" ? "Voided invoice" : "Invoice"} #{line.billedOn.number}
            </button>}
          </li>)}</ul>
        </section> : null}
        {selected?.linkedInvoices?.length ? <details>
          <summary>Linked documents</summary>
          <ul className="invoice-list">{selected.linkedInvoices.map((invoice) => <li key={invoice.id}>
            <button type="button" className="link-button" disabled={disabled || dirty}
              onClick={() => void run(() => openInvoice(invoice.id))}>
              {invoice.role === "advance" ? "Advance" : isProjectLog({
                id: invoice.id, status: invoice.status, workListId: selected.workListId, workListRole: invoice.role,
              }, false) ? "Project log" : "Invoice"} #{invoice.number}
            </button>
            {" · "}{statusLabel(invoice.status)}
            {invoice.outstandingMinor > 0 && ` · ${money(invoice.outstandingMinor, selected.currency)} outstanding`}
          </li>)}</ul>
        </details> : null}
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
      confirmation={billing && selected ? <div className="invoice-confirmation" role="group" aria-label="Bill selected lines">
        <p>{billLines.length} lines · {money(billTotalMinor, selected.currency)}</p>
        <div className="invoice-create-grid">
          <label>Billing date<input type="date" value={billing.date} required
            onChange={(event) => setBilling({ ...billing, date: event.target.value })} /></label>
          <label>Invoice due date<input type="date" value={billing.due}
            onChange={(event) => setBilling({ ...billing, due: event.target.value })} /></label>
        </div>
        <label>Invoice description <small>Optional</small><textarea value={billing.description} maxLength={1000}
          placeholder="What this invoice covers"
          onChange={(event) => setBilling({ ...billing, description: event.target.value })} /></label>
        <div className="invoice-actions">
          <button type="button" className="primary" disabled={busy || !billing.date || billTotalMinor <= 0}
            onClick={() => void run(async () => {
              const result = await api<{ invoiceId: string }>(`/invoices/${selected.id}/bill-lines`, json({
                revision: selected.revision, line_ids: billLines.map((line) => line.id),
                posting_date: billing.date, due_on: billing.due || null, description: billing.description.trim() || null,
              }), token);
              await openInvoice(result.invoiceId);
              setPage(await fetchPage());
            })}>Create invoice draft</button>
          <button type="button" className="secondary" disabled={busy} onClick={() => setBilling(null)}>Cancel</button>
        </div>
      </div> : discardingBill && selected ? <div className="invoice-confirmation" role="group" aria-label="Discard invoice draft">
        <p>Discard draft #{selected.invoiceNumber} and make its original lines available to bill again?</p>
        <div className="invoice-actions">
          <button type="button" className="primary" disabled={busy} onClick={() => void run(async () => {
            const result = await api<{ invoiceId: string }>(`/invoices/${selected.id}/billing-draft`,
              json({ revision: selected.revision }, "DELETE"), token);
            await openInvoice(result.invoiceId);
            setPage(await fetchPage());
          })}>Discard draft</button>
          <button type="button" className="secondary" disabled={busy} onClick={() => setDiscardingBill(false)}>Cancel</button>
        </div>
      </div> : receivedAdvance && selected ? <div className="invoice-confirmation" role="group" aria-label="Record advance received">
        <div className="invoice-create-grid">
          <label>Amount ({selected.currency})<input inputMode="decimal" value={receivedAdvance.amount}
            onChange={(event) => setReceivedAdvance({ ...receivedAdvance, amount: event.target.value })} /></label>
          <label>Payment date<input type="date" value={receivedAdvance.date}
            onChange={(event) => setReceivedAdvance({ ...receivedAdvance, date: event.target.value })} /></label>
          {(["liability", "receiving"] as const).map((field) => <label key={field}>
            {field === "liability" ? "Deferred revenue account" : "Receiving account"}
            <select value={receivedAdvance[field]} onChange={(event) => setReceivedAdvance({ ...receivedAdvance, [field]: event.target.value })}>
              <option value="">Choose account</option>
              {accounts.filter((account) => account.type === (field === "liability" ? "liability" : "asset")
                && account.currencyCode === selected.currency && account.id !== selected.receivableAccountId
                && !account.placeholder && !account.archivedAt && !account.suspense)
                .map((account) => <option key={account.id} value={account.id}>{fullAccountNames.get(account.id)}</option>)}
            </select>
          </label>)}
        </div>
        <div className="invoice-actions">
          <button type="button" className="primary" disabled={busy || !receivedAdvance.amount.trim() || !receivedAdvance.date
            || !receivedAdvance.liability || !receivedAdvance.receiving} onClick={() => void run(async () => {
              await api(`/invoices/${selected.id}/record-advance`, json({
                revision: selected.revision, payment_date: receivedAdvance.date,
                amount_minor: Number(decimalToUnits(receivedAdvance.amount, scale(selected.currency))),
                account_id: Number(receivedAdvance.liability), receiving_account_id: Number(receivedAdvance.receiving),
              }), token);
              await Promise.all([openInvoice(selected.id), onPostingChanged()]);
              setPage(await fetchPage());
              setNotice("Advance received.");
            })}>Record payment received</button>
          <button type="button" className="secondary" disabled={busy} onClick={() => setReceivedAdvance(null)}>Cancel</button>
        </div>
      </div> : applyingAdvance && selected ? <InvoiceAdvanceForm invoiceId={selected.id} token={token}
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
        scale={scale(selected.currency)} remaining={selected.status === "draft" ? selected.amountMinor : selected.amountRemainingMinor} revision={selected.revision}
        receivableAccountId={selected.receivableAccountId} accounts={accounts} today={localDate()} busy={busy}
        postingDate={selected.status === "draft" ? selected.postingDate || localDate() : undefined}
        credit={paymentCredit}
        onFindPayment={() => findPaymentInLedger(selected)}
        onApply={(input, issueDate) => void run(async () => {
          const postingDraft = selected.status === "draft";
          const { method, revision, ...deposit } = input;
          if (postingDraft && method !== "deposit") return;
          const { invoice } = await api<{ invoice: Invoice }>(`/invoices/${selected.id}/${postingDraft ? "issue" : "payments"}`,
            json(postingDraft ? { revision, issue_date: issueDate, deposit } : input), token);
          setApplyingPayment(false);
          setPaymentCredit(null);
          await reloadAfterChange(invoice, postingDraft ? "Payment applied and invoice posted." : "Payment applied.");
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
      const next = defaultFilters();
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
      <label>Number<input name="invoiceNumber" type="number" min="1" step="1" disabled={disabled} /></label>
      <label>Customer<input name="customer" type="search" maxLength={500} disabled={disabled} /></label>
      <label>Show<select name="needsAttention" disabled={disabled}>
        <option value="">All project logs and invoices</option><option value="true">Needs attention</option>
      </select></label>
      <label>Payment status<select name="status" disabled={disabled}>
        <option value="">All statuses</option>
        <option value="paid">Paid</option>
        <option value="open">Open (balance due)</option>
        <option value="draft">Draft</option>
        <option value="void">Void</option>
        <option value="uncollectible">Uncollectible</option>
      </select></label>
      <label>Find project logs and invoices<input name="text" type="search" maxLength={255} disabled={disabled} /></label>
      <button className="secondary" disabled={disabled}>Apply filters</button>
      <button className="secondary" type="reset" disabled={disabled}
        onClick={() => void applyFilters(defaultFilters())}>Clear filters</button>
    </form>
    <label className="invoice-table-option"><input type="checkbox" checked={showReceivable}
      onChange={(event) => setShowReceivable(event.target.checked)} /> Show A/R account</label>
    <div className="invoice-table-wrap">
      <table className="invoice-table" aria-label="Project logs and invoices">
        <thead><tr>{sortColumns.filter(([column]) => column !== "outstanding").map(([column, label]) => {
          const active = sort.sort === column;
          return <th key={column} scope="col" aria-sort={active
            ? (sort.direction === "asc" ? "ascending" : "descending") : undefined}>
            <button type="button" disabled={disabled} onClick={() => void sortBy(column)}>
              {label} <span aria-hidden="true">{active ? (sort.direction === "asc" ? "↑" : "↓") : "↕"}</span>
            </button>
          </th>;
        })}{showReceivable && <th scope="col">A/R account</th>}<th scope="col">Split accounts</th>
          <th scope="col" className="amount">Unbilled work</th>
          <th scope="col" className="amount">Invoiced</th>
          <th scope="col" className="amount" aria-sort={sort.sort === "outstanding"
            ? (sort.direction === "asc" ? "ascending" : "descending") : undefined}>
            <button type="button" disabled={disabled} onClick={() => void sortBy("outstanding")}>Outstanding</button>
          </th></tr></thead>
        <tbody>
          {page.objects.map((invoice) => {
            const project = isProjectLog(invoice, Boolean(invoice.hasStripeInvoice));
            const issued = !project && invoice.status !== "draft" && invoice.status !== "void"
              && (invoice.postingDate || invoice.hasStripeInvoice);
            return <tr key={invoice.id}>
              <td>{project ? "—" : invoice.postingDate ?? "Unposted"}</td>
              <td><button className="link-button" type="button" disabled={disabled}
                onClick={() => void run(() => openInvoice(invoice.id))}>
                {project ? "Project log" : "Invoice"} #{invoice.invoiceNumber}
              </button>{project && invoice.description && <div>{invoice.description}</div>}</td>
              <td>{invoice.payerName || invoice.payerEmail || "—"}</td>
              <td>{project ? "—" : statusLabel(invoice.status)}</td>
              {showReceivable && <td>{project ? "—" : fullAccountNames.get(invoice.receivableAccountId) ?? "—"}</td>}
              <td>{issued && invoice.splitAccounts?.length ? <InvoiceAccountAmounts currency={invoice.currency}
                amounts={invoice.splitAccounts.map((split) => ({
                  ...split, accountName: fullAccountNames.get(split.accountId) ?? split.accountName,
                }))} /> : <span className="muted">—</span>}</td>
              <td className="amount">{project && invoice.unbilledMinor != null ? money(invoice.unbilledMinor, invoice.currency) : "—"}</td>
              <td className="amount">{issued ? money(invoice.amountMinor, invoice.currency) : "—"}</td>
              <td className="amount">{issued && invoice.outstandingMinor != null ? money(invoice.outstandingMinor, invoice.currency) : "—"}</td>
            </tr>;
          })}
          {!busy && page.objects.length === 0 && <tr><td colSpan={showReceivable ? 9 : 8}>No project logs or invoices found.</td></tr>}
        </tbody>
      </table>
    </div>
    {page.nextOffset != null && <button className="secondary" disabled={disabled} type="button" onClick={() => void run(async () => {
      const next = await fetchPage(filters, sort, page.nextOffset ?? 0);
      setPage({ objects: [...page.objects, ...next.objects], nextOffset: next.nextOffset });
    })}>Load more</button>}
  </section>;
}
