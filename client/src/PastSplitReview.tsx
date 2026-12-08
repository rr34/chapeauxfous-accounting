import { useEffect, useState } from "react";
import { accountFullNames } from "./account-names";
import AccountCombobox from "./AccountCombobox";
import { api } from "./api";
import { InvoiceDialog } from "./InvoiceEditor";
import { formatRegisterDate, signedAccountMovement } from "./LedgerTransactionRows";
import { debitIncreasesAccount, decimalToUnits, unitsToDecimal, unitsToGroupedDecimal } from "./money";
import type { Account } from "./types";

type Candidate = {
  id: number; date: string; description: string | null; fundingAmountUnits: string; revision: string;
  pinned: boolean; recurrenceTemplate: boolean;
  lines: { lineItemId: number; accountId: number; accountName: string; amountUnits: string; memo: string | null }[];
};
type Preview = {
  target: {
    date: string; description: string | null; memo: string | null; currencyId: number; currencyCode: string; scale: number;
    amountUnits: string; revision: string; funding: { accountId: number; accountName: string; amountUnits: string };
  };
  candidates: Candidate[];
};
type DraftLine = { key: string; accountId: string; amount: string; memo: string };
type AppliedSplit = { transactionId: number; lineItemIds: number[]; sourceTransactionId: number };

const failureMessage = (error: unknown) => error instanceof Error ? error.message : "The request failed.";

export default function PastSplitReview({ lineItemId, accounts, token, onClose, onApplied }: {
  lineItemId: number; accounts: Account[]; token: string; onClose: () => void; onApplied: (result: AppliedSplit) => void;
}) {
  const endpoint = `/accounting-questions/${lineItemId}/past-splits`;
  const [text, setText] = useState("");
  const [request, setRequest] = useState({ text: "" });
  const [preview, setPreview] = useState<Preview | null>(null);
  const [sourceId, setSourceId] = useState<number | null>(null);
  const [lines, setLines] = useState<DraftLine[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<"pin" | "save" | null>(null);
  const [error, setError] = useState("");
  const target = preview?.target;
  const source = preview?.candidates.find(({ id }) => id === sourceId);
  const names = accountFullNames(accounts);
  const accountMap = new Map(accounts.map((account) => [account.id, account]));
  const destinations = accounts.filter((account) => account.currencyId === target?.currencyId && !account.archivedAt
    && !account.placeholder && !account.suspense && account.id !== target?.funding.accountId);
  const choices = destinations.map((account) => ({
    value: String(account.id), label: names.get(account.id) ?? account.name, currencyCode: account.currencyCode,
  })).sort((left, right) => left.label.localeCompare(right.label));
  const parsed = target ? lines.map((line) => {
    const account = accountMap.get(Number(line.accountId));
    if (!account || !destinations.includes(account)) return null;
    try {
      const movement = BigInt(decimalToUnits(line.amount, target.scale));
      const amount = movement * (debitIncreasesAccount(account.type) ? 1n : -1n);
      if (amount === 0n || amount < -(2n ** 63n) || amount >= 2n ** 63n) return null;
      return { accountId: account.id, amountUnits: String(amount), memo: line.memo.trim() || null };
    } catch { return null; }
  }) : [];
  const valid = parsed.filter((line) => line != null);
  const total = valid.reduce((sum, line) => sum + BigInt(line.amountUnits), 0n);
  const targetUnits = BigInt(target?.amountUnits ?? 0);
  const remaining = (targetUnits - total) * (targetUnits < 0n ? -1n : 1n);
  const ready = Boolean(source && lines.length > 0 && valid.length === lines.length && remaining === 0n);
  const displayAmount = (amount: bigint) => target
    ? `${unitsToGroupedDecimal(String(amount < 0n ? -amount : amount), target.scale)} ${target.currencyCode}` : "";
  function fundingAmount(amountUnits: string) {
    if (!target) return "";
    const account = accountMap.get(target.funding.accountId);
    return account ? signedAccountMovement(amountUnits, account) : displayAmount(BigInt(amountUnits));
  }

  useEffect(() => {
    const controller = new AbortController();
    const suffix = request.text ? `?${new URLSearchParams({ text: request.text })}` : "";
    void api<Preview>(`${endpoint}${suffix}`, { signal: controller.signal }, token)
      .then((result) => { if (!controller.signal.aborted) setPreview(result); })
      .catch((error: unknown) => { if (!controller.signal.aborted) setError(failureMessage(error)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [endpoint, request, token]);

  function search() {
    setLoading(true);
    setError("");
    setPreview(null);
    setSourceId(null);
    setLines([]);
    setRequest({ text: text.trim() });
  }

  function select(candidate: Candidate) {
    if (!target) return;
    setSourceId(candidate.id);
    setError("");
    setLines(candidate.lines.map((line) => {
      const account = accountMap.get(line.accountId);
      const units = BigInt(line.amountUnits) * (account && !debitIncreasesAccount(account.type) ? -1n : 1n);
      return { key: String(line.lineItemId), accountId: String(line.accountId),
        amount: unitsToDecimal(String(units), target.scale), memo: line.memo ?? "" };
    }));
  }

  async function pin() {
    if (!source) return;
    setBusy("pin");
    setError("");
    try {
      const { pinned } = await api<{ pinned: boolean }>(`${endpoint}/${source.id}/pin`,
        { method: "PUT", body: JSON.stringify({ pinned: !source.pinned }) }, token);
      setPreview((current) => current && ({ ...current, candidates: current.candidates.map((candidate) =>
        candidate.id === source.id ? { ...candidate, pinned } : candidate) }));
    } catch (error) { setError(failureMessage(error)); }
    finally { setBusy(null); }
  }

  async function save() {
    if (!target || !source || !ready) return;
    setBusy("save");
    setError("");
    try {
      const result = await api<AppliedSplit>(endpoint, { method: "POST", body: JSON.stringify({
        targetRevision: target.revision, sourceTransactionId: source.id, sourceRevision: source.revision, lines: valid,
      }) }, token);
      onApplied(result);
    } catch (error) {
      setError(failureMessage(error));
      setBusy(null);
    }
  }

  function edit(key: string, patch: Partial<DraftLine>) {
    setLines((current) => current.map((line) => line.key === key ? { ...line, ...patch } : line));
  }

  return <InvoiceDialog title="Use a past split" busy={busy !== null} onClose={onClose}>
    <div className="past-split-review">
      {target && <p className="past-split-target">
        <strong>{target.memo || target.description || "Suspense transaction"}</strong> · {formatRegisterDate(target.date)}
        {" · "}{displayAmount(targetUnits)} in suspense
        <small>{names.get(target.funding.accountId) ?? target.funding.accountName} · {fundingAmount(target.funding.amountUnits)}</small>
      </p>}
      <form className="invoice-actions" onSubmit={(event) => { event.preventDefault(); search(); }}>
        <label>Past transaction<input type="search" maxLength={255} value={text} disabled={busy !== null}
          placeholder="Description or transaction number" onChange={(event) => setText(event.target.value)} /></label>
        <button type="submit" className="secondary" disabled={busy !== null}>Find transactions</button>
      </form>
      {loading && <p role="status">Looking up past transactions…</p>}
      {preview?.candidates.length === 0 && <p role="status">No matching past splits in this payment account and currency.</p>}
      {preview && preview.candidates.length > 0 && <fieldset disabled={busy !== null} className="invoice-advance-results past-split-candidates">
        <legend>{request.text ? "Matching transactions" : "Suggested transactions"}</legend>
        {preview.candidates.map((candidate) => <label key={candidate.id} className="invoice-advance-option">
          <input type="radio" name="past-split-source" checked={sourceId === candidate.id} onChange={() => select(candidate)} />
          <span><strong>{candidate.description || `Transaction #${candidate.id}`}</strong>
            <small>#{candidate.id} · {formatRegisterDate(candidate.date)}
              {candidate.pinned ? " · Pinned" : candidate.recurrenceTemplate ? " · Recurring template" : ""}</small></span>
          <span>{fundingAmount(candidate.fundingAmountUnits)}</span>
        </label>)}
      </fieldset>}
      {source && target && <div className="past-split-preview">
        <div className="section-heading"><h3>Replacement splits</h3>
          <button type="button" className="secondary" disabled={busy !== null} onClick={() => void pin()}>
            {source.pinned ? "Unpin this split" : "Pin this split"}</button>
        </div>
        {lines.map((line, index) => <div className="past-split-line" key={line.key}>
          <AccountCombobox label={`Account for split ${index + 1}`} value={line.accountId} choices={choices}
            clearOnType={false} disabled={busy !== null} onChange={(accountId) => edit(line.key, { accountId })} />
          <input aria-label={`Amount for split ${index + 1}`} value={line.amount} inputMode="decimal"
            placeholder={target.currencyCode} disabled={busy !== null} onChange={(event) => edit(line.key, { amount: event.target.value })} />
          <input aria-label={`Memo for split ${index + 1}`} value={line.memo} maxLength={16000}
            placeholder="Memo" disabled={busy !== null} onChange={(event) => edit(line.key, { memo: event.target.value })} />
          <button type="button" className="secondary" aria-label={`Remove split ${index + 1}`} disabled={busy !== null || lines.length === 1}
            onClick={() => setLines((current) => current.filter(({ key }) => key !== line.key))}>×</button>
        </div>)}
        <div className="invoice-actions">
          <button type="button" className="secondary" disabled={busy !== null || lines.length >= 100} onClick={() =>
            setLines((current) => [...current, { key: crypto.randomUUID(), accountId: "", amount: "", memo: "" }])}>Add split</button>
          <p role="status">{valid.length !== lines.length ? "Complete the account and amount for each split."
            : remaining > 0n ? `${displayAmount(remaining)} left to allocate.`
              : remaining < 0n ? `${displayAmount(remaining)} over the suspense amount.` : "The splits match the suspense amount."}</p>
        </div>
      </div>}
      {error && <p role="alert" className="error">{error}</p>}
      <div className="invoice-actions invoice-dialog-footer">
        <button type="button" className="secondary" disabled={busy !== null} onClick={onClose}>Cancel</button>
        <button type="button" className="primary" disabled={!ready || busy !== null} onClick={() => void save()}>
          {busy === "save" ? "Saving…" : "Save replacement splits"}</button>
      </div>
    </div>
  </InvoiceDialog>;
}
