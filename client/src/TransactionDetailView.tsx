import type { ReactNode } from "react";
import { unitsToDecimal } from "./money";
import type { TransactionDetail } from "./types";

type DetailLine = TransactionDetail["lineItems"][number];
export type DisplayLine = Pick<DetailLine, "id" | "accountId" | "accountName" | "amountUnits" | "memo" | "scale" | "currencyCode">
  & Partial<Pick<DetailLine, "tags">>;
export type DisplayTransaction = Pick<TransactionDetail, "date" | "description">
  & Partial<Pick<TransactionDetail, "state" | "transactionAt" | "mergedTransactions">> & { lineItems: DisplayLine[] };

export function TransactionLineQuestion({ line }: { line: DisplayLine }) {
  const questionTags = line.tags?.filter((tag) => tag.key.startsWith("accounting.question.")) ?? [];
  if (questionTags.length === 0) return null;
  return <details className="transaction-line-question"><summary>Accounting question</summary>
    {questionTags.map((tag) => <small key={`${tag.key}:${tag.value}`}>
      {tag.key.replace("accounting.question.", "")}: {tag.value}</small>)}
  </details>;
}

export default function TransactionDetailView({ transaction, headerActions, headerContent, lineDetails, lineActions }: {
  transaction: DisplayTransaction; headerActions?: ReactNode; headerContent?: ReactNode;
  lineDetails?: (line: DisplayLine) => ReactNode; lineActions?: (line: DisplayLine) => ReactNode;
}) {
  return <div className="transaction-detail">
    <div className="detail-title"><div>
      <h3>{transaction.description || "Untitled transaction"}</h3>
      <p>{transaction.date}{transaction.state ? ` · ${transaction.state}` : ""}</p>
      {transaction.transactionAt && <p>Source time (UTC): {transaction.transactionAt}</p>}
    </div>{headerActions}</div>
    {headerContent}
    {Boolean(transaction.mergedTransactions?.length) && <details className="transaction-merge-provenance">
      <summary>Merged transfer source{transaction.mergedTransactions?.length === 1 ? "" : "s"}</summary>
      {transaction.mergedTransactions?.map((merged) => <p key={merged.absorbedTransactionId}>
        Absorbed transaction #{merged.absorbedTransactionId} · original date {merged.originalDate}
        {merged.originalDescription ? ` · ${merged.originalDescription}` : ""}
        {merged.sourceSystem && merged.sourceId ? ` · ${merged.sourceSystem}:${merged.sourceId}` : ""}
      </p>)}
    </details>}
    {transaction.lineItems.map((line) => <div className="detail-line" key={line.id}>
        <div><strong>{line.accountName}</strong><small>{line.memo}</small>
          {lineDetails?.(line)}
          <TransactionLineQuestion line={line} />
        </div>
        <div><b>{unitsToDecimal(line.amountUnits, line.scale)} {line.currencyCode}</b>
          {lineActions?.(line)}</div>
      </div>)}
  </div>;
}
