import { useEffect, useState, type ReactNode } from "react";
import { api } from "./api";
import type { RecurrenceRequest } from "./RecurringTransactions";
import TransactionGroupView from "./TransactionGroupView";
import type { Account, LedgerTag, TransactionDetail, TransactionTagAssignment } from "./types";

const recurrenceKey = "accounting.recurrence";

export function tagName(tag: LedgerTag) {
  return tag.key === "label" || tag.key === recurrenceKey ? tag.value : `${tag.key}: ${tag.value}`;
}

type TaggedPage = { tag: LedgerTag; transactions: TransactionDetail[]; nextCursor: string | null };

export function TaggedTransactionGroup({ tagId, token, renderTransaction, onRecurrence, showAccountAmount }: {
  tagId: number; token: string; renderTransaction: (transaction: TransactionDetail) => ReactNode;
  onRecurrence: (tag: LedgerTag) => void; showAccountAmount: boolean;
}) {
  const [page, setPage] = useState<TaggedPage | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    const query = cursor == null ? "" : `?${new URLSearchParams({ cursor })}`;
    setLoading(true); setError("");
    void api<TaggedPage>(`/transaction-tags/${tagId}/transactions${query}`, { signal: controller.signal }, token)
      .then((result) => {
        if (controller.signal.aborted) return;
        setPage((previous) => ({
          ...result,
          transactions: cursor && previous
            ? [...previous.transactions, ...result.transactions.filter((row) => !previous.transactions.some(({ id }) => id === row.id))]
            : result.transactions,
        }));
      })
      .catch((error) => { if (!controller.signal.aborted) setError(error instanceof Error ? error.message : String(error)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [tagId, cursor, token]);

  return <div className="tagged-transactions">
    {page && (page.tag.key === recurrenceKey || (page.tag.key === "label" && page.transactions.length > 0)) &&
      <div className="tagged-transactions-actions"><button type="button" className="secondary" onClick={() => onRecurrence(page.tag)}>
        {page.tag.key === recurrenceKey ? "Edit recurrence" : "Set up recurrence"}
      </button></div>}
    <TransactionGroupView transactions={page?.transactions ?? []} transactionKey={(transaction) => transaction.id} showAccountAmount={showAccountAmount}
      renderTransaction={renderTransaction} loadingMessage={loading ? "Loading tagged transactions…" : undefined}
      emptyMessage="No transactions have this tag." error={error} />
    {page?.nextCursor && <button type="button" className="secondary" disabled={loading}
      onClick={() => setCursor(page.nextCursor)}>More transactions</button>}
  </div>;
}

type TagChange = { action: "add"; label: string } | { action: "add" | "remove"; tagId: number };

export function useTransactionTags(transaction: TransactionDetail | null, token: string, onChanged?: () => void) {
  const [assignments, setAssignments] = useState(transaction?.tagAssignments);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setAssignments(transaction?.tagAssignments); }, [transaction]);

  async function change(lineItemId: number | null, change: TagChange) {
    if (!transaction) return;
    setBusy(true);
    try {
      const result = await api<{ tagAssignments: TransactionTagAssignment[] }>(`/transactions/${transaction.id}/tags`, {
        method: "PATCH", body: JSON.stringify({ ...change, lineItemId }),
      }, token);
      setAssignments(result.tagAssignments);
      onChanged?.();
    } finally { setBusy(false); }
  }

  return { assignments: assignments ?? [], busy, change };
}

export function TransactionTags({ editor, lineItemId = null, token, onBrowse, matchedTagId, transaction, onRecurrence }: {
  editor: ReturnType<typeof useTransactionTags>;
  lineItemId?: number | null;
  token: string;
  onBrowse: (tag: LedgerTag) => void;
  matchedTagId?: number | null;
  transaction?: TransactionDetail;
  onRecurrence?: (request: RecurrenceRequest) => void;
}) {
  return <TagPicker tags={editor.assignments.filter((tag) => tag.lineItemId === lineItemId)} busy={editor.busy}
    scope={lineItemId == null ? "transaction" : "line"} token={token} onBrowse={onBrowse}
    matchedTagId={matchedTagId} transaction={transaction} onRecurrence={onRecurrence}
    onChange={(change) => editor.change(lineItemId, change)} />;
}

export function AccountTags({ account, token, onBrowse, onChanged }: {
  account: Account; token: string; onBrowse: (tag: LedgerTag) => void;
  onChanged: (accountId: number, tags: LedgerTag[]) => void;
}) {
  const [busy, setBusy] = useState(false);
  async function save(change: TagChange) {
    setBusy(true);
    try {
      const { tags } = await api<{ tags: LedgerTag[] }>(`/accounts/${account.id}/tags`, {
        method: "PATCH", body: JSON.stringify(change),
      }, token);
      onChanged(account.id, tags);
    } finally { setBusy(false); }
  }
  return <TagPicker tags={account.tags ?? []} busy={busy} scope="account" token={token} onBrowse={onBrowse} onChange={save} />;
}

function TagPicker({ tags, busy, scope, token, onBrowse, onChange, matchedTagId, transaction, onRecurrence }: {
  tags: LedgerTag[]; busy: boolean; scope: "transaction" | "line" | "account"; token: string;
  onBrowse: (tag: LedgerTag) => void; onChange: (change: TagChange) => Promise<void>;
  matchedTagId?: number | null; transaction?: TransactionDetail; onRecurrence?: (request: RecurrenceRequest) => void;
}) {
  const [open, setOpen] = useState(false);
  const [catalog, setCatalog] = useState<LedgerTag[]>([]);
  const [label, setLabel] = useState("");
  const [error, setError] = useState("");

  async function change(value: TagChange) {
    setError("");
    try {
      await onChange(value);
      if (value.action === "add") { setOpen(false); setLabel(""); }
    } catch (nextError) { setError(nextError instanceof Error ? nextError.message : String(nextError)); }
  }

  async function openPicker() {
    setOpen(true);
    setError("");
    try { setCatalog((await api<{ tags: LedgerTag[] }>("/transaction-tags", {}, token)).tags); }
    catch (nextError) { setError(nextError instanceof Error ? nextError.message : String(nextError)); }
  }

  const recurrenceEnabled = scope === "transaction" && transaction?.state === "posted" && onRecurrence != null;
  const choices = catalog.filter((tag) => tag.key !== recurrenceKey && !tags.some((assigned) => assigned.id === tag.id));
  const hasSeries = tags.some((tag) => tag.key === recurrenceKey);
  const series = recurrenceEnabled && !hasSeries ? catalog.filter((tag) => tag.key === recurrenceKey) : [];
  function startRecurrence(request: RecurrenceRequest) {
    setOpen(false); setLabel(""); onRecurrence?.(request);
  }
  return <div className="transaction-tags">
    {(scope !== "line" || tags.length > 0) && <small>{scope === "line" ? "Line tags" : scope === "account" ? "Account tags" : "Tags"}</small>}
    {tags.map((tag) => <span key={tag.id} className={`transaction-tag${tag.id === matchedTagId ? " matched" : ""}`}>
      <button type="button" onClick={() => onBrowse(tag)} aria-label={`Find ${scope === "account" ? "accounts" : "transactions"} tagged ${tagName(tag)}`}>
        {tagName(tag)}{tag.key === recurrenceKey && <small> · Recurring series</small>}
      </button>
      {tag.key === recurrenceKey ? onRecurrence && <button type="button" onClick={() => startRecurrence({ tagId: tag.id })}
        aria-label={`Edit recurrence ${tagName(tag)}`}>Edit</button> :
        <button type="button" disabled={busy} aria-label={`Remove ${tagName(tag)} from this ${scope}`}
          onClick={() => void change({ action: "remove", tagId: tag.id })}>×</button>}
    </span>)}
    {open ? <>
      {choices.length > 0 && <select aria-label={`Add an existing tag to this ${scope}`} value="" disabled={busy}
        onChange={(event) => { if (event.target.value) void change({ action: "add", tagId: Number(event.target.value) }); }}>
        <option value="">Choose existing tag…</option>
        {choices.map((tag) => <option key={tag.id} value={tag.id}>{tagName(tag)}</option>)}
      </select>}
      {series.length > 0 && transaction && <select aria-label="Add to recurring series" value=""
        onChange={(event) => { if (event.target.value) startRecurrence({ tagId: Number(event.target.value), transaction }); }}>
        <option value="">Choose recurring series…</option>
        {series.map((tag) => <option key={tag.id} value={tag.id}>{tagName(tag)}</option>)}
      </select>}
      <input aria-label={`New ${scope} tag`} placeholder="New tag" value={label} maxLength={80} disabled={busy}
        onChange={(event) => setLabel(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            if (label.trim()) void change({ action: "add", label });
          }
        }} />
      <button type="button" className="secondary" disabled={busy || !label.trim()}
        onClick={() => void change({ action: "add", label })}>Add</button>
      {recurrenceEnabled && !hasSeries && transaction && <button type="button" className="secondary"
        disabled={busy || !label.trim()}
        onClick={() => startRecurrence({ transaction, label: label.trim() })}>Set up recurrence</button>}
      <button type="button" className="link-button" onClick={() => { setOpen(false); setError(""); }}>Cancel</button>
    </> : <button type="button" className="link-button" aria-label={`Add tag to this ${scope}`}
      onClick={() => void openPicker()}>{scope === "line" ? "Tag line" : "Add tag"}</button>}
    {error && <small className="error" role="alert">{error}</small>}
  </div>;
}
