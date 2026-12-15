import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import AccountCombobox from "./AccountCombobox";
import InvoicePayerFields from "./InvoicePayerFields";
import { accountFullNames } from "./account-names";
import { pricedInvoiceAmount } from "../../shared/invoice-pricing.mjs";
import { decimalToUnits, unitsToDecimal } from "./money";
import type { Account } from "./types";

export type PaymentMethods = "ach_only" | "card_only" | "card_and_ach";
const workStatuses = ["noted", "planned", "checklist", "complete"] as const;
export const workStatusLabels = { noted: "Noted", planned: "Planned", checklist: "Checklist", complete: "Complete" };
export type InvoiceWorkStatus = typeof workStatuses[number];
export type InvoiceLineBill = { id: string; number: number; status: string };
export type EditableInvoiceLine = {
  key: string; description: string; amount: string; accountId?: number; receiptRef?: string | null; quantity?: string; unitPrice?: string;
  workStatus?: InvoiceWorkStatus | null; billedOn?: InvoiceLineBill;
};
export type InvoiceDraftFields = {
  payer: string; email: string; description: string; currency: string; due: string; postingDate: string;
  methods: PaymentMethods; receivableAccountId?: number; lines: EditableInvoiceLine[];
};
export type InvoiceReceiptOption = { sourceRef: string; displayName: string };

export function invoiceCurrencyScale(currency: string) {
  return new Intl.NumberFormat(undefined, { style: "currency", currency }).resolvedOptions().maximumFractionDigits ?? 2;
}

type InvoiceAccountAmount = { accountId?: number; accountName: string; amountMinor: number };

export function InvoiceAccountAmounts({ amounts, currency }: { amounts: InvoiceAccountAmount[]; currency: string }) {
  const format = new Intl.NumberFormat(undefined, { style: "currency", currency });
  const divisor = 10 ** (format.resolvedOptions().maximumFractionDigits ?? 2);
  return <dl className="invoice-account-amounts">
    {[...amounts].sort((left, right) => left.accountName.localeCompare(right.accountName)).map((amount) =>
      <div key={amount.accountId ?? "default"}>
        <dt>{amount.accountName}</dt><dd>{format.format(amount.amountMinor / divisor)}</dd>
      </div>)}
  </dl>;
}

type InvoicePriceFields = Pick<EditableInvoiceLine, "amount" | "quantity" | "unitPrice">;

export function invoiceLinePricing(line: InvoicePriceFields, scale: number) {
  if (!line.quantity?.trim() && !line.unitPrice?.trim()) return null;
  if (!line.unitPrice?.trim()) throw new Error("Enter a unit price or clear the quantity to use a flat amount.");
  const quantity = Number(decimalToUnits(line.quantity?.trim() || "1", 6));
  const unitPrice = Number(decimalToUnits(line.unitPrice.trim(), scale));
  if (quantity <= 0 || quantity > 999999999999 || Math.abs(unitPrice) > 99999999) {
    throw new Error("Use a positive quantity and a unit price within the supported range.");
  }
  return { quantity_millionths: quantity, unit_price_minor: unitPrice };
}

export function invoiceLineUnits(line: InvoicePriceFields, scale: number) {
  const pricing = invoiceLinePricing(line, scale);
  return pricing ? pricedInvoiceAmount(pricing.quantity_millionths, pricing.unit_price_minor)
    : BigInt(decimalToUnits(line.amount.trim() || "0", scale));
}

export const blankInvoiceLine = (): EditableInvoiceLine => ({ key: crypto.randomUUID(), description: "", amount: "" });

export function InvoiceDialog({ title, eyebrow, busy, onClose, children }: {
  title: string; eyebrow?: string; busy: boolean; onClose: () => void; children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pointerDownOnBackdrop = useRef(false);
  const titleId = useId();
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return <dialog className="invoice-dialog" ref={dialog} aria-labelledby={titleId}
    onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}
    onPointerDown={(event) => { pointerDownOnBackdrop.current = event.target === event.currentTarget; }}
    onPointerUp={(event) => {
      pointerDownOnBackdrop.current &&= event.target === event.currentTarget;
    }}
    onClick={(event) => {
      const backdropClick = pointerDownOnBackdrop.current && event.target === event.currentTarget;
      pointerDownOnBackdrop.current = false;
      if (backdropClick && !busy) onClose();
    }}>
    <div className="invoice-dialog-content">
      <header className="invoice-dialog-heading">
        <div>{eyebrow && <p className="eyebrow">{eyebrow}</p>}<h2 id={titleId}>{title}</h2></div>
        <button className="secondary" type="button" disabled={busy} onClick={onClose}>Close</button>
      </header>
      {children}
    </div>
  </dialog>;
}

export default function InvoiceEditor({ draft, creating, continuationNumber, projectLog, invoiceId, token, invoiceNumber, editLock, paymentStatus, busy, error,
  accounts, receipts, hasMoreReceipts, onMoreReceipts, onReceiptChange, onUploadReceipt,
  dirty, paidMinor, advanceMinor, showOutstanding, savedOutstanding, reservedWork, actions, details, confirmation,
  selectedForBilling, billableLineIds, onSelectAllForBilling, onSelectForBilling, onOpenBill, onChangeSavedStatus, alreadyPosted, snapshot, onChange, onClose, onSave }: {
  draft: InvoiceDraftFields; creating: boolean; continuationNumber?: number; projectLog?: boolean; invoiceId?: string; token: string; editLock?: string;
  accounts: Account[];
  receipts: InvoiceReceiptOption[]; hasMoreReceipts: boolean; onMoreReceipts: () => void;
  onReceiptChange: (lineId: string, receiptRef: string | null) => void;
  onUploadReceipt: (lineId: string, file: File) => void;
  invoiceNumber?: number;
  paymentStatus?: string; busy: boolean; error: string; dirty: boolean;
  paidMinor?: number; advanceMinor?: number; showOutstanding?: boolean; savedOutstanding?: number;
  reservedWork?: { accountId: number; amountMinor: number }[];
  selectedForBilling?: ReadonlySet<string>; onSelectForBilling?: (id: string) => void;
  billableLineIds?: ReadonlySet<string>; onSelectAllForBilling?: (checked: boolean) => void;
  onOpenBill?: (id: string) => void; onChangeSavedStatus?: (id: string, status: InvoiceWorkStatus | null) => void;
  alreadyPosted?: boolean; snapshot?: boolean;
  actions?: ReactNode; details?: ReactNode; confirmation?: ReactNode;
  onChange: (fields: InvoiceDraftFields) => void; onClose: () => void; onSave: (event: FormEvent) => void;
}) {
  const editable = !editLock;
  const lineOrderId = useId();
  const [order, setOrder] = useState<"group" | "status">(snapshot ? "group" : "status");
  const [showPricing, setShowPricing] = useState(draft.lines.some((line) => line.quantity || line.unitPrice));
  const [bulkAccount, setBulkAccount] = useState("");
  const [bulkPrice, setBulkPrice] = useState("");
  const [openReceiptLine, setOpenReceiptLine] = useState<string | null>(null);
  const selectable = accounts.filter((account) => !account.placeholder && account.archivedAt == null
    && account.currencyCode === draft.currency);
  const accountNames = accountFullNames(accounts);
  const lineAccountChoices = selectable.filter((account) => account.id !== draft.receivableAccountId)
    .map((account) => ({
      value: String(account.id), label: accountNames.get(account.id) ?? account.name, currencyCode: account.currencyCode,
    }))
    .sort((left, right) => left.label.localeCompare(right.label));
  const defaultAccount = selectable.filter((account) => account.suspense && account.id !== draft.receivableAccountId);
  const splitId = (line: EditableInvoiceLine) => line.accountId ?? (defaultAccount.length === 1 ? defaultAccount[0].id : undefined);
  const splitName = (line: EditableInvoiceLine) => accountNames.get(splitId(line) ?? 0) ?? "Default suspense account";
  const groupByStatus = !snapshot && order === "status";
  const groupKey = (line: EditableInvoiceLine) => groupByStatus ? (line.workStatus ?? "noted") : splitId(line);
  const groupLabel = (line: EditableInvoiceLine) => groupByStatus ? workStatusLabels[line.workStatus ?? "noted"] : splitName(line);
  const groups = new Map<ReturnType<typeof groupKey>, EditableInvoiceLine[]>();
  for (const line of draft.lines) {
    const key = groupKey(line);
    const group = groups.get(key);
    if (group) group.push(line);
    else groups.set(key, [line]);
  }
  const visibleLines = [...groups.values()].sort(([left], [right]) => groupByStatus
    ? workStatuses.indexOf(left.workStatus ?? "noted") - workStatuses.indexOf(right.workStatus ?? "noted")
    : splitName(left).localeCompare(splitName(right)) || (splitId(left) ?? 0) - (splitId(right) ?? 0)).flat();
  const moveLine = (group: EditableInvoiceLine[], index: number, destination: number) => {
    const reordered = [...group];
    const [line] = reordered.splice(index, 1);
    reordered.splice(destination, 0, line);
    const key = groupKey(line);
    let next = 0;
    const lines = draft.lines.map((item) => groupKey(item) === key ? reordered[next++] : item);
    onChange({ ...draft, lines });
  };
  const bulkLines = draft.lines.filter((line) => line.description.trim()
    && (bulkAccount === "*" || (bulkAccount !== "" && String(splitId(line) ?? "default") === bulkAccount)));
  const defaultLineAccountLabel = "Default suspense account";
  if (editable) lineAccountChoices.unshift({ value: "", label: defaultLineAccountLabel, currencyCode: draft.currency });
  const editingLocked = busy || Boolean(confirmation);
  const lineLimit = creating ? 100 : 501;
  const billableIds = [...(billableLineIds ?? [])];
  const allBillableSelected = billableIds.every((id) => selectedForBilling?.has(id));
  const started = draft.lines.some((line) => line.description.trim() || line.amount.trim() || line.quantity?.trim() || line.unitPrice?.trim() || line.receiptRef);
  const { total, totalMinor, accountAmounts } = (() => {
    try {
      const scale = invoiceCurrencyScale(draft.currency);
      const suspenseAccounts = selectable.filter((account) => account.suspense && account.id !== draft.receivableAccountId);
      const defaultAccountId = suspenseAccounts.length === 1 ? suspenseAccounts[0].id : undefined;
      const totals = new Map<number | undefined, bigint>();
      let amount = 0n;
      for (const line of draft.lines) {
        if (projectLog && line.billedOn && line.billedOn.status !== "draft" && line.billedOn.status !== "void") continue;
        if (!line.amount.trim() && !line.description.trim() && !line.quantity && !line.unitPrice) continue;
        const units = invoiceLineUnits(line, scale);
        const accountId = line.accountId ?? defaultAccountId;
        totals.set(accountId, (totals.get(accountId) ?? 0n) + units);
        amount += units;
      }
      for (const line of reservedWork ?? []) {
        const units = BigInt(line.amountMinor);
        totals.set(line.accountId, (totals.get(line.accountId) ?? 0n) + units);
        amount += units;
      }
      const format = new Intl.NumberFormat(undefined, { style: "currency", currency: draft.currency });
      return {
        total: format.format(Number(amount) / 10 ** scale), totalMinor: Number(amount),
        accountAmounts: Array.from(totals, ([accountId, units]) => ({
          accountId, accountName: accountId == null ? defaultLineAccountLabel : accountNames.get(accountId) ?? `Account #${accountId}`,
          amountMinor: Number(units),
        })),
      };
    } catch { return { total: "Invalid total", totalMinor: null, accountAmounts: [] }; }
  })();
  const setLine = (key: string, changes: Partial<EditableInvoiceLine>) =>
    onChange({ ...draft, lines: draft.lines.map((line) => line.key === key ? { ...line, ...changes } : line) });
  const addLine = () => onChange({ ...draft, lines: [...draft.lines, blankInvoiceLine()] });

  let bulkTotal: string | null = null;
  const displayMoney = (amount: number) => new Intl.NumberFormat(undefined, { style: "currency", currency: draft.currency })
    .format(amount / 10 ** invoiceCurrencyScale(draft.currency));
  try {
    if (bulkPrice.trim() && bulkLines.length) {
      const scale = invoiceCurrencyScale(draft.currency);
      const sum = bulkLines.reduce((subtotal, line) => subtotal + invoiceLineUnits({ ...line, unitPrice: bulkPrice }, scale), 0n);
      bulkTotal = displayMoney(Number(sum));
    }
  } catch { /* Allow the user to finish typing the price. */ }
  const documentLabel = projectLog ? "Project log" : "Invoice";
  const heading = invoiceNumber == null ? documentLabel : `${documentLabel} #${invoiceNumber}`;
  return <InvoiceDialog title={creating ? (continuationNumber ? `Add work to #${continuationNumber}` : "New project log") : draft.payer ? `${heading} · ${draft.payer}` : heading}
    busy={busy} onClose={onClose}>
    <form className="invoice-editor-form" onSubmit={onSave}>
      <fieldset disabled={editingLocked}>
        <InvoicePayerFields payer={{ name: draft.payer, email: draft.email }} token={token} invoiceId={invoiceId}
          readOnly={!editable} disabled={editingLocked}
          onChange={({ name, email }) => onChange({ ...draft, payer: name, email })} />
        <div className={projectLog ? "invoice-header-row project-log-payment-methods" : "invoice-header-row invoice-header-payment"}>
          {!projectLog && <>
            <label>Posting date<input type="date" value={draft.postingDate} required readOnly={!editable}
              onChange={(event) => onChange({ ...draft, postingDate: event.target.value })} /></label>
            <div className="invoice-header-field"><span>Status</span><strong>{paymentStatus || "Draft"}</strong></div>
          </>}
          <label>{projectLog ? "Invoice payment methods" : "Payment methods"}<select value={draft.methods} disabled={!editable}
            onChange={(event) => onChange({ ...draft, methods: event.target.value as PaymentMethods })}>
            <option value="ach_only">Bank account only</option>
            <option value="card_and_ach">Credit card and bank account</option>
            <option value="card_only">Credit card only</option>
          </select></label>
          {!projectLog && <label>Due date<input type="date" value={draft.due} readOnly={!editable}
            onChange={(event) => onChange({ ...draft, due: event.target.value })} /></label>}
        </div>
        <div className="invoice-header-row invoice-header-account">
          <div id="invoice-receivable-account" tabIndex={-1} className="invoice-line-account">
            <label htmlFor="invoice-receivable-picker">Accounts Receivable</label>
            <AccountCombobox id="invoice-receivable-picker" label="Accounts Receivable"
              value={String(draft.receivableAccountId ?? "")} disabled={!editable} clearOnType={false}
              selectedLabel={draft.receivableAccountId == null ? "Default Accounts Receivable" : accountNames.get(draft.receivableAccountId)}
              choices={[{ value: "", label: "Default Accounts Receivable", currencyCode: draft.currency },
                ...selectable.filter((account) => account.type === "asset" && !account.suspense)
                  .map((account) => ({ value: String(account.id), label: accountNames.get(account.id) ?? account.name, currencyCode: account.currencyCode }))]}
              onChange={(value) => onChange({ ...draft, receivableAccountId: Number(value) || undefined })} />
          </div>
          <label>Currency<input value={draft.currency} placeholder="USD" maxLength={3} pattern="[A-Z]{3}" required readOnly={!creating || !editable}
            onChange={(event) => onChange({ ...draft, currency: event.target.value.toUpperCase(),
              receivableAccountId: undefined, lines: draft.lines.map((line) => ({ ...line, accountId: undefined })) })} /></label>
        </div>
        {!projectLog && <label>Invoice description <small>Optional</small><textarea value={draft.description} maxLength={1000} readOnly={!editable}
          onChange={(event) => onChange({ ...draft, description: event.target.value })} placeholder="What this invoice covers" /></label>}
        <div className="invoice-actions invoice-line-display-options">
          <h3>{projectLog ? "Work lines" : "Invoice lines"}</h3>
          {!snapshot && <>
            <label htmlFor={lineOrderId}>Line grouping</label>
            <select id={lineOrderId} value={order} onChange={(event) => setOrder(event.target.value as typeof order)}>
              <option value="status">Group by work status</option>
              <option value="group">Group by split account</option>
            </select>
          </>}
          <label><input type="checkbox" checked={showPricing}
            onChange={(event) => setShowPricing(event.target.checked)} /> Quantity and unit price</label>
          {onSelectAllForBilling && billableIds.length > 0 && <label>
            <input type="checkbox" disabled={dirty} checked={allBillableSelected}
              ref={(input) => {
                if (input) input.indeterminate = !allBillableSelected && billableIds.some((id) => selectedForBilling?.has(id));
              }}
              onChange={(event) => onSelectAllForBilling(event.target.checked)} /> Select all for billing
          </label>}
          {editable && hasMoreReceipts && <button className="secondary" type="button" onClick={onMoreReceipts}>Load more receipts</button>}
        </div>
        {editable && showPricing && <div className="invoice-actions">
          <label>Change unit price for<select value={bulkAccount} onChange={(event) => setBulkAccount(event.target.value)}>
            <option value="">Choose lines</option><option value="*">All described lines</option>
            {[...new Map(draft.lines.map((line) => [String(splitId(line) ?? "default"), splitName(line)]))].map(([id, label]) =>
              <option key={id} value={id}>{label}</option>)}
          </select></label>
          <label>New unit price<input inputMode="decimal" value={bulkPrice} onChange={(event) => setBulkPrice(event.target.value)} /></label>
          {bulkTotal != null && <output>{bulkLines.length} lines · {bulkTotal} combined</output>}
          <button type="button" className="secondary" disabled={bulkTotal == null} onClick={() => {
            const keys = new Set(bulkLines.map((line) => line.key));
            onChange({ ...draft, lines: draft.lines.map((line) => keys.has(line.key) ? { ...line, unitPrice: bulkPrice } : line) });
            setBulkPrice("");
          }}>Apply unit price</button>
        </div>}
        <div className="invoice-line-list">{(snapshot ? draft.lines : visibleLines).map((line, index) => {
          const group = groups.get(groupKey(line))!;
          const groupIndex = group.indexOf(line);
          const priced = Boolean(line.quantity?.trim() || line.unitPrice?.trim());
          const workStatus = line.workStatus ?? "noted";
          let displayAmount = line.amount;
          if (priced) {
            try {
              const scale = invoiceCurrencyScale(draft.currency);
              displayAmount = unitsToDecimal(String(invoiceLineUnits(line, scale)), scale);
            } catch { displayAmount = ""; }
          }
          return <div key={line.key}>
          {!snapshot && groupIndex === 0 && <h4 className="invoice-line-group">{groupLabel(line)}</h4>}
          <article className="invoice-line-card"
          key={line.key} id={`invoice-line-${line.key}`} tabIndex={-1}>
          <span className="invoice-line-number">{index + 1}.</span>
          <div className={`invoice-line-main${showPricing ? " invoice-line-main-priced" : ""}`}>
            <textarea aria-label={`Description for line ${index + 1}`} rows={1} value={line.description}
              maxLength={1000} readOnly={!editable}
              onChange={(event) => setLine(line.key, { description: event.target.value })} />
            {editable && !line.receiptRef && <button className="secondary invoice-line-receipt-toggle" type="button"
              aria-label={`Add receipt to line ${index + 1}`} aria-expanded={openReceiptLine === line.key}
              aria-controls={openReceiptLine === line.key ? `line-receipt-${line.key}` : undefined}
              onClick={() => setOpenReceiptLine((current) => current === line.key ? null : line.key)}>+ receipt</button>}
            <AccountCombobox id={`line-account-${line.key}`} label={`Line account for line ${index + 1}`}
              placeholder="Account"
              value={line.accountId == null ? "" : String(line.accountId)} choices={lineAccountChoices}
              selectedLabel={line.accountId == null ? defaultLineAccountLabel : accountNames.get(line.accountId)}
              disabled={!editable || editingLocked} clearOnType={false}
              onChange={(accountId) => setLine(line.key, { accountId: accountId ? Number(accountId) : undefined })} />
            {showPricing && <>
              <input className="invoice-line-quantity" inputMode="decimal" aria-label={`Quantity for line ${index + 1}`}
                placeholder="Qty" value={line.quantity ?? ""} readOnly={!editable}
                onChange={(event) => setLine(line.key, { quantity: event.target.value })} />
              <input className="invoice-line-unit-price" inputMode="decimal" aria-label={`Unit price for line ${index + 1}`}
                placeholder="Unit price" value={line.unitPrice ?? ""} readOnly={!editable}
                onChange={(event) => setLine(line.key, { unitPrice: event.target.value })} />
            </>}
            <input className="invoice-line-amount" aria-label={`Amount for line ${index + 1} (${draft.currency || "currency"})`}
              inputMode="decimal" value={displayAmount} placeholder="0.00" readOnly={!editable || priced}
              onChange={(event) => setLine(line.key, { amount: event.target.value })} />
            {editable && draft.lines.length > 1 && (!line.billedOn || line.billedOn.status === "void") && <button className="secondary invoice-line-remove" type="button"
              aria-label={`Remove line ${index + 1}`} title="Remove line"
              onClick={() => onChange({ ...draft, lines: draft.lines.filter((entry) => entry.key !== line.key) })}>×</button>}
          </div>
          {!snapshot && <div className="invoice-line-work-status">
            <label>Work status<select value={workStatus} aria-label={`Work status for line ${index + 1}`}
              disabled={!editable && !onChangeSavedStatus}
              onChange={(event) => {
                const status = event.target.value as InvoiceWorkStatus;
                if (editable) setLine(line.key, { workStatus: status });
                else onChangeSavedStatus?.(line.key, status);
              }}>
              {workStatuses.map((status) => <option key={status} value={status}>{workStatusLabels[status]}</option>)}
            </select></label>
            {line.billedOn && <button type="button" className="link-button" disabled={dirty || !onOpenBill}
              onClick={() => onOpenBill?.(line.billedOn!.id)}>
              {line.billedOn.status === "draft" ? "Draft invoice" : line.billedOn.status === "void" ? "Voided invoice" : "Invoice"} #{line.billedOn.number}
            </button>}
            {alreadyPosted && !line.billedOn && <span>Billed on this invoice</span>}
            {onSelectForBilling && billableLineIds?.has(line.key) && <label>
              <input type="checkbox" disabled={dirty} checked={selectedForBilling?.has(line.key) ?? false}
                onChange={() => onSelectForBilling(line.key)} aria-label={`Select line ${index + 1} for billing`} /> Bill this line
            </label>}
          </div>}
          {editable && ((showPricing && priced) || group.length > 1) && <div className="invoice-line-tools">
            {showPricing && priced && <button type="button" className="secondary"
              onClick={() => setLine(line.key, { quantity: "", unitPrice: "", amount: displayAmount || line.amount })}>Use flat amount</button>}
            {group.length > 1 && <>
              <button type="button" className="secondary" disabled={groupIndex === 0} title="Move to top of group"
                aria-label={`Move line ${index + 1} to top`} onClick={() => moveLine(group, groupIndex, 0)}>⇈</button>
              <button type="button" className="secondary" disabled={groupIndex === 0}
                aria-label={`Move line ${index + 1} up`} onClick={() => moveLine(group, groupIndex, groupIndex - 1)}>↑</button>
              <button type="button" className="secondary" disabled={groupIndex === group.length - 1}
                aria-label={`Move line ${index + 1} down`} onClick={() => moveLine(group, groupIndex, groupIndex + 1)}>↓</button>
              <button type="button" className="secondary" disabled={groupIndex === group.length - 1} title="Move to bottom of group"
                aria-label={`Move line ${index + 1} to bottom`} onClick={() => moveLine(group, groupIndex, group.length - 1)}>⇊</button>
            </>}
          </div>}
          {(line.receiptRef || (editable && openReceiptLine === line.key)) &&
            <div className="invoice-line-references" id={`line-receipt-${line.key}`}>
            <select aria-label={`Receipt for line ${index + 1}`}
              value={line.receiptRef ?? ""} disabled={!editable}
              onChange={(event) => {
                const receiptRef = event.target.value || null;
                if (!receiptRef && line.receiptRef) {
                  setOpenReceiptLine((current) => current === line.key ? null : current);
                }
                onReceiptChange(line.key, receiptRef);
              }}>
              <option value="">No receipt</option>
              {line.receiptRef && !receipts.some((file) => file.sourceRef === line.receiptRef) &&
                <option value={line.receiptRef}>{line.receiptRef.startsWith("agent-slayer:")
                  ? "Agent receipt · Upload in Accounting to include it" : `Receipt #${line.receiptRef.split("/").at(-1)}`}</option>}
              {receipts.map((file) => <option key={file.sourceRef} value={file.sourceRef}>{file.displayName}</option>)}
            </select>
            {editable && <label className="secondary invoice-line-upload">Upload<input type="file"
              aria-label={`Upload receipt for line ${index + 1}`} accept="application/pdf,image/jpeg,image/png,.pdf,.jpg,.jpeg,.png"
              onChange={(event) => {
                const file = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (file) onUploadReceipt(line.key, file);
              }} /></label>}
          </div>}
        </article></div>;
        })}</div>
        {editable && !alreadyPosted && <div className="invoice-actions">
          <button className="secondary" type="button" disabled={draft.lines.length >= lineLimit} onClick={addLine}>Add line</button>
        </div>}
      </fieldset>
      {accountAmounts.length > 0 && <div className="invoice-account-summary">
        <h3>Split account totals</h3>
        <InvoiceAccountAmounts amounts={accountAmounts} currency={draft.currency} />
      </div>}
      <dl className="invoice-account-amounts invoice-balance-summary">
        <div><dt>{projectLog ? "Unbilled work" : "Total"}</dt>
          <dd>{advanceMinor && totalMinor != null ? displayMoney(totalMinor + advanceMinor) : total}</dd></div>
        {Boolean(advanceMinor) && <div><dt>Advance applied</dt><dd>{displayMoney(advanceMinor!)}</dd></div>}
        {Boolean(paidMinor) && <div><dt>Payments applied</dt><dd>{displayMoney(paidMinor!)}</dd></div>}
        {showOutstanding && totalMinor != null && <div><dt>Outstanding</dt>
          <dd>{displayMoney(savedOutstanding ?? Math.max(0, totalMinor - (paidMinor ?? 0)))}</dd></div>}
      </dl>
      {creating && <p className="muted">You only need one line to start. Payer, due date, and prices can be filled in later.</p>}
      {editLock && <p className="muted">{editLock}</p>}
      {details}
      {confirmation}
      {error && <p className="error" role="alert">{error}</p>}
      <footer className="invoice-actions invoice-dialog-footer">
        {actions}
        <button className="secondary" type="button" disabled={busy} onClick={onClose}>{dirty ? "Cancel" : "Close"}</button>
        {editable && <button className="primary" type="submit" disabled={editingLocked || !dirty || (creating && !started)}>
          {creating ? (continuationNumber ? "Save work" : "Create project log") : "Save changes"}
        </button>}
      </footer>
    </form>
  </InvoiceDialog>;
}
