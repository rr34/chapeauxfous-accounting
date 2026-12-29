import { Fragment, type Key, type ReactNode } from "react";
import { postingSideLabels, postingSides } from "./LedgerTransactionRows";
import type { Account } from "./types";

export default function TransactionGroupView<Transaction>({ transactions, transactionKey, renderTransaction,
  loadingMessage, emptyMessage, error, showAccountAmount = false, columnAccountType, descriptionHeaderControl, dateSort, divider, forecast = false }: {
  transactions: readonly Transaction[];
  transactionKey: (transaction: Transaction) => Key;
  renderTransaction: (transaction: Transaction) => ReactNode;
  loadingMessage?: string;
  emptyMessage?: string;
  error?: string;
  showAccountAmount?: boolean;
  columnAccountType?: Account["type"];
  descriptionHeaderControl?: ReactNode;
  dateSort?: { direction: "asc" | "desc"; onToggle: () => void };
  divider?: { index: number; label: string };
  forecast?: boolean;
}) {
  const columnCount = forecast ? (showAccountAmount ? 6 : 3) : 5;
  const dividerRow = divider && <tr className="transaction-group-divider">
    <td colSpan={columnCount}><div>{divider.label}</div></td>
  </tr>;
  return <div className="transaction-group">
    {transactions.length > 0 && <div className="register-table-wrap">
      <table className="register-table transaction-group-table" aria-label="Transactions">
        <thead><tr>{dateSort
          ? <th scope="col" className="group-date-sort" aria-sort={dateSort.direction === "asc" ? "ascending" : "descending"}>
            <button type="button" className="register-sort-button" onClick={dateSort.onToggle}
              title={dateSort.direction === "asc" ? "Show latest dates first" : "Show earliest dates first"}>
              <span>Date</span><span aria-hidden="true" className="register-sort-indicator active">
                {dateSort.direction === "asc" ? "↑" : "↓"}
              </span>
            </button>
          </th> : <th scope="col">Date</th>}<th scope="col">
          <div className="transaction-group-description-heading">{descriptionHeaderControl}Description</div>
        </th>
          {(!forecast || showAccountAmount) && postingSides(columnAccountType).map((side) =>
            <th scope="col" key={side} className="group-amount-heading">{postingSideLabels[side]}</th>)}
          <th scope="col">{forecast ? "Status" : "Split account(s)"}</th>
          {forecast && showAccountAmount && <th scope="col" className="group-amount-heading">Projected running balance</th>}
        </tr></thead>
        <tbody>{transactions.map((transaction, index) => <Fragment key={transactionKey(transaction)}>
          {divider?.index === index && dividerRow}{renderTransaction(transaction)}
        </Fragment>)}
          {divider?.index === transactions.length && dividerRow}
        </tbody>
      </table>
    </div>}
    {loadingMessage && <p role="status">{loadingMessage}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {!loadingMessage && !error && transactions.length === 0 && emptyMessage && <p className="muted">{emptyMessage}</p>}
  </div>;
}
