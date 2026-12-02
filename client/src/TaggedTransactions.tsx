import { useEffect, useState, type ReactNode } from "react";
import { api } from "./api";
import type { LedgerTag, TransactionDetail } from "./types";

type TaggedPage = { tag: LedgerTag; transactions: TransactionDetail[]; nextCursor: string | null };

export default function TaggedTransactions({ tagId, token, renderTransaction, onRecurrence }: {
  tagId: number; token: string; renderTransaction: (transaction: TransactionDetail) => ReactNode;
  onRecurrence: (tag: LedgerTag) => void;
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
    {page && (page.tag.key === "accounting.recurrence" || (page.tag.key === "label" && page.transactions.length > 0)) &&
      <div className="tagged-transactions-actions"><button type="button" className="secondary" onClick={() => onRecurrence(page.tag)}>
        {page.tag.key === "accounting.recurrence" ? "Edit recurrence" : "Set up recurrence"}
      </button></div>}
    {page?.transactions.map((transaction) => <article key={transaction.id}>{renderTransaction(transaction)}</article>)}
    {loading && <p role="status">Loading tagged transactions…</p>}
    {!loading && page?.transactions.length === 0 && <p className="muted">No transactions have this tag.</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {page?.nextCursor && <button type="button" className="secondary" disabled={loading}
      onClick={() => setCursor(page.nextCursor)}>More transactions</button>}
  </div>;
}
