import type { ReactNode } from "react";
import { debitIncreasesAccount, unitsToDecimal } from "./money";
import { TransactionLineQuestion, type DisplayLine, type DisplayTransaction } from "./TransactionDetailView";
import type { Account } from "./types";

export function formatRegisterDate(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return value;
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][Number(match[2]) - 1];
  return month ? `${match[3]} ${month} ${match[1]}` : value;
}

export function signedAccountMovement(amountUnits: string, account: Pick<Account, "type" | "scale" | "currencyCode">) {
  const movementUnits = BigInt(amountUnits) * (debitIncreasesAccount(account.type) ? 1n : -1n);
  const amount = unitsToDecimal(movementUnits.toString(), account.scale);
  return `${movementUnits > 0n ? "+" : ""}${amount} ${account.currencyCode}`;
}

export function movementEffectClass(amountUnits: string, accountType: Account["type"]) {
  const movementUnits = BigInt(amountUnits) * (debitIncreasesAccount(accountType) ? 1n : -1n);
  return movementUnits > 0n ? "increase-effect" : movementUnits < 0n ? "decrease-effect" : "";
}

function rowActivation(onActivate?: () => void) {
  return onActivate ? {
    tabIndex: 0,
    onClick: onActivate,
    onKeyDown: (event: React.KeyboardEvent<HTMLTableRowElement>) => {
      if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        onActivate();
      }
    },
  } : undefined;
}

export function LedgerTransactionRow({ date, dateControl, description, descriptionTitle, selection, descriptionDetails,
  accountAmount, accountAmountClass, splitAccounts, splitAccountsTitle, trailingCells, showAccountAmount = true,
  showOtherAccounts = true, expanded = false, journal = false, projected = false, overdue = false, onActivate }: {
  date: string; dateControl?: ReactNode; description: string; descriptionTitle?: string;
  selection?: ReactNode; descriptionDetails?: ReactNode; accountAmount?: ReactNode; accountAmountClass?: string;
  splitAccounts?: ReactNode; splitAccountsTitle?: string; trailingCells?: ReactNode; showAccountAmount?: boolean;
  showOtherAccounts?: boolean;
  expanded?: boolean; journal?: boolean; projected?: boolean; overdue?: boolean; onActivate?: () => void;
}) {
  return <tr className={`register-entry-row${onActivate ? " selectable" : ""}${expanded ? " expanded" : ""}${journal ? " register-journal-header" : ""}${projected ? " register-projected-row" : ""}`}
    {...rowActivation(onActivate)}>
    <td>{dateControl ?? formatRegisterDate(date)}</td>
    <td className="register-description"><div className="register-description-main">
      {selection}<strong title={descriptionTitle ?? description}>{description}</strong>
    </div>{descriptionDetails}</td>
    {showAccountAmount && <td className={`amount ${accountAmountClass ?? ""}`}>{accountAmount}</td>}
    {showOtherAccounts && <td />}
    <td className={journal ? undefined : "register-other-account-summary"} title={journal ? undefined : splitAccountsTitle}>
      {journal ? <span className={`register-transaction-label${projected && overdue ? " register-overdue-label" : ""}`}>
        {projected ? (overdue ? "Projected · Overdue" : "Projected") : "Transaction"}
      </span> : splitAccounts}
    </td>
    {trailingCells}
  </tr>;
}

export function LedgerPostingRow({ memo, accountName, accountTitle, amount, amountClass, isThisAccount, showAccountAmount = true,
  lineDetails, lineActions, trailingCells, projected = false, onActivate }: {
  memo?: string | null; accountName: string; accountTitle?: string; amount: ReactNode; amountClass?: string;
  isThisAccount: boolean; showAccountAmount?: boolean; lineDetails?: ReactNode; lineActions?: ReactNode;
  trailingCells?: ReactNode; projected?: boolean; onActivate?: () => void;
}) {
  return <tr className={`register-line-item-row${onActivate ? " selectable" : ""}${projected ? " register-projected-row" : ""}`}
    {...rowActivation(onActivate)}>
    <td /><td>{memo && <small>{memo}</small>}{lineDetails}</td>
    {showAccountAmount && <td className={`amount ${isThisAccount ? amountClass ?? "" : ""}`}>{isThisAccount && amount}</td>}
    <td className={`amount ${!isThisAccount ? amountClass ?? "" : ""}`}>{!isThisAccount && amount}</td>
    <td title={accountTitle ?? accountName}><strong>{accountName}</strong>{lineActions}</td>
    {trailingCells}
  </tr>;
}

export function GroupedLedgerTransaction({ transaction, account, accounts, expanded = true, projected = false, overdue = false,
  selection, descriptionDetails, lineDetails, lineActions }: {
  transaction: DisplayTransaction; account?: Account; accounts: Account[]; expanded?: boolean; projected?: boolean; overdue?: boolean;
  selection?: ReactNode; descriptionDetails?: ReactNode; lineDetails?: (line: DisplayLine) => ReactNode;
  lineActions?: (line: DisplayLine) => ReactNode;
}) {
  const accountLines = account ? transaction.lineItems.filter((line) => line.accountId === account.id) : [];
  const amount = accountLines.length
    ? accountLines.reduce((sum, line) => sum + BigInt(line.amountUnits), 0n).toString() : null;
  const splitAccounts = [...new Set(transaction.lineItems.filter((line) => line.accountId !== account?.id).map((line) => line.accountName))];
  return <>
    <LedgerTransactionRow date={transaction.date} description={transaction.description || "Untitled transaction"}
      selection={selection} descriptionDetails={descriptionDetails} expanded={expanded} journal={expanded}
      projected={projected} overdue={overdue} showAccountAmount={Boolean(account)}
      splitAccounts={splitAccounts.length > 1 ? "Split" : splitAccounts[0]}
      splitAccountsTitle={splitAccounts.join("\n") || undefined}
      accountAmount={account && amount != null ? signedAccountMovement(amount, account) : undefined}
      accountAmountClass={account && amount != null ? movementEffectClass(amount, account.type) : undefined} />
    {expanded && transaction.lineItems.map((line) => {
      const splitAccount = accounts.find(({ id }) => id === line.accountId);
      return <LedgerPostingRow key={line.id} memo={line.memo} accountName={line.accountName}
        isThisAccount={line.accountId === account?.id} showAccountAmount={Boolean(account)} projected={projected}
        amount={splitAccount ? signedAccountMovement(line.amountUnits, { ...line, type: splitAccount.type })
          : `${unitsToDecimal(line.amountUnits, line.scale)} ${line.currencyCode}`}
        amountClass={splitAccount && movementEffectClass(line.amountUnits, splitAccount.type)}
        lineDetails={!projected && <>{lineDetails?.(line)}<TransactionLineQuestion line={line} /></>}
        lineActions={!projected && lineActions?.(line)} />;
    })}
  </>;
}
