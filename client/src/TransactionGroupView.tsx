import { Fragment, type Key, type ReactNode } from "react";

export default function TransactionGroupView<Transaction>({ transactions, transactionKey, renderTransaction,
  loadingMessage, emptyMessage, error, showAccountAmount = false }: {
  transactions: readonly Transaction[];
  transactionKey: (transaction: Transaction) => Key;
  renderTransaction: (transaction: Transaction) => ReactNode;
  loadingMessage?: string;
  emptyMessage?: string;
  error?: string;
  showAccountAmount?: boolean;
}) {
  return <div className="transaction-group">
    {transactions.length > 0 && <div className="register-table-wrap">
      <table className="register-table transaction-group-table" aria-label="Transactions">
        <thead><tr><th scope="col">Date</th><th scope="col">Description</th>
          {showAccountAmount && <th scope="col">This account</th>}
          <th scope="col" className="group-amount-heading">{showAccountAmount ? "Other accounts" : "Amount"}</th>
          <th scope="col">Split account(s)</th>
        </tr></thead>
        <tbody>{transactions.map((transaction) =>
          <Fragment key={transactionKey(transaction)}>{renderTransaction(transaction)}</Fragment>)}</tbody>
      </table>
    </div>}
    {loadingMessage && <p role="status">{loadingMessage}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {!loadingMessage && !error && transactions.length === 0 && emptyMessage && <p className="muted">{emptyMessage}</p>}
  </div>;
}
