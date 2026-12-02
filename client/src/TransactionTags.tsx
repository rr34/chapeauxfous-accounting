import { useEffect, useState } from "react";
import { api } from "./api";
import type { LedgerTag, TransactionDetail, TransactionTagAssignment } from "./types";

export function tagName(tag: LedgerTag) {
  return tag.key === "label" ? tag.value : `${tag.key}: ${tag.value}`;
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

export function TransactionTags({ editor, lineItemId = null, token, onBrowse, matchedTagId }: {
  editor: ReturnType<typeof useTransactionTags>;
  lineItemId?: number | null;
  token: string;
  onBrowse: (tag: LedgerTag) => void;
  matchedTagId?: number | null;
}) {
  const tags = editor.assignments.filter((tag) => tag.lineItemId === lineItemId);
  const [open, setOpen] = useState(false);
  const [catalog, setCatalog] = useState<LedgerTag[]>([]);
  const [label, setLabel] = useState("");
  const [error, setError] = useState("");
  const scope = lineItemId == null ? "transaction" : "line";

  async function change(value: TagChange) {
    setError("");
    try {
      await editor.change(lineItemId, value);
      if (value.action === "add") { setOpen(false); setLabel(""); }
    } catch (nextError) { setError(nextError instanceof Error ? nextError.message : String(nextError)); }
  }

  async function openPicker() {
    setOpen(true);
    setError("");
    try { setCatalog((await api<{ tags: LedgerTag[] }>("/transaction-tags", {}, token)).tags); }
    catch (nextError) { setError(nextError instanceof Error ? nextError.message : String(nextError)); }
  }

  const choices = catalog.filter((tag) => !tags.some((assigned) => assigned.id === tag.id));
  return <div className="transaction-tags">
    {(lineItemId == null || tags.length > 0) && <small>{lineItemId == null ? "Tags" : "Line tags"}</small>}
    {tags.map((tag) => <span key={tag.id} className={`transaction-tag${tag.id === matchedTagId ? " matched" : ""}`}>
      <button type="button" onClick={() => onBrowse(tag)} aria-label={`Find transactions tagged ${tagName(tag)}`}>
        {tagName(tag)}
      </button>
      <button type="button" disabled={editor.busy} aria-label={`Remove ${tagName(tag)} from this ${scope}`}
        onClick={() => void change({ action: "remove", tagId: tag.id })}>×</button>
    </span>)}
    {open ? <>
      {choices.length > 0 && <select aria-label={`Add an existing tag to this ${scope}`} value="" disabled={editor.busy}
        onChange={(event) => { if (event.target.value) void change({ action: "add", tagId: Number(event.target.value) }); }}>
        <option value="">Choose existing tag…</option>
        {choices.map((tag) => <option key={tag.id} value={tag.id}>{tagName(tag)}</option>)}
      </select>}
      <input aria-label={`New ${scope} tag`} placeholder="New tag" value={label} maxLength={80} disabled={editor.busy}
        onChange={(event) => setLabel(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            if (label.trim()) void change({ action: "add", label });
          }
        }} />
      <button type="button" className="secondary" disabled={editor.busy || !label.trim()}
        onClick={() => void change({ action: "add", label })}>Add</button>
      <button type="button" className="link-button" onClick={() => { setOpen(false); setError(""); }}>Cancel</button>
    </> : <button type="button" className="link-button" aria-label={`Add tag to this ${scope}`}
      onClick={() => void openPicker()}>{lineItemId == null ? "Add tag" : "Tag line"}</button>}
    {error && <small className="error" role="alert">{error}</small>}
  </div>;
}
