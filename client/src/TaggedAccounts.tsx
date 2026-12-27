import { accountFullNames } from "./account-names";
import { debitIncreasesAccount, unitsToGroupedDecimal } from "./money";
import type { Account } from "./types";

export default function TaggedAccounts({ accounts, tagId, onSelect }: {
  accounts: Account[]; tagId: number; onSelect: (account: Account) => void;
}) {
  const names = accountFullNames(accounts);
  const tagged = accounts.filter((account) => account.tags?.some((tag) => tag.id === tagId))
    .sort((left, right) => (names.get(left.id) ?? left.name).localeCompare(names.get(right.id) ?? right.name));
  if (!tagged.length) return <p className="muted">No accounts have this tag.</p>;

  const totals = new Map<number, { code: string; scale: number; balance: bigint }>();
  const rows = tagged.map((account) => {
    const balance = BigInt(account.balanceUnits) * (debitIncreasesAccount(account.type) ? 1n : -1n);
    const previous = totals.get(account.currencyId)?.balance ?? 0n;
    totals.set(account.currencyId, { code: account.currencyCode, scale: account.scale, balance: previous + balance });
    return { account, balance };
  });
  return <div className="register-table-wrap">
    <table className="register-table tagged-accounts-table">
      <thead><tr><th scope="col">Account</th><th scope="col" className="amount">Balance</th></tr></thead>
      <tbody>{rows.map(({ account, balance }) => <tr key={account.id}>
        <td><button type="button" className="link-button" onClick={() => onSelect(account)}>
          {names.get(account.id) ?? account.name}
        </button>{account.archivedAt && <small>Archived</small>}</td>
        <td className="amount">{unitsToGroupedDecimal(balance.toString(), account.scale)} {account.currencyCode}</td>
      </tr>)}</tbody>
      <tfoot>{[...totals].map(([currencyId, total]) => <tr key={currencyId}>
        <td><strong>Net balance · {total.code}</strong></td>
        <td className="amount balance">{unitsToGroupedDecimal(total.balance.toString(), total.scale)} {total.code}</td>
      </tr>)}</tfoot>
    </table>
  </div>;
}
