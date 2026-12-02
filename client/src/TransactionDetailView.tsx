import type { ReactNode } from "react";
import { unitsToDecimal } from "./money";
import type { TransactionDetail } from "./types";

type DetailLine = TransactionDetail["lineItems"][number];
export type DisplayLine = Pick<DetailLine, "id" | "accountId" | "accountName" | "amountUnits" | "memo" | "scale" | "currencyCode">
  & Partial<Pick<DetailLine, "tags">>;
export type DisplayTransaction = Pick<TransactionDetail, "date" | "description">
  & Partial<Pick<TransactionDetail, "state" | "transactionAt" | "mergedTransactions">> & { lineItems: DisplayLine[] };

export default function TransactionDetailView({ transaction, projected = false, headerActions, headerContent, lineDetails, lineActions }: {
  transaction: DisplayTransaction; projected?: boolean; headerActions?: ReactNode; headerContent?: ReactNode;
  lineDetails?: (line: DisplayLine) => ReactNode; lineActions?: (line: DisplayLine) => ReactNode;
}) {
  return <div className={`transaction-detail${projected ? " transaction-projection" : ""}`}>
    <div className="detail-title"><div>
      <h3>{transaction.description || "Untitled transaction"}</h3>
      <p>{transaction.date}{projected ? " · Projected" : transaction.state ? ` · ${transaction.state}` : ""}</p>
      {!projected && transaction.transactionAt && <p>Source time (UTC): {transaction.transactionAt}</p>}
    </div>{!projected && headerActions}</div>
    {headerContent}
    {!projected && Boolean(transaction.mergedTransactions?.length) && <details className="transaction-merge-provenance">
      <summary>Merged transfer source{transaction.mergedTransactions?.length === 1 ? "" : "s"}</summary>
      {transaction.mergedTransactions?.map((merged) => <p key={merged.absorbedTransactionId}>
        Absorbed transaction #{merged.absorbedTransactionId} · original date {merged.originalDate}
        {merged.originalDescription ? ` · ${merged.originalDescription}` : ""}
        {merged.sourceSystem && merged.sourceId ? ` · ${merged.sourceSystem}:${merged.sourceId}` : ""}
      </p>)}
    </details>}
    {transaction.lineItems.map((line) => {
      const questionTags = projected ? [] : line.tags?.filter((tag) => tag.key.startsWith("accounting.question.")) ?? [];
      return <div className="detail-line" key={line.id}>
        <div><strong>{line.accountName}</strong><small>{line.memo}</small>
          {!projected && lineDetails?.(line)}
          {questionTags.length > 0 && <details className="transaction-line-question"><summary>Accounting question</summary>
            {questionTags.map((tag) => <small key={`${tag.key}:${tag.value}`}>
              {tag.key.replace("accounting.question.", "")}: {tag.value}</small>)}
          </details>}
        </div>
        <div><b>{unitsToDecimal(line.amountUnits, line.scale)} {line.currencyCode}</b>
          {!projected && lineActions?.(line)}</div>
      </div>;
    })}
  </div>;
}
