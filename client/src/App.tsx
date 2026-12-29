import { valueExchangePostings } from "../../shared/exchange-postings.mjs";
import { FormEvent, Fragment, type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import { api, ApiError, downloadEvidenceFile, mcpEndpointUrl } from "./api";
import { debitIncreasesAccount, decimalToUnits, formatExchangeRate, normalizeDecimalInput, referenceAmount,
  roundedQuotient, signedRoundedQuotient, unitsToDecimal, unitsToGroupedDecimal } from "./money";
import { descriptionFamily } from "./description-family";
import { findSelectedSuspenseTransferPairs, findUnambiguousSuspenseTransferPairs, reviewSelectedSuspenseTransfer,
  SUSPENSE_TRANSFER_MAX_DATE_GAP_DAYS, type SuspenseTransferSelection } from "./suspense-transfer-pairs";
import { knownBalanceOrderForSameDate, sameDateChronologicalOrder } from "./register-row-order";
import StatementWorkspace from "./StatementWorkspace";
import InvoiceWorkspace from "./InvoiceWorkspace";
import ExchangeRatesWorkspace from "./ExchangeRatesWorkspace";
import LedgerInvoicePaymentPicker, { isInvoiceDeposit } from "./LedgerInvoicePaymentPicker";
import type { InvoicePaymentCredit, InvoicePaymentReturn, InvoicePaymentTarget } from "./InvoicePaymentForm";
import AccountCombobox from "./AccountCombobox";
import { accountFullNames } from "./account-names";
import { AccountTags, TaggedTransactionGroup, tagName, TransactionTags, useTransactionTags } from "./TransactionTags";
import TaggedAccounts from "./TaggedAccounts";
import TransactionDetailView, { type DisplayLine } from "./TransactionDetailView";
import { formatRegisterDate, GroupedLedgerTransaction, LedgerPostingRow, LedgerTransactionRow,
  movementEffectClass, signedAccountMovement } from "./LedgerTransactionRows";
import { LookAhead, RecurrenceSetup, type RecurrenceRequest } from "./RecurringTransactions";
import PastSplitReview from "./PastSplitReview";
import type {
  Account, AccountLedgerEntry, ApiTokenCredential, BalanceAssertion, CreatedApiToken, Currency,
  CanonicalImportRecord, CurrencyType, EvidenceFile, LedgerInvoiceLink, LedgerTag, TransactionDetail, TransactionImportException,
  TransactionImportJob, TransactionImportReview, User,
} from "./types";

const tokenKey = "cf-accounting-token";
type WorkspaceView = "chart" | "account" | "activity" | "statements" | "misfits" | "invoices" | "exchange-rates";
const workspaceHashes: Partial<Record<WorkspaceView, string>> = {
  misfits: "#import-misfits", invoices: "#invoices", "exchange-rates": "#exchange-rates",
};

function linkedWorkspaceFromHash(hash: string): WorkspaceView | undefined {
  if (hash === workspaceHashes.misfits) return "misfits";
  if (hash.split("?")[0] === workspaceHashes.invoices) return "invoices";
  if (hash === workspaceHashes["exchange-rates"]) return "exchange-rates";
}

const recentAccountsKey = (personId: number) => `cf-accounting-recent-accounts-${personId}`;
const today = () => new Date().toISOString().slice(0, 10);
const currencyLabel = (currency: Currency) => currency.displayName === currency.code
  ? currency.code
  : `${currency.code} — ${currency.displayName}`;

function CurrencyOptions({ currencies, accounts, valueBy = "id" }: {
  currencies: Currency[]; accounts: Account[]; valueBy?: "id" | "code";
}) {
  const usedCurrencyIds = new Set(accounts.map((account) => account.currencyId));
  const inUse = currencies.filter((currency) => usedCurrencyIds.has(currency.id));
  const other = currencies.filter((currency) => !usedCurrencyIds.has(currency.id));
  const options = (items: Currency[]) => items.map((currency) =>
    <option key={currency.id} value={valueBy === "code" ? currency.code : currency.id}>{currencyLabel(currency)}</option>);
  return <>{inUse.length > 0 && <optgroup label="In use">{options(inUse)}</optgroup>}
    {other.length > 0 && <optgroup label="Other currencies">{options(other)}</optgroup>}</>;
}

function errorMessage(error: unknown) {
  if (error instanceof ApiError || error instanceof Error) return error.message;
  return "Something went wrong.";
}

type AuthProps = { onAuthenticated: (token: string, user: User) => void };

type AccountTreeBalance = { currencyId: number; currencyCode: string; scale: number; units: string };
type AccountTreeNode = Account & { children: AccountTreeNode[]; subtreeBalances: AccountTreeBalance[] };
type TransactionDeletionPreview = {
  deletionPlanId: string;
  previewDigest: string;
  summary: {
    scope: "all" | "selected";
    transactionCount: number;
    lineItemCount: number;
    exchangeRateCount: number;
    tagAssignmentCount: number;
    affectedAccountCount: number;
    deleteAccounts: boolean;
    accountCount: number;
    balanceAssertionCount: number;
    deleteImportHistory: boolean;
    importJobCount: number;
    importItemCount: number;
    importRequestCount: number;
    dateRange: { first: string | null; last: string | null };
  };
};
type DataSummary = {
  accountCount: number;
  invoiceCount: number;
  transactionCount: number;
  lineItemCount: number;
  assertionCount: number;
  customCurrencyCount: number;
  tagCount: number;
  exchangeRateCount: number;
  importJobCount: number;
  importItemCount: number;
  apiTokenCount: number;
  savedPlanCount: number;
};
type AccountDeletionPreview = {
  deletionPlanId: string;
  previewDigest: string;
  summary: { accountId: number; accountName: string };
};
type AccountReconciliationResult = {
  balanceDate: string;
  totalLineCount: number;
  newlyReconciledLineCount: number;
  alreadyReconciledLineCount: number;
};
type ImportRestartPreview = {
  restartPlanId: string;
  previewDigest: string;
  summary: {
    importJobId: string;
    sourceSystem: string;
    sourceFileName: string | null;
    importItemCount: number;
    createdTransactionCount: number;
    preservedReusedTransactionCount: number;
    lineItemCount: number;
    exchangeRateCount: number;
    tagAssignmentCount: number;
  };
};
type UserDeletionPreview = {
  deletionPlanId: string;
  previewDigest: string;
  confirmationText: string;
  summary: {
    name: string;
    email: string;
    accountCount: number;
    invoiceCount: number;
    evidenceFileCount: number;
    transactionCount: number;
    lineItemCount: number;
    assertionCount: number;
    customCurrencyCount: number;
    importJobCount: number;
    apiTokenCount: number;
    rateSourceCount: number;
  };
};

function buildAccountTree(accounts: Account[]): AccountTreeNode[] {
  const accountIds = new Set(accounts.map((account) => account.id));
  const childrenByParentId = new Map<number | null, Account[]>();
  const compareByName = (left: Account, right: Account) => left.name.localeCompare(right.name);

  for (const account of accounts) {
    const parentId = account.parentAccountId != null && accountIds.has(account.parentAccountId)
      ? account.parentAccountId
      : null;
    const siblings = childrenByParentId.get(parentId) ?? [];
    siblings.push(account);
    childrenByParentId.set(parentId, siblings);
  }

  const addChildren = (account: Account, ancestors: Set<number>): AccountTreeNode => {
    const nextAncestors = new Set(ancestors).add(account.id);
    const children = (childrenByParentId.get(account.id) ?? [])
      .filter((child) => !nextAncestors.has(child.id))
      .map((child) => addChildren(child, nextAncestors));
    const balancesByCurrency = new Map<number, AccountTreeBalance>();
    balancesByCurrency.set(account.currencyId, {
      currencyId: account.currencyId,
      currencyCode: account.currencyCode,
      scale: account.scale,
      units: account.balanceUnits,
    });
    for (const child of children) {
      for (const balance of child.subtreeBalances) {
        const current = balancesByCurrency.get(balance.currencyId);
        balancesByCurrency.set(balance.currencyId, current
          ? { ...current, units: (BigInt(current.units) + BigInt(balance.units)).toString() }
          : balance);
      }
    }
    return {
      ...account,
      children: children.sort(compareByName),
      subtreeBalances: [...balancesByCurrency.values()],
    };
  };

  return (childrenByParentId.get(null) ?? [])
    .sort(compareByName)
    .map((account) => addChildren(account, new Set()));
}

function ParentAccountPicker({ accounts, value, onChange, unavailableIds = new Set<number>() }: {
  accounts: Account[]; value: string; onChange: (value: string) => void; unavailableIds?: Set<number>;
}) {
  const fieldRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const names = useMemo(() => accountFullNames(accounts), [accounts]);
  const rows = useMemo(() => {
    const ordered: Array<{ account: Account; depth: number }> = [];
    const visit = (nodes: AccountTreeNode[], depth: number) => {
      for (const node of nodes) {
        ordered.push({ account: node, depth });
        visit(node.children, depth + 1);
      }
    };
    visit(buildAccountTree(accounts), 0);
    return ordered;
  }, [accounts]);
  const selected = accounts.find((account) => String(account.id) === value);
  const normalizedQuery = query.trim().toLocaleLowerCase("en-US");
  const visibleRows = rows.filter(({ account }) => !unavailableIds.has(account.id)
    && (!normalizedQuery || (!account.archivedAt &&
      `${names.get(account.id)} ${names.get(account.id)?.replaceAll(":", " ")} ${account.currencyCode}`
        .toLocaleLowerCase("en-US").includes(normalizedQuery))));

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      if (!fieldRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [open]);

  function choose(nextValue: string) {
    onChange(nextValue);
    setOpen(false);
    setQuery("");
    triggerRef.current?.focus();
  }

  return <div className="parent-account-field" ref={fieldRef} onKeyDown={(event) => {
    if (event.key === "Escape" && open) {
      event.stopPropagation();
      setOpen(false);
      triggerRef.current?.focus();
    }
  }}>
    <span>Parent account</span>
    <button type="button" className="parent-account-trigger" ref={triggerRef}
      aria-label={`Parent account: ${selected ? names.get(selected.id) : "No parent"}`}
      aria-expanded={open} onClick={() => setOpen((current) => !current)}>
      <span>{selected ? names.get(selected.id)?.replaceAll(":", " › ") : "No parent"}</span><span aria-hidden="true">▾</span>
    </button>
    {open && <div className="parent-account-menu">
      <input autoFocus aria-label="Find parent account" autoComplete="off" placeholder="Search account or path…"
        value={query} onChange={(event) => setQuery(event.target.value)} />
      <div className="parent-account-options">
        <button type="button" className={value === "" ? "selected" : ""}
          onClick={() => choose("")}>No parent <small>Top-level account</small></button>
        {visibleRows.map(({ account, depth }) => <button type="button" key={account.id}
          className={`${value === String(account.id) ? "selected" : ""} ${depth === 0 ? "root" : ""}`}
          style={normalizedQuery ? undefined : { paddingInlineStart: `${0.7 + depth * 1.1}rem` }}
          disabled={Boolean(account.archivedAt)} onClick={() => choose(String(account.id))}>
          <span>{normalizedQuery ? names.get(account.id)?.replaceAll(":", " › ") : account.name}</span>
          <small>{account.archivedAt ? "Archived" : account.currencyCode}</small>
        </button>)}
        {normalizedQuery && visibleRows.length === 0 && <p>No accounts match “{query}”.</p>}
      </div>
    </div>}
  </div>;
}

function AccountTree({ accounts, selectedAccountId, query, onSelect, onEdit }: {
  accounts: Account[]; selectedAccountId: number | null;
  query: string;
  onSelect: (account: Account) => void; onEdit: (account: Account) => void;
}) {
  const [expandedAccountIds, setExpandedAccountIds] = useState<Set<number>>(() => new Set());
  const tree = useMemo(() => buildAccountTree(accounts), [accounts]);
  const normalizedQuery = query.trim().toLocaleLowerCase("en-US");
  const fullNames = useMemo(() => accountFullNames(accounts), [accounts]);
  const visibleTree = useMemo(() => {
    if (!normalizedQuery) return tree;
    const filterNode = (node: AccountTreeNode): AccountTreeNode | null => {
      const children = node.children.map(filterNode).filter((child): child is AccountTreeNode => child != null);
      const searchable = [fullNames.get(node.id), fullNames.get(node.id)?.replaceAll(":", " "), node.name, node.description,
        node.type, node.currencyCode, node.suspense ? "suspense" : null, node.placeholder ? "placeholder" : null]
        .filter((value): value is string => Boolean(value)).join(" ").toLocaleLowerCase("en-US");
      return searchable.includes(normalizedQuery) || children.length > 0 ? { ...node, children } : null;
    };
    return tree.map(filterNode).filter((node): node is AccountTreeNode => node != null);
  }, [fullNames, normalizedQuery, tree]);

  function toggleExpanded(accountId: number) {
    setExpandedAccountIds((current) => {
      const next = new Set(current);
      if (next.has(accountId)) next.delete(accountId);
      else next.add(accountId);
      return next;
    });
  }

  function renderNode(node: AccountTreeNode, depth: number) {
    const hasChildren = node.children.length > 0;
    const isExpanded = hasChildren && (Boolean(normalizedQuery) || expandedAccountIds.has(node.id));
    return <div className="account-tree-item" key={node.id}>
      <div className="account-tree-row" style={{ paddingInlineStart: `${depth * 0.9}rem` }}>
        {hasChildren
          ? <button type="button" className="account-disclosure" aria-expanded={isExpanded}
              aria-label={`${isExpanded ? "Collapse" : "Expand"} ${node.name}`}
              onClick={() => toggleExpanded(node.id)}><span aria-hidden="true">›</span></button>
          : <span className="account-disclosure-spacer" />}
        <button type="button" className={`account-row ${selectedAccountId === node.id ? "selected" : ""}`}
          aria-label={`View ${node.name} ledger`} onClick={() => onSelect(node)}>
          <div><strong>{node.name}</strong><span>{node.type} · {node.currencyCode}{node.placeholder ? " · placeholder" : ""}{node.suspense ? " · suspense" : ""}</span>
            {node.description && <small>{node.description}</small>}</div>
          <div className="account-balances">{node.subtreeBalances.map((balance) => <b key={balance.currencyId}>
            {unitsToGroupedDecimal(balance.units, balance.scale)}
            {node.subtreeBalances.length > 1 && <em>{balance.currencyCode}</em>}
          </b>)}</div>
          <time className="account-reconciled-date" dateTime={node.latestReconciledDate ?? undefined}
            title={node.latestReconciledDate
              ? `Reconciled through ${formatRegisterDate(node.latestReconciledDate)}`
              : "Not yet reconciled"}>
            {node.latestReconciledDate ? formatRegisterDate(node.latestReconciledDate) : "—"}
          </time>
        </button>
        <button type="button" className="account-edit-button" aria-label={`Edit account ${node.name}`}
          onClick={() => onEdit(node)}>✎</button>
      </div>
      {isExpanded && <div role="group" aria-label={`${node.name} subaccounts`}>
        {node.children.map((child) => renderNode(child, depth + 1))}
      </div>}
    </div>;
  }

  return <div className="account-list">
    <div className="account-list-heading" aria-hidden="true">
      <span>Account</span><span>Balance</span><span>Last reconciled</span>
    </div>
    {visibleTree.map((node) => renderNode(node, 0))}
    {normalizedQuery && visibleTree.length === 0 && <p className="account-filter-empty">
      No accounts match “{query.trim()}”.
    </p>}
  </div>;
}

function AuthScreen({ onAuthenticated }: AuthProps) {
  const [registering, setRegistering] = useState(false);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setError("");
    try {
      const result = registering
        ? await api<{ token: string; user: User }>("/auth/register", {
            method: "POST", body: JSON.stringify({ name, email, password }),
          })
        : await api<{ token: string; user: User }>("/auth/login", {
            method: "POST", body: JSON.stringify({ email, password }),
          });
      onAuthenticated(result.token, result.user);
    } catch (nextError) { setError(errorMessage(nextError)); }
    finally { setBusy(false); }
  }

  return <main className="auth-page">
    <section className="auth-card">
      <p className="eyebrow">Time v3 Tech</p>
      <h1>Accounting, connected.</h1>
      <p className="muted">A strict double-entry ledger with flexible tags and an AI-ready accounting service.</p>
      <form onSubmit={submit}>
        {registering && <label>Name<input value={name} onChange={(event) => setName(event.target.value)} autoComplete="name" /></label>}
        <label>Email<input type="email" value={email} onChange={(event) => setEmail(event.target.value)} autoComplete="email" /></label>
        <label>Password<input type="password" value={password} onChange={(event) => setPassword(event.target.value)}
          minLength={registering ? 4 : undefined} maxLength={4096}
          autoComplete={registering ? "new-password" : "current-password"} /></label>
        {error && <p className="error">{error}</p>}
        <button className="primary" disabled={busy}>{busy ? "Working…" : registering ? "Create ledger" : "Sign in"}</button>
      </form>
      <button className="link-button" onClick={() => setRegistering(!registering)}>
        {registering ? "Already have an account? Sign in" : "New here? Create an account"}
      </button>
    </section>
  </main>;
}

function AccountEditDialog({ account, accounts, currencies, token, onClose, onChanged, onBrowseAccountTag, onAccountTagsChanged }: {
  account: Account; accounts: Account[]; currencies: Currency[]; token: string;
  onClose: () => void; onChanged: () => Promise<void>;
  onBrowseAccountTag?: (tag: LedgerTag) => void; onAccountTagsChanged?: (accountId: number, tags: LedgerTag[]) => void;
}) {
  const [name, setName] = useState(account.name);
  const [description, setDescription] = useState(account.description ?? "");
  const [placeholder, setPlaceholder] = useState(account.placeholder);
  const [type, setType] = useState<Account["type"]>(account.type);
  const [suspense, setSuspense] = useState(account.suspense);
  const [currencyId, setCurrencyId] = useState(account.currencyId);
  const [parentAccountId, setParentAccountId] = useState(account.parentAccountId == null ? "" : String(account.parentAccountId));
  const [error, setError] = useState("");
  const [busyAction, setBusyAction] = useState<"save" | "preview-delete" | "delete" | "">("");
  const [deletePreview, setDeletePreview] = useState<AccountDeletionPreview | null>(null);
  const [deleteConfirmation, setDeleteConfirmation] = useState("");
  const unavailableParentIds = useMemo(() => {
    const ids = new Set([account.id]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const candidate of accounts) {
        if (candidate.parentAccountId != null && ids.has(candidate.parentAccountId) && !ids.has(candidate.id)) {
          ids.add(candidate.id); changed = true;
        }
      }
    }
    return ids;
  }, [account.id, accounts]);

  async function save(event: FormEvent) {
    event.preventDefault(); setBusyAction("save"); setError("");
    try {
      await api(`/accounts/${account.id}`, { method: "PATCH", body: JSON.stringify({
        name,
        description,
        placeholder,
        suspense,
        type,
        currencyId,
        parentAccountId: parentAccountId ? Number(parentAccountId) : null,
      }) }, token);
      await onChanged(); onClose();
    } catch (nextError) { setError(errorMessage(nextError)); }
    finally { setBusyAction(""); }
  }

  async function remove() {
    const confirmationText = `DELETE ${account.name}`;
    if (deletePreview && deleteConfirmation !== confirmationText) return;
    setBusyAction(deletePreview ? "delete" : "preview-delete"); setError("");
    try {
      if (!deletePreview) {
        const preview = await api<AccountDeletionPreview>(`/data/accounts/${account.id}/delete-preview`, {
          method: "POST", body: "{}",
        }, token);
        setDeletePreview(preview);
      } else {
        await api(`/data/accounts/${account.id}/delete-commit`, {
          method: "POST", body: JSON.stringify({ deletionPlanId: deletePreview.deletionPlanId,
            previewDigest: deletePreview.previewDigest }),
        }, token);
        await onChanged(); onClose();
      }
    } catch (nextError) { setError(errorMessage(nextError)); }
    finally { setBusyAction(""); }
  }

  return <div className="dialog-backdrop" role="presentation">
    <section className="agent-dialog account-edit-dialog" role="dialog" aria-modal="true" aria-labelledby="account-edit-title">
      <div className="dialog-heading"><div><p className="eyebrow">Chart of accounts</p><h2 id="account-edit-title">Edit account</h2></div>
        <button className="dialog-close" aria-label="Close account editor" onClick={onClose}>×</button></div>
      <form onSubmit={save}>
        <label>Name<input required value={name} onChange={(event) => setName(event.target.value)} /></label>
        <label>Description<input value={description} onChange={(event) => setDescription(event.target.value)} /></label>
        <div className="form-row"><label>Type<select value={type} onChange={(event) => setType(event.target.value as Account["type"])}>
          {(["asset", "liability", "equity", "income", "expense"] as const).map((value) => <option key={value}>{value}</option>)}
        </select></label><label>Currency<select value={currencyId} onChange={(event) => setCurrencyId(Number(event.target.value))}>
          <CurrencyOptions currencies={currencies} accounts={accounts} />
        </select></label></div>
        <ParentAccountPicker accounts={accounts} value={parentAccountId} onChange={setParentAccountId}
          unavailableIds={unavailableParentIds} />
        <label className="checkbox-field"><input type="checkbox" checked={placeholder}
          onChange={(event) => setPlaceholder(event.target.checked)} />Placeholder (cannot receive transactions)</label>
        <label className="checkbox-field"><input type="checkbox" checked={suspense}
          onChange={(event) => setSuspense(event.target.checked)} />Use for unresolved imported entries in {account.currencyCode}</label>
        {onBrowseAccountTag && onAccountTagsChanged && <AccountTags account={account} token={token}
          onBrowse={onBrowseAccountTag} onChanged={onAccountTagsChanged} />}
        {deletePreview && <section className="delete-confirmation-panel">
          <strong>Delete this empty account?</strong>
          <p>This permanently removes only <b>{deletePreview.summary.accountName}</b>. Accounts with children, postings, or known balances cannot be deleted.</p>
          <label>Type <code>DELETE {account.name}</code>
            <input value={deleteConfirmation} onChange={(event) => setDeleteConfirmation(event.target.value)} />
          </label>
        </section>}
        {error && <p className="error">{error}</p>}
        <div className="account-dialog-actions"><button type="button" className="danger-button"
          disabled={Boolean(busyAction) || Boolean(deletePreview && deleteConfirmation !== `DELETE ${account.name}`)}
          onClick={() => void remove()}>{busyAction === "preview-delete" ? "Preparing preview…"
            : busyAction === "delete" ? "Deleting…" : deletePreview ? "Permanently delete account" : "Review account deletion"}</button>
          <button className="primary" disabled={Boolean(busyAction)}>{busyAction === "save" ? "Saving…" : "Save changes"}</button></div>
      </form>
    </section>
  </div>;
}

function ChartOfAccounts({ accounts, currencies, selectedAccountId,
  token, onSelectAccount, onChanged, onBrowseAccountTag, onAccountTagsChanged }: {
  accounts: Account[]; currencies: Currency[]; selectedAccountId: number | null; token: string;
  onSelectAccount: (account: Account) => void; onChanged: () => Promise<void>;
  onBrowseAccountTag: (tag: LedgerTag) => void; onAccountTagsChanged: (accountId: number, tags: LedgerTag[]) => void;
}) {
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [placeholder, setPlaceholder] = useState(false);
  const [suspense, setSuspense] = useState(false);
  const [type, setType] = useState<Account["type"] | "">("");
  const [currencyId, setCurrencyId] = useState<number | "">("");
  const [parentAccountId, setParentAccountId] = useState("");
  const [filter, setFilter] = useState("");
  const [error, setError] = useState("");
  const [editingAccount, setEditingAccount] = useState<Account | null>(null);
  const accountTags = [...new Map(accounts.flatMap((account) => (account.tags ?? []).map((tag) => [tag.id, tag] as const))).values()]
    .sort((left, right) => tagName(left).localeCompare(tagName(right)));

  async function submit(event: FormEvent) {
    event.preventDefault(); setError("");
    try {
      await api("/accounts", { method: "POST", body: JSON.stringify({ name, description, placeholder, suspense, type, currencyId: Number(currencyId),
        parentAccountId: parentAccountId ? Number(parentAccountId) : null }) }, token);
      setName(""); setDescription(""); setPlaceholder(false); setSuspense(false); setShowForm(false); await onChanged();
    } catch (nextError) { setError(errorMessage(nextError)); }
  }

  return <section className="accounts-view card">
    <div className="account-filter-row">
      <label className="account-filter">Filter accounts
        <input type="search" value={filter} placeholder="Type an account name, path, type, or currency…"
          onChange={(event) => setFilter(event.target.value)} />
      </label>
      {accountTags.length > 0 && <label>Browse account tag<select value="" onChange={(event) => {
        const tag = accountTags.find((option) => option.id === Number(event.target.value));
        if (tag) onBrowseAccountTag(tag);
      }}>
        <option value="">Choose a tag…</option>
        {accountTags.map((tag) => <option key={tag.id} value={tag.id}>{tagName(tag)}</option>)}
      </select></label>}
      <button aria-label={showForm ? "Close new account form" : "Add account"} onClick={() => setShowForm(!showForm)}>＋</button>
    </div>
    {showForm && <form className="compact-form" onSubmit={submit}>
      <input placeholder="Account name" value={name} onChange={(event) => setName(event.target.value)} />
      <input placeholder="Description (optional)" value={description} onChange={(event) => setDescription(event.target.value)} />
      <div className="form-row"><select required value={type} onChange={(event) => setType(event.target.value as Account["type"] | "")}>
        <option value="">Choose type…</option>
        {(["asset", "liability", "equity", "income", "expense"] as const).map((value) => <option key={value}>{value}</option>)}
      </select><select required value={currencyId} onChange={(event) => setCurrencyId(event.target.value ? Number(event.target.value) : "")}>
        <option value="">Choose currency…</option>
        <CurrencyOptions currencies={currencies} accounts={accounts} />
      </select></div>
      <ParentAccountPicker accounts={accounts} value={parentAccountId} onChange={setParentAccountId} />
      <label className="checkbox-field"><input type="checkbox" checked={placeholder}
        onChange={(event) => setPlaceholder(event.target.checked)} />Placeholder (cannot receive transactions)</label>
      <label className="checkbox-field"><input type="checkbox" checked={suspense}
        onChange={(event) => setSuspense(event.target.checked)} />Use for unresolved imported entries in this currency</label>
      {error && <p className="error">{error}</p>}<button className="primary">Add account</button>
    </form>}
    <AccountTree accounts={accounts} selectedAccountId={selectedAccountId} query={filter}
      onSelect={onSelectAccount} onEdit={setEditingAccount} />
    {editingAccount && <AccountEditDialog key={editingAccount.id}
      account={accounts.find(({ id }) => id === editingAccount.id) ?? editingAccount} accounts={accounts} currencies={currencies}
      token={token} onClose={() => setEditingAccount(null)} onChanged={onChanged}
      onBrowseAccountTag={onBrowseAccountTag} onAccountTagsChanged={onAccountTagsChanged} />}
  </section>;
}

type RateDirection = "value-per-amount" | "amount-per-value";
const oppositeRateDirection = (direction: RateDirection): RateDirection => direction === "value-per-amount"
  ? "amount-per-value"
  : "value-per-amount";
const exchangeRateCurrencies = (direction: RateDirection, valueCurrencyCode: string, amountCurrencyCode: string) =>
  direction === "value-per-amount"
    ? [valueCurrencyCode, amountCurrencyCode] as const
    : [amountCurrencyCode, valueCurrencyCode] as const;
const exchangeRateUnits = (direction: RateDirection, valueCurrencyCode: string, amountCurrencyCode: string) =>
  exchangeRateCurrencies(direction, valueCurrencyCode, amountCurrencyCode).join(" per ");

function ExchangeRateFraction({ direction, valueCurrencyCode, amountCurrencyCode }: {
  direction: RateDirection; valueCurrencyCode: string; amountCurrencyCode: string;
}) {
  const [numerator, denominator] = exchangeRateCurrencies(direction, valueCurrencyCode, amountCurrencyCode);
  return <span className="rate-unit-fraction" aria-hidden="true">
    <span className="rate-unit-numerator">{numerator}</span>
    <span className="rate-unit-denominator">{denominator}</span>
  </span>;
}
type ExchangeRole = "given" | "received" | "fee";
type TransactionRate = Omit<TransactionDetail["rates"][number], "id"> & {
  referenceRateId?: number;
  referenceAt?: string | null;
  referenceSource?: string | null;
};
const spreadMemo = /^Spread(?: · |$)/;
type EditableLine = { id: number | null; accountId: string; amount: string; value: string; memo: string; sourceAt?: string;
  rateDecimal: string; rateDirection: RateDirection; rateChanges: "amount" | "value"; autoBalance: boolean;
  movementInput?: string; rateSource?: "xrates" | "implied" | "edited"; exchangeRole?: ExchangeRole;
  suspenseFee?: { amountSource: "reference" | "stored" | "manual"; bitcoinAmount: string } };
type EditableImportRecord = Omit<CanonicalImportRecord, "value_decimal"> & {
  value_decimal: string | null;
  editorKey: string;
  rateDecimal: string;
  rateDirection: RateDirection;
  rateChanges: "amount" | "value";
  autoBalance: boolean;
};
type TransactionCardSave = {
  transactionId: number;
  lineItems: Array<{ id: number | null; accountId: number }>;
};

function amountForSide(amount: string, side: "debit" | "credit") {
  const trimmed = amount.trim();
  const isCredit = trimmed.startsWith("-");
  if ((side === "credit") !== isCredit || !trimmed) return "";
  return trimmed.replace(/^[+-]/, "");
}

function signedAmountForSide(side: "debit" | "credit", value: string) {
  const unsigned = value.trim().replace(/^[+-]/, "");
  if (!unsigned) return "";
  return side === "credit" ? `-${unsigned}` : unsigned;
}

function reversePostingSign(value: string) {
  if (!value) return "";
  if (value.startsWith("-")) return `+${value.slice(1)}`;
  if (value.startsWith("+")) return `-${value.slice(1)}`;
  return `-${value}`;
}

function accountMovementInput(amount: string, accountType: Account["type"]) {
  const movement = debitIncreasesAccount(accountType) ? amount : reversePostingSign(amount);
  return movement.startsWith("+") && movement.length > 1 ? movement.slice(1) : movement;
}

function postingAmountFromMovement(movement: string, accountType: Account["type"]) {
  return debitIncreasesAccount(accountType) ? movement : reversePostingSign(movement);
}

type DecimalParts = { units: bigint; scale: number };

function decimalParts(value: string | null | undefined): DecimalParts | null {
  let normalized: string;
  try {
    normalized = normalizeDecimalInput(value == null ? "" : String(value));
  } catch {
    return null;
  }
  const match = normalized.match(/^([+-]?)(\d+)(?:\.(\d+))?$/);
  if (!match) return null;
  const fraction = match[3] ?? "";
  const magnitude = BigInt(`${match[2]}${fraction}`);
  return { units: match[1] === "-" ? -magnitude : magnitude, scale: fraction.length };
}

function sameDecimalInput(left: string, right: string) {
  if (left === right) return true;
  const leftParts = decimalParts(left);
  const rightParts = decimalParts(right);
  return leftParts != null && rightParts != null
    && formattedDecimal(leftParts.units, leftParts.scale) === formattedDecimal(rightParts.units, rightParts.scale);
}

function powerOfTen(exponent: number) {
  return 10n ** BigInt(exponent);
}

function formattedDecimal(units: bigint, scale: number) {
  const value = unitsToDecimal(units.toString(), scale);
  return scale === 0 ? value : value.replace(/\.?0+$/, "");
}

function signedAccountMovementDecimal(amount: string | null, account: Pick<Account, "type" | "currencyCode">) {
  const parts = decimalParts(amount);
  if (!parts) return "—";
  const movementUnits = parts.units * (debitIncreasesAccount(account.type) ? 1n : -1n);
  return `${movementUnits > 0n ? "+" : ""}${formattedDecimal(movementUnits, parts.scale)} ${account.currencyCode}`;
}

function sumDecimals(values: Array<string | null | undefined>, { ignoreBlank = false } = {}) {
  const parsed: DecimalParts[] = [];
  for (const value of values) {
    if (ignoreBlank && String(value ?? "").trim() === "") continue;
    const parts = decimalParts(typeof value === "string" ? value : value == null ? "" : String(value));
    if (!parts) return null;
    parsed.push(parts);
  }
  if (!parsed.length) return "0";
  const scale = Math.max(...parsed.map((parts) => parts.scale));
  const units = parsed.reduce((sum, parts) => sum + parts.units * powerOfTen(scale - parts.scale), 0n);
  return formattedDecimal(units, scale);
}

function negateDecimal(value: string) {
  const parts = decimalParts(value);
  return parts ? formattedDecimal(-parts.units, parts.scale) : "";
}

function decimalRatio(dividend: string | null | undefined, divisor: string | null | undefined) {
  const left = decimalParts(dividend);
  const right = decimalParts(divisor);
  if (!left || !right || left.units === 0n || right.units === 0n) return "";
  const numerator = (left.units < 0n ? -left.units : left.units) * powerOfTen(right.scale);
  const denominator = (right.units < 0n ? -right.units : right.units) * powerOfTen(left.scale);
  const integerPart = numerator / denominator;
  let exponent: number;
  if (integerPart > 0n) {
    exponent = integerPart.toString().length - 1;
  } else {
    let shifted = numerator;
    let places = 0;
    while (shifted < denominator && places < 18) { shifted *= 10n; places += 1; }
    exponent = -places;
  }
  const decimalPlaces = Math.max(0, Math.min(18, 11 - exponent));
  return formattedDecimal(roundedQuotient(numerator * powerOfTen(decimalPlaces), denominator), decimalPlaces);
}

function greatestCommonDivisor(left: bigint, right: bigint) {
  while (right !== 0n) [left, right] = [right, left % right];
  return left;
}

function storedRateFromDecimal(rateDecimal: string, direction: RateDirection,
  accountScale: number, valueScale: number) {
  const rate = decimalParts(rateDecimal);
  if (!rate || rate.units <= 0n) return null;
  const from = direction === "value-per-amount"
    ? powerOfTen(accountScale + rate.scale) : rate.units * powerOfTen(accountScale);
  const to = direction === "value-per-amount"
    ? rate.units * powerOfTen(valueScale) : powerOfTen(valueScale + rate.scale);
  const divisor = greatestCommonDivisor(from, to);
  return { fromUnits: (from / divisor).toString(), toUnits: (to / divisor).toString() };
}

function decimalProductToScale(leftValue: string, rightValue: string, outputScale: number) {
  const left = decimalParts(leftValue);
  const right = decimalParts(rightValue);
  if (!left || !right || right.units <= 0n) return null;
  const negative = left.units < 0n;
  const numerator = (negative ? -left.units : left.units) * right.units * powerOfTen(outputScale);
  const denominator = powerOfTen(left.scale + right.scale);
  const units = roundedQuotient(numerator, denominator);
  return unitsToDecimal((negative ? -units : units).toString(), outputScale);
}

function decimalQuotientToScale(leftValue: string, rightValue: string, outputScale: number) {
  const left = decimalParts(leftValue);
  const right = decimalParts(rightValue);
  if (!left || !right || right.units <= 0n) return null;
  const negative = left.units < 0n;
  const numerator = (negative ? -left.units : left.units) * powerOfTen(right.scale + outputScale);
  const denominator = right.units * powerOfTen(left.scale);
  const units = roundedQuotient(numerator, denominator);
  return unitsToDecimal((negative ? -units : units).toString(), outputScale);
}

function lineRate(record: Pick<CanonicalImportRecord, "amount_decimal" | "value_decimal">, direction: RateDirection) {
  return direction === "value-per-amount"
    ? decimalRatio(record.value_decimal, record.amount_decimal)
    : decimalRatio(record.amount_decimal, record.value_decimal);
}

function sameLineRate(
  left: Pick<CanonicalImportRecord, "amount_decimal" | "value_decimal">,
  right: Pick<CanonicalImportRecord, "amount_decimal" | "value_decimal">,
) {
  const leftAmount = decimalParts(left.amount_decimal);
  const leftValue = decimalParts(left.value_decimal);
  const rightAmount = decimalParts(right.amount_decimal);
  const rightValue = decimalParts(right.value_decimal);
  if (!leftAmount || !leftValue || !rightAmount || !rightValue
    || leftAmount.units === 0n || rightAmount.units === 0n) return true;
  const leftNumerator = (leftValue.units < 0n ? -leftValue.units : leftValue.units)
    * powerOfTen(leftAmount.scale);
  const leftDenominator = (leftAmount.units < 0n ? -leftAmount.units : leftAmount.units)
    * powerOfTen(leftValue.scale);
  const rightNumerator = (rightValue.units < 0n ? -rightValue.units : rightValue.units)
    * powerOfTen(rightAmount.scale);
  const rightDenominator = (rightAmount.units < 0n ? -rightAmount.units : rightAmount.units)
    * powerOfTen(rightValue.scale);
  return leftNumerator * rightDenominator === rightNumerator * leftDenominator;
}

function TransactionEditorModal({ eyebrow, title, onClose, children }: {
  eyebrow: string; title: string; onClose: () => void; children: React.ReactNode;
}) {
  const titleId = useId();
  const dialog = useRef<HTMLElement>(null);
  useEffect(() => {
    const previous = document.activeElement;
    dialog.current?.focus();
    return () => { if (previous instanceof HTMLElement) previous.focus(); };
  }, []);
  return <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => {
    if (event.target === event.currentTarget) onClose();
  }}>
    <section ref={dialog} tabIndex={-1} className="agent-dialog transaction-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}
      onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}>
      <div className="dialog-heading"><div><p className="eyebrow">{eyebrow}</p>
        <h2 id={titleId}>{title}</h2></div>
        <button type="button" className="dialog-close" aria-label={`Close ${title}`} onClick={onClose}>×</button></div>
      {children}
    </section>
  </div>;
}

function TransactionCard({ accounts, currencies, initialAccountId, initialTransaction = null,
  initialLineItemId = null, initialDateEditorOpen = false,
  knownBalanceAction = null, evidenceFiles = [],
  layout = "standard", token, onSaved, onCancel, onDelete, onOpenInvoiceLinks, onBrowseTag, onRecurrence }: {
  accounts: Account[]; currencies: Currency[]; initialAccountId: number | null;
  initialTransaction?: TransactionDetail | null; initialLineItemId?: number | null;
  initialDateEditorOpen?: boolean;
  knownBalanceAction?: React.ReactNode;
  evidenceFiles?: EvidenceFile[];
  layout?: "standard" | "register" | "register-edit"; token: string;
  onSaved: (saved: TransactionCardSave) => Promise<void>; onCancel?: () => void;
  onDelete?: () => void;
  onOpenInvoiceLinks?: (links: LedgerInvoiceLink[]) => void;
  onBrowseTag?: (tag: LedgerTag) => void;
  onRecurrence?: (request: RecurrenceRequest) => void;
}) {
  const tagEditor = useTransactionTags(initialTransaction, token);
  const accountMap = useMemo(() => new Map(accounts.map((account) => [account.id, account])), [accounts]);
  const currencyMap = useMemo(() => new Map(currencies.map((currency) => [currency.id, currency])), [currencies]);
  const fullNames = useMemo(() => accountFullNames(accounts), [accounts]);
  const paymentLinks = initialTransaction?.invoiceLinks?.filter((link) => link.kind === "payment") ?? [];
  const initialAccount = accounts.find((account) => account.id === initialAccountId);
  const isRegisterEdit = layout === "register-edit" && initialTransaction != null;
  const [savedSpread] = useState(() => {
    if (initialTransaction?.rates.length !== 1 || initialTransaction.invoiceLinks?.length) return;
    const [rate] = initialTransaction.rates;
    const candidates = initialTransaction.lineItems.filter((line) => spreadMemo.test(line.memo ?? "")
      && line.currencyId === rate.toCurrencyId && accountMap.get(line.accountId)?.type === "expense");
    const movements = initialTransaction.lineItems.filter((line) => {
      const account = accountMap.get(line.accountId);
      return account?.suspense || account?.type === "asset" || account?.type === "liability";
    });
    if (candidates.length === 1 && movements.length === 2
      && movements.some((line) => line.currencyId === rate.fromCurrencyId)
      && movements.some((line) => line.currencyId === rate.toCurrencyId)) {
      return candidates[0];
    }
  });
  const blankLine = (accountId = ""): EditableLine => ({ id: null, accountId, amount: "", value: "", memo: "",
    rateDecimal: "", rateDirection: "value-per-amount", rateChanges: "value", autoBalance: false });
  const [description, setDescription] = useState(initialTransaction?.description ?? "");
  const [date, setDate] = useState(initialTransaction?.date ?? today());
  const [valuationCurrencyId, setValuationCurrencyId] = useState<number | "">(
    initialTransaction?.valuationCurrencyId ?? initialAccount?.currencyId ?? "");
  const [lines, setLines] = useState<EditableLine[]>(() => {
    if (!initialTransaction) {
      const firstLine = blankLine(initialAccountId == null ? "" : String(initialAccountId));
      return layout === "register" ? [firstLine, { ...blankLine(), autoBalance: true }] : [firstLine];
    }
    const valuationScale = currencyMap.get(initialTransaction.valuationCurrencyId)?.scale ?? 2;
    const transactionLines = initialLineItemId == null ? initialTransaction.lineItems
      : [...initialTransaction.lineItems].sort((left, right) =>
        Number(right.id === initialLineItemId) - Number(left.id === initialLineItemId));
    const editableLines = transactionLines.filter((line) => line.id !== savedSpread?.id).map((line) => {
      const amount = unitsToDecimal(line.amountUnits, line.scale);
      let valueUnits = line.valueUnits;
      if (valueUnits == null && line.currencyId === initialTransaction.valuationCurrencyId) valueUnits = line.amountUnits;
      if (valueUnits == null) {
        const rate = initialTransaction.rates.find((candidate) => candidate.fromCurrencyId === line.currencyId
          && candidate.toCurrencyId === initialTransaction.valuationCurrencyId);
        if (rate && BigInt(rate.fromUnits) !== 0n) {
          valueUnits = signedRoundedQuotient(BigInt(line.amountUnits) * BigInt(rate.toUnits),
            BigInt(rate.fromUnits)).toString();
        }
      }
      const value = valueUnits == null ? "" : unitsToDecimal(valueUnits, valuationScale);
      const rateRecord = { amount_decimal: amount, value_decimal: value };
      const sourceRate = initialTransaction.rates.find((candidate) => candidate.fromCurrencyId === line.currencyId
        && candidate.toCurrencyId === initialTransaction.valuationCurrencyId);
      const sourceRateDecimal = sourceRate && line.currencyId !== initialTransaction.valuationCurrencyId
        ? decimalRatio(unitsToDecimal(sourceRate.toUnits, valuationScale),
          unitsToDecimal(sourceRate.fromUnits, line.scale)) : "";
      return { id: line.id, accountId: String(line.accountId), amount, value, memo: line.memo ?? "", sourceAt: line.sourceAt ?? "",
        rateDecimal: sourceRateDecimal || lineRate(rateRecord, "value-per-amount"),
        rateDirection: "value-per-amount" as const, rateChanges: "value" as const, autoBalance: false,
        rateSource: sourceRateDecimal ? "xrates" as const : "implied" as const };
    });
    return isRegisterEdit ? [...editableLines, { ...blankLine(), autoBalance: true }] : editableLines;
  });
  const [showValuationDetails, setShowValuationDetails] = useState(false);
  const [showDateEditor, setShowDateEditor] = useState(initialDateEditorOpen);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const initiallyUsedAccountIds = useMemo(() => new Set(initialTransaction?.lineItems.map((line) => line.accountId) ?? []),
    [initialTransaction]);
  const accountChoices = useMemo(() => accounts.filter((account) => !account.placeholder
    && (!account.archivedAt || initiallyUsedAccountIds.has(account.id)))
    .map((account) => ({ value: String(account.id), label: fullNames.get(account.id) ?? account.name,
      currencyCode: account.currencyCode })).sort((left, right) => left.label.localeCompare(right.label)),
  [accounts, fullNames, initiallyUsedAccountIds]);
  const resolvedValuationCurrencyId = Number(valuationCurrencyId);
  const valuationCurrency = currencyMap.get(resolvedValuationCurrencyId);

  const [storedSpread, setStoredSpread] = useState(savedSpread);
  const [useExchangeFormat, setUseExchangeFormat] = useState(!initialTransaction || Boolean(savedSpread));
  const [spreadAccountId, setSpreadAccountId] = useState(() => String(storedSpread?.accountId ?? ""));
  const [exchangeRate, setExchangeRate] = useState<{
    fromCurrencyId: number; toCurrencyId: number; input: string; exact?: TransactionRate;
  } | null>(() => {
    const rate = savedSpread ? initialTransaction?.rates[0] : null;
    return rate ? { ...rate, input: "", exact: rate } : null;
  });
  const [rateSuggestion, setRateSuggestion] = useState<{ key: string; rate?: TransactionRate | null; error?: string } | null>(null);

  function exchangeShape(current: EditableLine[]) {
    const entries = current.map((line, index) => ({ line, index, account: accountMap.get(Number(line.accountId)) }));
    const movements = entries.filter(({ account }) => account?.suspense || account?.type === "asset" || account?.type === "liability");
    const fee = entries.filter(({ line, account }) => line.exchangeRole === "fee" || (account?.type === "expense" && !account.suspense));
    if (new Set(movements.map(({ account }) => account?.currencyId)).size < 2 || initialTransaction?.invoiceLinks?.length) return null;
    const extra = entries.filter((entry) => !movements.includes(entry) && !fee.includes(entry)
      && (entry.line.accountId || entry.line.memo || entry.line.movementInput || (!entry.line.autoBalance && entry.line.amount)));
    return { movements, expenses: fee, extra, fee: fee.length === 1 ? fee[0] : undefined };
  }

  function fitsNewExchange(candidate: ReturnType<typeof exchangeShape>) {
    return candidate?.movements.length === 2 && candidate.expenses.length <= 1 && candidate.extra.length === 0;
  }

  const shape = exchangeShape(lines);
  const isExchange = useExchangeFormat && (initialTransaction != null || fitsNewExchange(shape));
  const exchangePair = shape?.movements.length === 2 ? shape.movements : [];
  const given = exchangePair.find(({ line }) => (decimalParts(line.amount)?.units ?? 0n) < 0n);
  const received = exchangePair.find(({ line }) => (decimalParts(line.amount)?.units ?? 0n) > 0n);
  const givenAccount = given?.account;
  const receivedAccount = received?.account;
  const valueInGivenCurrency = givenAccount != null
    && initialTransaction?.valuationCurrencyId === givenAccount.currencyId;
  const rateFromAccount = valueInGivenCurrency ? receivedAccount : givenAccount;
  const exchangeValueAccount = valueInGivenCurrency ? givenAccount : receivedAccount;
  const fromId = rateFromAccount?.currencyId;
  const toId = exchangeValueAccount?.currencyId;
  const selectedRate = exchangeRate?.fromCurrencyId === fromId && exchangeRate?.toCurrencyId === toId ? exchangeRate : null;
  const feeReferenceLine = !isExchange && valuationCurrency?.code === "BTC"
    ? lines.find((line) => line.suspenseFee?.amountSource === "reference") : undefined;
  const feeAccount = accountMap.get(Number(feeReferenceLine?.accountId));
  const exchangeSourceAt = (givenAccount?.currencyCode === "BTC" ? given?.line.sourceAt
    : receivedAccount?.currencyCode === "BTC" ? received?.line.sourceAt
      : given?.line.sourceAt || received?.line.sourceAt)?.trim() ?? "";
  const feeLookupAt = feeReferenceLine?.sourceAt?.trim() || lines.find((line) => line.sourceAt)?.sourceAt?.trim() || (date ? `${date}T00:00:00Z` : "");
  const feeSuggestionKey = feeAccount && feeLookupAt
    ? new URLSearchParams({ fromCurrencyId: String(resolvedValuationCurrencyId),
      toCurrencyId: String(feeAccount.currencyId), at: feeLookupAt }).toString() : "";
  const suggestionKey = isExchange && showValuationDetails && fromId && toId && exchangeSourceAt
    ? new URLSearchParams({ fromCurrencyId: String(fromId), toCurrencyId: String(toId), at: exchangeSourceAt }).toString() : "";

  useEffect(() => {
    const key = feeSuggestionKey || suggestionKey;
    if (!key) return;
    const controller = new AbortController();
    api<{ rate: TransactionRate | null }>(`/exchange-rates/suggestion?${key}`, { signal: controller.signal }, token)
      .then(({ rate }) => { if (!controller.signal.aborted) setRateSuggestion({ key, rate }); })
      .catch((failure) => { if (!controller.signal.aborted) setRateSuggestion({ key, error: errorMessage(failure) }); });
    return () => controller.abort();
  }, [feeSuggestionKey, suggestionKey, token]);

  const suggestedRate = rateSuggestion?.key === suggestionKey ? rateSuggestion.rate : null;
  const feeSuggestion = rateSuggestion?.key === feeSuggestionKey ? rateSuggestion : null;
  const feeQuote = feeSuggestion?.rate;
  const feeQuoteAmount = feeQuote && feeReferenceLine && feeAccount && valuationCurrency
    ? referenceAmount(feeReferenceLine.value, valuationCurrency.scale, feeAccount.scale, feeQuote) : "";
  const feeQuotePrice = feeQuote && feeAccount && valuationCurrency
    ? formatExchangeRate(feeQuote.fromUnits, valuationCurrency.scale, feeQuote.toUnits, feeAccount.scale) : null;
  const feeQuoteNotice = !feeSuggestionKey ? "Enter the USD amount, or choose a ledger date to look up a quote."
    : !feeSuggestion ? "Looking up the BTC/USD reference rate…"
    : feeSuggestion.error ? "Couldn’t look up a BTC/USD quote. Enter the USD amount."
    : !feeQuote ? "No saved BTC/USD quote found. Enter the USD amount."
    : !feeQuoteAmount || !feeQuotePrice ? "The quote rounds this split to zero USD. Enter an amount manually to use this account."
    : `${feeQuotePrice.relation === "=" ? "" : `${feeQuotePrice.relation} `}${feeQuotePrice.amount} USD per BTC · ${feeQuote.referenceAt} · ${feeQuote.referenceSource ?? "Source unknown"}`;
  const spreadChoices = accountChoices.filter((choice) => {
    const account = accountMap.get(Number(choice.value));
    return account?.type === "expense" && account.currencyId === toId;
  });
  const feeChoices = accountChoices.filter((choice) => {
    const account = accountMap.get(Number(choice.value));
    const pair = shape?.movements.map((entry) => entry.account?.currencyId) ?? [];
    return account?.type === "expense" && pair.includes(account.currencyId);
  });
  const rateInput = selectedRate?.exact && rateFromAccount && exchangeValueAccount
    ? decimalRatio(unitsToDecimal(selectedRate.exact.toUnits, exchangeValueAccount.scale),
      unitsToDecimal(selectedRate.exact.fromUnits, rateFromAccount.scale)) : selectedRate?.input ?? "";
  const outputRate = rateFromAccount && exchangeValueAccount && selectedRate
    ? selectedRate.exact ?? (() => {
      const ratio = storedRateFromDecimal(selectedRate.input, "value-per-amount", rateFromAccount.scale, exchangeValueAccount.scale);
      return ratio ? { ...ratio, fromCurrencyId: rateFromAccount.currencyId, toCurrencyId: exchangeValueAccount.currencyId } : null;
    })() : null;

  let calculatedExchange: { givenValue: bigint; receivedValue: bigint; feeValue: bigint; spread: bigint } | null = null;
  let exchangeError = !shape ? "Choose two asset or liability accounts in different currencies."
    : shape.movements.length > 2 ? "Keep one Given and one Received posting."
    : "Enter the amount given as a credit and the amount received as a debit.";
  if (given && received && givenAccount && receivedAccount && exchangeValueAccount && shape) {
    exchangeError = shape.extra.length ? "Review the extra postings. Remove them or assign the stated fee to an expense account."
      : shape.expenses.length > 1 ? (storedSpread ? "Keep only one stated fee posting."
        : "Choose which existing expense posting is the spread, and keep at most one stated fee.")
      : "Accept or enter the exchange rate.";
    if (outputRate && shape.expenses.length < 2 && shape.extra.length === 0) {
      try {
        const fee = shape.fee;
        const feeAccount = fee?.account;
        if (fee && (!feeAccount || !feeChoices.some((choice) => choice.value === fee.line.accountId) || !fee.line.amount.trim())) {
          throw new Error("Choose a stated fee account and enter its amount, or remove the fee line.");
        }
        const givenUnits = -BigInt(decimalToUnits(given.line.amount, givenAccount.scale));
        const receivedUnits = BigInt(decimalToUnits(received.line.amount, receivedAccount.scale));
        const feeUnits = fee && feeAccount ? BigInt(decimalToUnits(fee.line.amount, feeAccount.scale)) : 0n;
        const max = 2n ** 63n - 1n;
        const from = BigInt(outputRate.fromUnits);
        const to = BigInt(outputRate.toUnits);
        if ([givenUnits, receivedUnits, feeUnits, from, to].some((units) => units > max || units < -max - 1n)) throw new Error("An amount or rate is too large.");
        if (valueInGivenCurrency) {
          const receivedValue = signedRoundedQuotient(receivedUnits * to, from);
          const feeValue = feeAccount?.currencyId === fromId ? signedRoundedQuotient(feeUnits * to, from) : feeUnits;
          calculatedExchange = { givenValue: -givenUnits, receivedValue, feeValue,
            spread: givenUnits - receivedValue - feeValue };
        } else {
          calculatedExchange = { ...valueExchangePostings(givenUnits, receivedUnits, feeUnits,
            feeAccount?.currencyId === fromId, from, to), receivedValue: receivedUnits };
        }
        if (Object.values(calculatedExchange).some((value) => value > max || value < -max - 1n)) {
          calculatedExchange = null;
          throw new Error("A calculated exchange value is too large.");
        }
        exchangeError = spreadChoices.some((choice) => choice.value === spreadAccountId) ? ""
          : `Choose a spread expense account in ${exchangeValueAccount.currencyCode}.`;
      } catch (failure) { exchangeError = errorMessage(failure); }
    }
  }

  function exchangeRoleAt(index: number): ExchangeRole | undefined {
    if (index === given?.index) return "given";
    if (index === received?.index) return "received";
    if (index === shape?.fee?.index) return "fee";
  }

  function exchangePostingLabel(index: number) {
    if (!isExchange) return null;
    const role = exchangeRoleAt(index);
    return role && <small>{role === "given" ? "Given" : role === "received" ? "Received" : "Stated fee"}</small>;
  }

  function reuseSpreadPosting(index: number) {
    const existing = initialTransaction?.lineItems.find((line) => line.id === lines[index]?.id);
    if (!existing) return;
    setStoredSpread(existing);
    setSpreadAccountId(String(existing.accountId));
    setLines((current) => current.filter((_, position) => position !== index));
  }

  function exchangeSpreadChoice(index: number) {
    const expense = shape?.expenses.find((entry) => entry.index === index);
    if (!isExchange || storedSpread || !expense?.line.id) return null;
    return <button type="button" className="link-button" onClick={() => reuseSpreadPosting(index)}>Use as spread</button>;
  }

  function exchangeFormatAction() {
    if (useExchangeFormat || !shape || !initialTransaction) return null;
    return <button type="button" className="secondary" onClick={() => {
      setUseExchangeFormat(true);
      setShowValuationDetails(true);
    }}>Use currency exchange format</button>;
  }

  function exchangeRateToggle() {
    return <button type="button" className="secondary" aria-expanded={showValuationDetails}
      onClick={() => setShowValuationDetails((current) => !current)}>
      {showValuationDetails ? "Hide exchange rate" : "Exchange rate"}
    </button>;
  }

  function addFee() {
    setLines((current) => {
      const blank = current.findIndex((line) => !line.accountId && !line.memo && !line.movementInput
        && (line.autoBalance || (!line.amount && !line.value)));
      const fee = { ...blankLine(), memo: "Stated fee", exchangeRole: "fee" as const };
      return blank === -1 ? [...current, fee] : current.map((line, index) => index === blank ? fee : line);
    });
  }

  function exchangeRateControl() {
    const suggestion = rateSuggestion?.key === suggestionKey ? rateSuggestion : null;
    return <div className="register-inline-value-controls">
      {rateFromAccount && exchangeValueAccount ? <>
        <label>Reference exchange rate · {exchangeValueAccount.currencyCode} per {rateFromAccount.currencyCode}
          <input inputMode="decimal" value={rateInput} onChange={(event) => setExchangeRate({
            fromCurrencyId: rateFromAccount.currencyId, toCurrencyId: exchangeValueAccount.currencyId, input: event.target.value,
          })} /></label>
        {selectedRate?.exact?.referenceAt && <small>Selected {selectedRate.exact.referenceSource ?? "reference rate"} · {selectedRate.exact.referenceAt}</small>}
        {suggestedRate && suggestedRate.referenceRateId !== selectedRate?.exact?.referenceRateId && <button type="button" className="secondary"
          onClick={() => setExchangeRate({ ...suggestedRate, input: "", exact: suggestedRate })}>
          Use {decimalRatio(unitsToDecimal(suggestedRate.toUnits, exchangeValueAccount.scale),
            unitsToDecimal(suggestedRate.fromUnits, rateFromAccount.scale))} · {suggestedRate.referenceSource ?? "Reference table"} · {suggestedRate.referenceAt}
        </button>}
        {!exchangeSourceAt ? <small>Enter a UTC source time on the exchange split for a suggested rate, or enter your own rate.</small>
          : suggestion?.error ? <small role="status">{suggestion.error}</small>
          : suggestion?.rate === null ? <small>No reference rate found for this pair.</small> : null}
      </> : <small>Enter the amounts given and received to set the rate direction.</small>}
    </div>;
  }

  function spreadAmount() {
    return calculatedExchange && exchangeValueAccount
      ? `${unitsToGroupedDecimal(String(calculatedExchange.spread), exchangeValueAccount.scale)} ${exchangeValueAccount.currencyCode}` : "—";
  }

  function spreadAccountField() {
    return <AccountCombobox label="Spread account" placeholder="Choose spread account" value={spreadAccountId}
      choices={spreadChoices} onChange={setSpreadAccountId} />;
  }

  function registerSpreadRow() {
    return <tr className="register-inline-line auto-balanced"><td /><td>Spread <small>Calculated</small></td>
      <td /><td className="amount">{spreadAmount()}</td><td>{spreadAccountField()}</td><td /><td /></tr>;
  }

  function synchronizeLine(line: EditableLine, nextValuationCurrencyId = resolvedValuationCurrencyId) {
    const account = accountMap.get(Number(line.accountId));
    if (account?.currencyId === nextValuationCurrencyId) return { ...line, value: line.amount,
      rateDecimal: "1", rateSource: "implied" as const };
    if (line.rateSource === "xrates" || line.rateSource === "edited") return line;
    return { ...line, rateDecimal: line.rateDirection === "value-per-amount"
      ? decimalRatio(line.value, line.amount) : decimalRatio(line.amount, line.value),
      rateSource: "implied" as const };
  }

  function withFeeQuote(line: EditableLine) {
    return line.suspenseFee?.amountSource === "reference"
      ? synchronizeLine({ ...line, amount: feeQuoteAmount, movementInput: undefined })
      : line;
  }

  function rebalanceLines(current: EditableLine[], nextValuationCurrencyId = resolvedValuationCurrencyId) {
    if (useExchangeFormat && (initialTransaction || fitsNewExchange(exchangeShape(current)))) return current;
    const balanceIndex = current.findIndex((line) => line.autoBalance);
    if (balanceIndex < 0) return current;
    const otherTotal = sumDecimals(current.filter((_, index) => index !== balanceIndex).map((line) => line.value));
    if (otherTotal == null) return current;
    const value = negateDecimal(otherTotal);
    const target = current[balanceIndex];
    const suspenseBalanceAccount = accounts.find((account) => account.suspense && !account.placeholder
      && !account.archivedAt && account.currencyId === nextValuationCurrencyId);
    const accountId = isRegisterEdit
      ? value === "0" ? "" : String(suspenseBalanceAccount?.id ?? "")
      : target.accountId;
    const account = accountMap.get(Number(accountId));
    const rate = decimalParts(target.rateDecimal);
    let amount = account && account.currencyId !== nextValuationCurrencyId ? "" : value;
    if (account && account.currencyId !== nextValuationCurrencyId && rate && rate.units > 0n) {
      amount = target.rateDirection === "value-per-amount"
        ? decimalQuotientToScale(value, target.rateDecimal, account.scale) ?? target.amount
        : decimalProductToScale(value, target.rateDecimal, account.scale) ?? target.amount;
    }
    return current.map((line, index) => index === balanceIndex
      ? synchronizeLine({ ...line, accountId, amount: isRegisterEdit && value === "0" ? "" : amount,
        value: isRegisterEdit && value === "0" ? "" : value }, nextValuationCurrencyId) : line);
  }

  function updateLine(index: number, patch: Partial<EditableLine>) {
    const enteringMovement = Object.hasOwn(patch, "movementInput");
    const manualValue = enteringMovement || Object.hasOwn(patch, "amount") || Object.hasOwn(patch, "value");
    setLines((current) => {
      const line = withFeeQuote(current[index]);
      const consumeBlank = isRegisterEdit && line.autoBalance
        && (Boolean(patch.accountId) || Object.hasOwn(patch, "memo") || manualValue);
      const chosenAccount = Object.hasOwn(patch, "accountId") ? accountMap.get(Number(patch.accountId)) : null;
      const previousAccount = accountMap.get(Number(line.accountId));
      const needsNativeAmount = line.autoBalance && chosenAccount
        && chosenAccount.currencyId !== resolvedValuationCurrencyId;
      let amount = needsNativeAmount ? "" : patch.amount ?? line.amount;
      let movementInput = patch.movementInput ?? line.movementInput;
      let value = enteringMovement && line.autoBalance ? "" : patch.value ?? line.value;
      const reassigningMovement = layout !== "standard" && !line.autoBalance && chosenAccount
        && chosenAccount.id !== previousAccount?.id;
      if (reassigningMovement && previousAccount) {
        movementInput ??= accountMovementInput(line.amount, previousAccount.type);
        if (chosenAccount.currencyId !== previousAccount.currencyId) value = "";
        else if (debitIncreasesAccount(chosenAccount.type) !== debitIncreasesAccount(previousAccount.type)) {
          value = reversePostingSign(value);
        }
      }
      if ((enteringMovement || reassigningMovement) && movementInput != null) {
        const account = chosenAccount ?? previousAccount;
        const movement = decimalParts(movementInput) ? normalizeDecimalInput(movementInput) : movementInput.trim();
        amount = account ? postingAmountFromMovement(movement, account.type) : "";
      }
      const edited = synchronizeLine({ ...line, ...patch, amount, value, movementInput,
        suspenseFee: chosenAccount && (chosenAccount.type !== "expense" || chosenAccount.currencyCode !== "USD")
          ? undefined : manualValue && line.suspenseFee ? { ...line.suspenseFee, amountSource: "manual" } : line.suspenseFee,
        rateSource: Object.hasOwn(patch, "accountId") && patch.accountId !== line.accountId
          ? "implied" : line.rateSource,
        autoBalance: consumeBlank || manualValue ? false : line.autoBalance });
      const updated = current.map((candidate, lineIndex) => lineIndex === index ? edited : candidate);
      if (consumeBlank) updated.push({ ...blankLine(), autoBalance: true });
      if (useExchangeFormat && (initialTransaction || fitsNewExchange(exchangeShape(updated))) && line.autoBalance && chosenAccount) {
        updated[index] = { ...updated[index], amount: "", value: "", autoBalance: false };
      }
      return rebalanceLines(updated);
    });
  }

  function changeRegisterLineAccount(index: number, accountId: string) {
    const line = lines[index];
    const destination = accountMap.get(Number(accountId));
    const selectedBitcoinSuspense = !isExchange && initialAccount?.suspense && initialAccount.currencyCode === "BTC"
      && line.id != null && line.id === initialLineItemId;
    const valuingInBitcoin = valuationCurrency?.code === "BTC";
    const assigningFee = selectedBitcoinSuspense && line.accountId === String(initialAccountId)
      && destination?.type === "expense" && destination.currencyCode === "USD"
      && (valuingInBitcoin || valuationCurrency?.id === destination.currencyId)
      && Boolean(decimalParts(line.value)?.units);
    const returningToSuspense = selectedBitcoinSuspense && accountId === String(initialAccountId)
      ? line.suspenseFee : undefined;
    if (!assigningFee && !returningToSuspense) {
      updateLine(index, { accountId });
      return;
    }
    setLines((current) => rebalanceLines(current.map((candidate, position) => {
      if (position !== index) return candidate;
      if (returningToSuspense) {
        return synchronizeLine({ ...candidate, accountId, movementInput: undefined, rateSource: "implied",
          amount: valuingInBitcoin ? candidate.value : returningToSuspense.bitcoinAmount, suspenseFee: undefined });
      }
      return synchronizeLine({ ...candidate, accountId, movementInput: undefined, rateSource: "implied",
        amount: valuingInBitcoin ? "" : candidate.value,
        suspenseFee: { amountSource: valuingInBitcoin ? "reference" : "stored", bitcoinAmount: candidate.amount } });
    })));
  }

  function updateLineAmount(index: number, side: "debit" | "credit", value: string) {
    updateLine(index, { amount: signedAmountForSide(side, value) });
  }

  function registerMovementInput(line: EditableLine, index: number) {
    const lineAccount = accountMap.get(Number(line.accountId));
    const accountName = lineAccount?.name ?? "unassigned line";
    return <input className="amount-input" inputMode="decimal"
      aria-label={`Signed amount for ${accountName}, line ${index + 1}`}
      placeholder="± amount"
      title={lineAccount ? undefined : "Positive increases the account you select. Negative decreases it."}
      value={line.movementInput ?? (lineAccount ? accountMovementInput(line.amount, lineAccount.type) : "")}
      onChange={(event) => updateLine(index, { movementInput: event.target.value })} />;
  }

  function updateLineRate(index: number, rateDecimal: string) {
    setLines((current) => rebalanceLines(current.map((candidate, lineIndex) => {
      if (lineIndex !== index) return candidate;
      const line = withFeeQuote(candidate);
      const suspenseFee = line.suspenseFee && { ...line.suspenseFee, amountSource: "manual" as const };
      const account = accountMap.get(Number(line.accountId));
      if (line.rateChanges === "amount") {
        const amount = line.rateDirection === "value-per-amount"
          ? decimalQuotientToScale(line.value, rateDecimal, account?.scale ?? 2)
          : decimalProductToScale(line.value, rateDecimal, account?.scale ?? 2);
        return { ...line, rateDecimal, amount: amount ?? line.amount,
          movementInput: amount != null && !sameDecimalInput(amount, line.amount) ? undefined : line.movementInput,
          rateSource: "edited", suspenseFee };
      }
      const value = line.rateDirection === "value-per-amount"
        ? decimalProductToScale(line.amount, rateDecimal, valuationCurrency?.scale ?? 2)
        : decimalQuotientToScale(line.amount, rateDecimal, valuationCurrency?.scale ?? 2);
      return { ...line, rateDecimal, value: value ?? line.value, rateSource: "edited", suspenseFee };
    })));
  }

  function invertLineRate(index: number) {
    setLines((current) => rebalanceLines(current.map((line, lineIndex) => {
      if (lineIndex !== index) return line;
      const rateDirection = oppositeRateDirection(line.rateDirection);
      return { ...line, rateDirection, rateDecimal: decimalRatio("1", line.rateDecimal) };
    })));
  }

  function addBalancingLine() {
    setLines((current) => rebalanceLines([...current.map((line) => ({ ...line, autoBalance: false })),
      { ...blankLine(), autoBalance: true }]));
  }

  const visibleLines = isExchange && shape
    ? lines.map((line, index) => ({ line, index })).filter(({ index }) =>
      [...shape.movements, ...shape.expenses, ...shape.extra].some((entry) => entry.index === index))
    : lines.map((line, index) => ({ line, index }));
  const enteredLines = isRegisterEdit && lines.at(-1)?.autoBalance
    && !lines.at(-1)?.accountId && !lines.at(-1)?.amount && !lines.at(-1)?.value && !lines.at(-1)?.memo
    ? lines.slice(0, -1) : lines;
  const activeLines = feeReferenceLine ? enteredLines.map(withFeeQuote) : enteredLines;
  const [savedDraft, setSavedDraft] = useState(() => ({ description, date,
    valuationCurrencyId, lines: activeLines }));
  const dirty = isRegisterEdit && (description !== savedDraft.description || date !== savedDraft.date
    || valuationCurrencyId !== savedDraft.valuationCurrencyId || activeLines.length !== savedDraft.lines.length
    || activeLines.some((line, index) => {
      const saved = savedDraft.lines[index];
      if (line.id !== saved.id || line.accountId !== saved.accountId || line.memo !== saved.memo
        || (line.sourceAt ?? "").trim() !== (saved.sourceAt ?? "").trim()
        || (!line.accountId && (line.movementInput ?? "") !== (saved.movementInput ?? ""))
        || !sameDecimalInput(line.amount, saved.amount) || !sameDecimalInput(line.value, saved.value)) return true;
      if (line.rateSource !== "edited") return false;
      const savedRate = line.rateDirection === saved.rateDirection
        ? saved.rateDecimal : decimalRatio("1", saved.rateDecimal);
      return !sameDecimalInput(line.rateDecimal, savedRate);
    }));
  const valueTotal = sumDecimals(activeLines.map((line) => line.value));
  const firstIncompleteLine = activeLines.findIndex((line) => !accountMap.has(Number(line.accountId))
    || !decimalParts(line.amount) || !decimalParts(line.value));
  const valueWithoutAmountLine = activeLines.findIndex((line) => {
    const account = accountMap.get(Number(line.accountId));
    const amount = decimalParts(line.amount);
    const value = decimalParts(line.value);
    return Boolean(account && account.currencyId !== resolvedValuationCurrencyId && amount && value
      && amount.units === 0n && value.units !== 0n);
  });
  const signMismatchLine = activeLines.findIndex((line) => {
    const amount = decimalParts(line.amount);
    const value = decimalParts(line.value);
    return Boolean(amount && value && amount.units !== 0n && value.units !== 0n
      && (amount.units < 0n) !== (value.units < 0n));
  });
  const invalidRateLine = activeLines.findIndex((line) => {
    const account = accountMap.get(Number(line.accountId));
    const amount = decimalParts(line.amount);
    const value = decimalParts(line.value);
    return Boolean(account && account.currencyId !== resolvedValuationCurrencyId
      && amount && value && amount.units !== 0n && value.units !== 0n
      && (!decimalParts(line.rateDecimal) || decimalParts(line.rateDecimal)!.units <= 0n));
  });
  const singleLineQuantityAdjustment = activeLines.length === 1 && (() => {
    const account = accountMap.get(Number(activeLines[0].accountId));
    const amount = decimalParts(activeLines[0].amount);
    const value = decimalParts(activeLines[0].value);
    return Boolean(account && account.currencyId !== resolvedValuationCurrencyId && amount && value
      && amount.units !== 0n && value.units === 0n);
  })();
  const hasEnoughLines = activeLines.length >= 2 || singleLineQuantityAdjustment;
  const balanced = valueTotal === "0";
  const unassignedBalancingLine = isRegisterEdit && lines.at(-1)?.autoBalance
    && Boolean(lines.at(-1)?.value) && !lines.at(-1)?.accountId;
  const canSubmit = isExchange ? Boolean(date && calculatedExchange && !exchangeError)
    : Boolean(date && valuationCurrency && hasEnoughLines
    && firstIncompleteLine < 0 && valueWithoutAmountLine < 0 && signMismatchLine < 0
    && invalidRateLine < 0 && balanced);
  const liveStatus = isExchange ? exchangeError || `Exchange balances in ${exchangeValueAccount?.currencyCode}.`
    : !valuationCurrency ? "Choose the transaction value currency."
    : unassignedBalancingLine ? `Assign an account to the ${lines.at(-1)?.value} ${valuationCurrency.code} balancing line.`
    : firstIncompleteLine >= 0 && !activeLines[firstIncompleteLine].accountId && activeLines[firstIncompleteLine].movementInput
      ? `Choose an account for split ${firstIncompleteLine + 1}.`
    : firstIncompleteLine >= 0 ? `Complete the account, amount, and value for split ${firstIncompleteLine + 1}.`
    : !hasEnoughLines ? "Add a balancing split; only a zero-value quantity adjustment may contain one split."
    : valueWithoutAmountLine >= 0 ? `Split ${valueWithoutAmountLine + 1} cannot have value without an amount.`
    : signMismatchLine >= 0 ? `Amount and value must have the same debit or credit sign on split ${signMismatchLine + 1}.`
    : invalidRateLine >= 0 ? `Enter a positive exchange rate for split ${invalidRateLine + 1}.`
    : !balanced ? `Out of balance by ${valueTotal ?? "an invalid value"} ${valuationCurrency.code}.`
    : `Balanced in ${valuationCurrency.code} and ready to ${initialTransaction ? "save" : "post"}.`;

  async function submit(event?: FormEvent) {
    event?.preventDefault();
    if (!canSubmit) { setError(liveStatus); return; }
    setBusy(true); setError("");
    try {
      if (isExchange && given && received && givenAccount && receivedAccount && exchangeValueAccount && calculatedExchange && outputRate) {
        const posting = (line: EditableLine, scale: number, valueUnits?: bigint) => {
          const amountUnits = decimalToUnits(line.amount, scale);
          return { id: line.id, accountId: Number(line.accountId), amountUnits,
            valueUnits: valueUnits == null ? amountUnits : String(valueUnits), memo: line.memo, sourceAt: line.sourceAt?.trim() || null };
        };
        const fee = shape?.fee;
        const spread = String(calculatedExchange.spread);
        const memo = storedSpread?.memo;
        const payloadLines = [
          posting(given.line, givenAccount.scale, calculatedExchange.givenValue),
          posting(received.line, receivedAccount.scale, calculatedExchange.receivedValue),
          ...(fee?.account ? [posting(fee.line, fee.account.scale, calculatedExchange.feeValue)] : []),
          { id: storedSpread?.id ?? null, accountId: Number(spreadAccountId), amountUnits: spread,
            valueUnits: spread, memo: memo && !spreadMemo.test(memo) ? `Spread · ${memo}` : memo || "Spread" },
        ];
        const { fromCurrencyId, toCurrencyId, fromUnits, toUnits } = outputRate;
        const saved = await api<{ transactionId: number }>(initialTransaction
          ? `/transactions/${initialTransaction.id}` : "/transactions", {
          method: initialTransaction ? "PATCH" : "POST", body: JSON.stringify({
            description, transactionDate: date,
            valuationCurrencyId: exchangeValueAccount.currencyId, lineItems: payloadLines,
            rates: [{ fromCurrencyId, toCurrencyId, fromUnits, toUnits }], post: true,
          }),
        }, token);
        await onSaved({ transactionId: saved.transactionId,
          lineItems: payloadLines.map((line) => ({ id: line.id, accountId: line.accountId })) });
        return;
      }
      if (!valuationCurrency) throw new Error(liveStatus);
      const payloadLines = activeLines.map((line) => {
        const account = accountMap.get(Number(line.accountId));
        if (!account) throw new Error("Choose an account for every line.");
        return { id: line.id, accountId: account.id, amountUnits: decimalToUnits(line.amount, account.scale),
          valueUnits: decimalToUnits(line.value, valuationCurrency.scale), memo: line.memo,
          sourceAt: line.sourceAt?.trim() || null, tags: [] };
      });
      const foreignCurrencyIds = new Set(activeLines.map((line) => accountMap.get(Number(line.accountId))?.currencyId)
        .filter((currencyId): currencyId is number => currencyId != null && currencyId !== resolvedValuationCurrencyId));
      const ratesByCurrency = new Map((initialTransaction?.rates ?? [])
        .filter((rate) => rate.toCurrencyId === resolvedValuationCurrencyId
          && foreignCurrencyIds.has(rate.fromCurrencyId))
        .map((rate) => [rate.fromCurrencyId, { fromCurrencyId: rate.fromCurrencyId,
          toCurrencyId: rate.toCurrencyId, fromUnits: rate.fromUnits, toUnits: rate.toUnits }]));
      for (const line of activeLines) {
        if (line.rateSource !== "edited") continue;
        const account = accountMap.get(Number(line.accountId));
        if (!account || account.currencyId === resolvedValuationCurrencyId) continue;
        const rate = storedRateFromDecimal(line.rateDecimal, line.rateDirection,
          account.scale, valuationCurrency.scale);
        if (rate) ratesByCurrency.set(account.currencyId, { fromCurrencyId: account.currencyId,
          toCurrencyId: resolvedValuationCurrencyId, ...rate });
      }
      const saved = await api<{ transactionId: number }>(initialTransaction
        ? `/transactions/${initialTransaction.id}` : "/transactions",
        { method: initialTransaction ? "PATCH" : "POST", body: JSON.stringify({ description, transactionDate: date,
        valuationCurrencyId: resolvedValuationCurrencyId, lineItems: payloadLines,
        rates: [...ratesByCurrency.values()], post: true }) }, token);
      if (!initialTransaction) {
        setDescription(""); setDate(today()); setLines([
          blankLine(initialAccountId == null ? "" : String(initialAccountId)),
        ]);
      }
      if (isRegisterEdit) setSavedDraft({ description, date, valuationCurrencyId, lines: activeLines });
      setShowValuationDetails(false); await onSaved({ transactionId: saved.transactionId,
        lineItems: payloadLines.map((line) => ({ id: line.id, accountId: line.accountId })) });
    } catch (nextError) { setError(errorMessage(nextError)); }
    finally { setBusy(false); }
  }

  function splitSourceTime(line: EditableLine, index: number) {
    if (!line.accountId) return null;
    return <details className="split-source-time">
      <summary>{line.sourceAt?.trim() || "Source time (UTC)"}</summary>
      <input aria-label={`UTC source time for split ${index + 1}`} value={line.sourceAt ?? ""}
        placeholder="YYYY-MM-DDTHH:mm:ssZ"
        onChange={(event) => updateLine(index, { sourceAt: event.target.value })} />
    </details>;
  }

  function registerEditValueRow(line: EditableLine, index: number) {
    if (isExchange || !showValuationDetails || (line.autoBalance && !line.amount && !line.value)) return null;
    const lineAccount = accountMap.get(Number(line.accountId));
    const isNative = Boolean(lineAccount && lineAccount.currencyId === resolvedValuationCurrencyId);
    const amount = decimalParts(line.amount);
    const value = decimalParts(line.value);
    const isZeroValueAdjustment = Boolean(!isNative && lineAccount && amount && value
      && amount.units !== 0n && value.units === 0n);
    const valueCurrencyCode = valuationCurrency?.code ?? "value currency";
    const amountCurrencyCode = lineAccount?.currencyCode ?? "account currency";
    const rateUnits = exchangeRateUnits(line.rateDirection, valueCurrencyCode, amountCurrencyCode);
    const inverseRateUnits = exchangeRateUnits(oppositeRateDirection(line.rateDirection),
      valueCurrencyCode, amountCurrencyCode);
    return <tr className="register-inline-value-row" key={`value-${line.id ?? index}`}><td /><td colSpan={6}>
      <div className="register-inline-value-controls">
        <label>Value in {valueCurrencyCode}<input inputMode="decimal" disabled={isNative || line.autoBalance}
          value={line.value} onChange={(event) => updateLine(index, { value: event.target.value })} /></label>
        <label>Exchange rate<span className="rate-input-group"><input inputMode="decimal"
          placeholder={isZeroValueAdjustment ? "Not applicable" : undefined}
          value={isNative ? "1" : isZeroValueAdjustment ? "" : line.rateDecimal}
          disabled={!lineAccount || isNative || isZeroValueAdjustment || line.autoBalance}
          onChange={(event) => updateLineRate(index, event.target.value)} />
          <button type="button" className="rate-invert" disabled={!lineAccount || isNative || isZeroValueAdjustment || line.autoBalance}
            aria-label={`Exchange rate shown as ${rateUnits}; click to show ${inverseRateUnits} for line ${index + 1}`}
            onClick={() => invertLineRate(index)}><ExchangeRateFraction direction={line.rateDirection}
              valueCurrencyCode={valueCurrencyCode} amountCurrencyCode={amountCurrencyCode} /></button></span>
          {!isNative && lineAccount && !line.autoBalance && <small>{line.rateSource === "xrates"
            ? "Stored transaction rate (Xrates)" : line.rateSource === "edited"
              ? "Edited transaction rate" : "Implied by this line's amount and value"}</small>}</label>
        {!isNative && !isZeroValueAdjustment && !line.autoBalance && <label>Changing rate updates<select value={line.rateChanges}
          onChange={(event) => setLines((current) => current.map((candidate, candidateIndex) => candidateIndex === index
            ? { ...candidate, rateChanges: event.target.value as "amount" | "value" } : candidate))}>
          <option value="value">Value</option><option value="amount">Amount</option></select></label>}
      </div>
    </td></tr>;
  }

  if (isRegisterEdit) {
    return <>
      <tr className="register-entry-row register-edit-transaction-row register-transaction-card-header">
        <td><button type="button" className="register-date-edit" aria-label={`Edit date for transaction ${initialTransaction.id}`}
          aria-expanded={showDateEditor} onClick={() => setShowDateEditor((current) => !current)}>
          {formatRegisterDate(date)} <span aria-hidden="true">✎</span></button></td>
        <td className="register-description"><textarea aria-label="Transaction description" value={description}
          onChange={(event) => setDescription(event.target.value)} rows={2} />
          {onBrowseTag && <TransactionTags editor={tagEditor} token={token} onBrowse={onBrowseTag}
            transaction={initialTransaction} onRecurrence={onRecurrence} />}
          {evidenceFiles.map((evidence) => <button type="button" className="register-evidence-link"
            key={`${evidence.id}:${evidence.role ?? ""}`} onClick={() => void downloadEvidenceFile(evidence.downloadPath
              ?? `/api/evidence-files/${evidence.id}/content`, evidence.fileName, token)
              .catch((nextError) => setError(errorMessage(nextError)))}>
            {evidence.role === "purchase_breakdown" ? "Receipt breakdown" : "Evidence"} · {evidence.fileName}</button>)}</td>
        <td /><td />
        <td><span className="register-transaction-label">Transaction header</span></td>
        <td />
        <td>{date === initialTransaction.date ? knownBalanceAction : null}</td>
      </tr>
      {showDateEditor && <tr className="register-inline-date-row"><td colSpan={7}>
        <div className="register-inline-date-controls">
          <label>Ledger date<input type="date" required value={date}
            onChange={(event) => setDate(event.target.value)} /></label>
          <button type="button" className="link-button" onClick={() => setShowDateEditor(false)}>Done</button>
        </div>
      </td></tr>}
      {(isExchange ? visibleLines : activeLines.map((line, index) => ({ line, index }))).map(({ line, index }) => {
        const isSelectedAccountLine = line.id === initialLineItemId;
        const isThisAccount = Number(line.accountId) === initialAccountId;
        const links = paymentLinks.filter((link) => link.lineItemId === line.id);
        if (links.length) return <tr className="register-inline-line register-transaction-card-line" key={line.id}>
          <td><span className="register-line-marker" aria-hidden="true">↳</span></td>
          <td>{line.memo}
            {onBrowseTag && line.id != null && <TransactionTags editor={tagEditor} lineItemId={line.id} token={token}
              onBrowse={onBrowseTag} />}</td>
          <td className="amount">{isThisAccount ? line.amount : ""}</td>
          <td className="amount">{isThisAccount ? "" : line.amount}</td>
          <td title={fullNames.get(Number(line.accountId))}>{fullNames.get(Number(line.accountId))}
            <InvoiceLinksButton links={links} onOpen={onOpenInvoiceLinks} /></td>
          <td /><td />
        </tr>;
        return <Fragment key={line.id ?? `new-${index}`}>
          <tr className={`register-inline-line register-transaction-card-line ${isSelectedAccountLine ? "register-context-line" : ""} ${line.autoBalance ? "auto-balanced" : ""}`}>
            <td><span className="register-line-marker" aria-hidden="true">↳</span></td>
            <td>{exchangePostingLabel(index)}<input aria-label={`Memo for line ${index + 1}`} value={line.memo}
              onChange={(event) => updateLine(index, { memo: event.target.value })}
              placeholder={line.autoBalance ? "New line or balancing line" : isSelectedAccountLine ? "Memo for this account line" : "Memo"} />
              {splitSourceTime(line, index)}
              {onBrowseTag && line.id != null && <TransactionTags editor={tagEditor} lineItemId={line.id} token={token}
                onBrowse={onBrowseTag} />}</td>
            <td>{isThisAccount && registerMovementInput(line, index)}</td>
            <td>{!isThisAccount && registerMovementInput(line, index)}</td>
            <td><div className="split-account-field">
              <AccountCombobox label={`Account for line ${index + 1}`} value={line.accountId} clearOnType={false}
                choices={isExchange && exchangeRoleAt(index) === "fee" ? feeChoices : accountChoices} placeholder={line.autoBalance ? "Unassigned — choose account" : undefined}
                onChange={(accountId) => changeRegisterLineAccount(index, accountId)} />
              {!line.autoBalance && (!isSelectedAccountLine || (isExchange && shape != null
                && (shape.movements.length > 2 || shape.extra.some((entry) => entry.index === index))))
                && <button type="button" className="quiet"
                aria-label={`Remove line ${index + 1}`}
                onClick={() => setLines((current) => rebalanceLines(current.filter((_, lineIndex) => lineIndex !== index)))}>×</button>}
            </div>
              {exchangeSpreadChoice(index)}
              {line.suspenseFee?.amountSource === "reference" && <small role="status">{feeQuoteNotice}</small>}
              {line.suspenseFee?.amountSource === "stored" && <small>Filled from the split’s existing USD value.</small>}
              {isSelectedAccountLine && initialAccount && <small>Opened from {fullNames.get(initialAccount.id) ?? initialAccount.name}</small>}
              {line.autoBalance && line.value && <small>Automatic balancing posting to {line.accountId
                ? fullNames.get(Number(line.accountId)) ?? "the designated suspense account"
                : "the designated suspense account"}.</small>}</td>
            <td /><td />
          </tr>
          {registerEditValueRow(line, index)}
        </Fragment>;
      })}
      {isExchange && registerSpreadRow()}
      {isExchange && showValuationDetails && <tr className="register-inline-value-row"><td colSpan={7}>{exchangeRateControl()}</td></tr>}
      <tr className="register-inline-actions-row"><td className="register-inline-add-cell">
        {(!isExchange || !shape || shape.expenses.length === 0) && <button type="button" className="register-inline-add-line"
          onClick={isExchange && shape ? addFee : addBalancingLine}>
          <span aria-hidden="true">↳</span> {isExchange && shape ? "Add stated fee" : "Add line"}</button>}
      </td><td colSpan={6}>
        <div className="register-inline-actions">
          {error && <span className="register-inline-error">{error}</span>}
          {exchangeFormatAction()}
          {isExchange ? exchangeRateToggle() : <button type="button" className="secondary" aria-expanded={showValuationDetails}
            onClick={() => setShowValuationDetails((current) => !current)}>
            {showValuationDetails ? "Hide values, rates, currencies" : "Show values, rates, currencies"}</button>}
          {!isExchange && showValuationDetails && <label className="register-inline-currency">Transaction value currency<select required value={valuationCurrencyId}
            disabled={paymentLinks.length > 0}
            onChange={(event) => {
              const nextId = event.target.value ? Number(event.target.value) : "";
              setValuationCurrencyId(nextId);
              setLines((current) => rebalanceLines(current.map((candidate) =>
                synchronizeLine({ ...withFeeQuote(candidate), suspenseFee: undefined, rateSource: "implied" },
                  Number(nextId))), Number(nextId)));
            }}><option value="">Choose currency…</option>
            <CurrencyOptions currencies={currencies} accounts={accounts} /></select></label>}
          {onDelete && <button type="button" className="danger-button" disabled={busy} onClick={onDelete}>
            Delete transaction</button>}
          <div className="register-inline-save">
            <span className={`register-inline-status ${canSubmit ? "balanced" : "needs-attention"}`}>{liveStatus}</span>
            <button type="button" className="secondary" onClick={onCancel}>{dirty ? "Cancel" : "Close"}</button>
            <button type="button" className="primary" disabled={busy || !canSubmit} onClick={() => void submit()}>
              {busy ? "Saving…" : "Save changes"}</button>
          </div>
        </div>
      </td></tr>
    </>;
  }

  if (layout === "register") {
    const currentAccountAmounts = lines.filter((line) => Number(line.accountId) === initialAccountId
      && line.amount.trim() !== "").map((line) => line.amount);
    const currentAccountTotal = currentAccountAmounts.length > 0 ? sumDecimals(currentAccountAmounts) : null;
    return <>
    <tr className="register-new-transaction-row">
      <td><input type="date" aria-label="New transaction date" value={date}
        onChange={(event) => setDate(event.target.value)} /></td>
      <td className="register-description"><input autoFocus aria-label="New transaction description" value={description}
        onChange={(event) => setDescription(event.target.value)} placeholder="Description" /></td>
      <td className="amount">{initialAccount && currentAccountTotal
        ? signedAccountMovementDecimal(currentAccountTotal, initialAccount) : null}</td>
      <td /><td><span className="register-new-label">New transaction</span></td><td /><td />
    </tr>
    {visibleLines.map(({ line, index }) => {
      const lineAccount = accountMap.get(Number(line.accountId));
      const isThisAccount = Number(line.accountId) === initialAccountId;
      const isNative = Boolean(lineAccount && lineAccount.currencyId === resolvedValuationCurrencyId);
      const amount = decimalParts(line.amount);
      const value = decimalParts(line.value);
      const isZeroValueAdjustment = Boolean(!isNative && lineAccount && amount && value
        && amount.units !== 0n && value.units === 0n);
      const canChooseRateDirection = Boolean(lineAccount && !isNative && !isZeroValueAdjustment);
      const amountCurrencyCode = lineAccount?.currencyCode ?? "account currency";
      const valueCurrencyCode = valuationCurrency?.code ?? "value currency";
      const rateUnits = exchangeRateUnits(line.rateDirection, valueCurrencyCode, amountCurrencyCode);
      const inverseRateUnits = exchangeRateUnits(oppositeRateDirection(line.rateDirection),
        valueCurrencyCode, amountCurrencyCode);
      return <Fragment key={index}>
        <tr className={`register-inline-line ${line.autoBalance ? "auto-balanced" : ""}`}>
          <td><span className="register-line-marker" aria-hidden="true">↳</span></td>
          <td>{exchangePostingLabel(index)}<input aria-label={`Memo for line ${index + 1}`} value={line.memo}
            onChange={(event) => updateLine(index, { memo: event.target.value })} placeholder="Memo" />
            {splitSourceTime(line, index)}</td>
          <td>{isThisAccount && registerMovementInput(line, index)}</td>
          <td>{!isThisAccount && registerMovementInput(line, index)}</td>
          <td><div className="split-account-field">{index === 0 && initialAccount
            ? <span className="register-fixed-account">{fullNames.get(initialAccount.id) ?? initialAccount.name}</span>
            : <AccountCombobox label={`Account for line ${index + 1}`} value={line.accountId} clearOnType={false}
                choices={isExchange && exchangeRoleAt(index) === "fee" ? feeChoices : accountChoices} onChange={(accountId) => updateLine(index, { accountId })} />}
            <button type="button" className="quiet" aria-label={`Remove line ${index + 1}`}
              disabled={index === 0 || lines.length <= 1}
              onClick={() => setLines((current) => rebalanceLines(current.filter((_, lineIndex) => lineIndex !== index)))}>×</button>
          </div></td>
          <td /><td />
        </tr>
        {!isExchange && showValuationDetails && <tr className="register-inline-value-row"><td /><td colSpan={6}>
          <div className="register-inline-value-controls">
            <label>Value in {valueCurrencyCode}<input inputMode="decimal" disabled={isNative} value={line.value}
              onChange={(event) => updateLine(index, { value: event.target.value })} /></label>
            <label>Exchange rate<span className="rate-input-group"><input inputMode="decimal"
              placeholder={isZeroValueAdjustment ? "Not applicable" : undefined}
              value={isNative ? "1" : isZeroValueAdjustment ? "" : line.rateDecimal}
              disabled={isNative || isZeroValueAdjustment}
              onChange={(event) => updateLineRate(index, event.target.value)} />
              <button type="button" className="rate-invert" disabled={!canChooseRateDirection}
                aria-label={canChooseRateDirection
                  ? `Exchange rate shown as ${rateUnits}; click to show ${inverseRateUnits} for line ${index + 1}`
                  : `Exchange rate units for line ${index + 1}: ${rateUnits}`}
                onClick={() => invertLineRate(index)}><ExchangeRateFraction direction={line.rateDirection}
                  valueCurrencyCode={valueCurrencyCode} amountCurrencyCode={amountCurrencyCode} /></button></span></label>
            {!isNative && !isZeroValueAdjustment && <label>Changing rate updates<select value={line.rateChanges}
              onChange={(event) => setLines((current) => current.map((candidate, candidateIndex) => candidateIndex === index
                ? { ...candidate, rateChanges: event.target.value as "amount" | "value" } : candidate))}>
              <option value="value">Value</option><option value="amount">Amount</option></select></label>}
          </div>
        </td></tr>}
      </Fragment>;
    })}
    {isExchange && registerSpreadRow()}
    {isExchange && showValuationDetails && <tr className="register-inline-value-row"><td colSpan={7}>{exchangeRateControl()}</td></tr>}
    <tr className="register-inline-actions-row"><td /><td colSpan={6}>
      <div className="register-inline-actions">
        {(!isExchange || !shape || shape.expenses.length === 0) && <button type="button" className="secondary"
          onClick={isExchange && shape ? addFee : addBalancingLine}>{isExchange && shape ? "Add stated fee" : "＋ Add line"}</button>}
        {!isExchange && <label className="register-inline-currency">Value currency<select required value={valuationCurrencyId}
          onChange={(event) => {
            const nextId = event.target.value ? Number(event.target.value) : "";
            setValuationCurrencyId(nextId);
            setLines((current) => rebalanceLines(current.map((candidate) => synchronizeLine(candidate, Number(nextId))), Number(nextId)));
          }}><option value="">Choose currency…</option>
          <CurrencyOptions currencies={currencies} accounts={accounts} /></select></label>}
        {isExchange ? exchangeRateToggle() : <button type="button" className="link-button" aria-expanded={showValuationDetails}
          onClick={() => setShowValuationDetails((current) => !current)}>
          {showValuationDetails ? "Hide values & rates" : "Values & rates"}</button>}
        <span className={`register-inline-status ${canSubmit ? "balanced" : "needs-attention"}`}>{liveStatus}</span>
        {error && <span className="register-inline-error">{error}</span>}
        <button type="button" className="link-button" onClick={onCancel}>Cancel</button>
        <button type="button" className="primary" disabled={busy || !canSubmit} onClick={() => void submit()}>
          {busy ? "Validating…" : "Post transaction"}</button>
      </div>
    </td></tr>
  </>;
  }

  return <section className="composer">
    <form onSubmit={submit}>
      <div className="transaction-meta"><label>Date<input type="date" value={date} onChange={(event) => setDate(event.target.value)} /></label>
        <label>Description<input value={description} onChange={(event) => setDescription(event.target.value)} placeholder="What happened?" /></label>
        {!isExchange && <label>Value currency<select required value={valuationCurrencyId}
          onChange={(event) => {
            const nextId = event.target.value ? Number(event.target.value) : "";
            setValuationCurrencyId(nextId);
            setLines((current) => rebalanceLines(current.map((line) => synchronizeLine(line, Number(nextId))), Number(nextId)));
          }}>
          <option value="">Choose currency…</option>
          <CurrencyOptions currencies={currencies} accounts={accounts} /></select></label>}</div>
      <div className="transaction-editor-toolbar"><div><strong>{isExchange ? "Currency exchange" : "Transaction splits"}</strong>
        <small>{isExchange ? "One exchange rate determines the spread." : "Each row is one posting under this transaction."}</small></div>
        {exchangeFormatAction()}
        {isExchange ? exchangeRateToggle() : <button type="button" className="secondary" aria-expanded={showValuationDetails}
          onClick={() => setShowValuationDetails((current) => !current)}>
          {showValuationDetails ? "Hide values & rates" : "Show values & rates"}</button>}</div>
      {isExchange && showValuationDetails && exchangeRateControl()}
      <div className="line-editor transaction-split-group standard-transaction-splits"><div className="line-head"><span>Memo</span><span>Account</span><span>Debit</span><span>Credit</span></div>
        {visibleLines.map(({ line, index }) => {
          const account = accountMap.get(Number(line.accountId));
          const isNative = Boolean(account && account.currencyId === resolvedValuationCurrencyId);
          const amount = decimalParts(line.amount);
          const value = decimalParts(line.value);
          const isZeroValueAdjustment = Boolean(!isNative && account && amount && value
            && amount.units !== 0n && value.units === 0n);
          const canChooseRateDirection = Boolean(account && !isNative && !isZeroValueAdjustment);
          const amountCurrencyCode = account?.currencyCode ?? "account currency";
          const valueCurrencyCode = valuationCurrency?.code ?? "value currency";
          const rateUnits = exchangeRateUnits(line.rateDirection, valueCurrencyCode, amountCurrencyCode);
          const inverseRateUnits = exchangeRateUnits(oppositeRateDirection(line.rateDirection),
            valueCurrencyCode, amountCurrencyCode);
          return <div className={`transaction-split ${line.autoBalance ? "auto-balanced" : ""}`} key={index}><div className="line-grid">
            <div>{exchangePostingLabel(index)}<input value={line.memo} onChange={(event) => updateLine(index, { memo: event.target.value })} placeholder="Memo" />
              {splitSourceTime(line, index)}</div>
            <div className="split-account-field"><AccountCombobox label={`Account for split ${index + 1}`} value={line.accountId}
              choices={isExchange && exchangeRoleAt(index) === "fee" ? feeChoices : accountChoices} onChange={(accountId) => updateLine(index, { accountId })} />
              {exchangeSpreadChoice(index)}
              <button type="button" className="quiet" aria-label={`Remove split ${index + 1}`} disabled={lines.length <= 1}
                onClick={() => setLines((current) => rebalanceLines(current.filter((_, lineIndex) => lineIndex !== index)))}>×</button>
            </div>
            <input inputMode="decimal" aria-label={`Debit for line ${index + 1}`} value={amountForSide(line.amount, "debit")}
              onChange={(event) => updateLineAmount(index, "debit", event.target.value)} />
            <input inputMode="decimal" aria-label={`Credit for line ${index + 1}`} value={amountForSide(line.amount, "credit")}
              onChange={(event) => updateLineAmount(index, "credit", event.target.value)} />
          </div>
          {!isExchange && showValuationDetails && <div className="line-value-rate"><label>Value in {valuationCurrency?.code ?? "value currency"}
            <input inputMode="decimal" disabled={isNative} value={line.value}
              onChange={(event) => updateLine(index, { value: event.target.value })} /></label>
            <label>Exchange rate<span className="rate-input-group"><input inputMode="decimal"
              placeholder={isZeroValueAdjustment ? "Not applicable" : undefined}
              value={isNative ? "1" : isZeroValueAdjustment ? "" : line.rateDecimal}
              disabled={isNative || isZeroValueAdjustment} onChange={(event) => updateLineRate(index, event.target.value)} />
              <button type="button" className="rate-invert"
                disabled={!canChooseRateDirection}
                aria-label={canChooseRateDirection
                  ? `Exchange rate shown as ${rateUnits}; click to show ${inverseRateUnits} for line ${index + 1}`
                  : `Exchange rate units for line ${index + 1}: ${rateUnits}`}
                title={canChooseRateDirection ? `Show ${inverseRateUnits}` : undefined}
                onClick={() => invertLineRate(index)}><ExchangeRateFraction direction={line.rateDirection}
                  valueCurrencyCode={valueCurrencyCode} amountCurrencyCode={amountCurrencyCode} /></button></span>
              <small>{isZeroValueAdjustment
                ? "No exchange rate — zero-value quantity adjustment."
                : !account ? "Choose an account to set the rate units."
                : isNative ? `No conversion — amount and value are both ${valueCurrencyCode}.`
                : `Click the unit fraction to show ${inverseRateUnits}.`}</small>
              {!isNative && !isZeroValueAdjustment && <span className="rate-update-choice">Changing rate updates<select value={line.rateChanges}
                onChange={(event) => setLines((current) => current.map((candidate, candidateIndex) => candidateIndex === index
                  ? { ...candidate, rateChanges: event.target.value as "amount" | "value" } : candidate))}>
                <option value="value">value</option><option value="amount">amount</option></select></span>}</label></div>}
          </div>;
        })}
        {isExchange && <div className="transaction-split auto-balanced"><div className="line-grid">
          <span>Spread <small>Calculated</small></span><div>{spreadAccountField()}</div><span>{spreadAmount()}</span>
        </div></div>}
        {(!isExchange || !shape || shape.expenses.length === 0) && <button type="button" className="add-split-row"
          onClick={isExchange && shape ? addFee : addBalancingLine}><span>＋</span>
          {isExchange && shape ? "Add stated fee" : <>Add another split
            <small>The balancing debit or credit will be entered automatically</small></>}</button>}
      </div>
      <p className={`transaction-live-status ${canSubmit ? "balanced" : "needs-attention"}`}>{liveStatus}</p>
      {error && <p className="error">{error}</p>}
      <button className="primary" disabled={busy || !canSubmit}>{busy ? "Validating…"
        : initialTransaction ? "Save transaction" : "Validate and post"}</button>
    </form>
  </section>;
}

function MisfitEditor({ exception, accounts, currencies, token, importJobId, onSaved, onCancel }: {
  exception: TransactionImportException; accounts: Account[]; currencies: Currency[]; token: string;
  importJobId: string; onSaved: () => Promise<void>; onCancel: () => void;
}) {
  const fullNames = useMemo(() => accountFullNames(accounts), [accounts]);
  const initialAccountByFullName = useMemo(() => new Map(accounts.map((account) =>
    [fullNames.get(account.id) ?? account.name, account])), [accounts, fullNames]);
  const [records, setRecords] = useState<EditableImportRecord[]>(() => {
    const prepared = exception.canonical_records.map((record, index) => {
      const normalized = {
        ...record,
        transaction_external_id: String(record.transaction_external_id ?? exception.source_identity.transaction_external_id),
        line_external_id: record.line_external_id == null ? null : String(record.line_external_id),
        transaction_date: String(record.transaction_date ?? today()),
        transaction_at: record.transaction_at == null ? null : String(record.transaction_at),
        description: record.description == null ? null : String(record.description),
        valuation_currency_code: String(record.valuation_currency_code ?? "USD"),
        fee_account_full_name: record.fee_account_full_name == null ? null : String(record.fee_account_full_name),
        account_full_name: String(record.account_full_name ?? ""),
        amount_decimal: record.amount_decimal == null ? "" : String(record.amount_decimal),
        value_decimal: record.value_decimal == null ? null : String(record.value_decimal),
        memo: record.memo == null ? null : String(record.memo),
      };
      const account = initialAccountByFullName.get(normalized.account_full_name);
      if (account?.currencyCode === normalized.valuation_currency_code) normalized.value_decimal = normalized.amount_decimal;
      return { ...normalized, editorKey: `${normalized.line_external_id ?? "line"}-${index}`,
        rateDirection: "value-per-amount" as const,
        rateDecimal: lineRate(normalized, "value-per-amount"), rateChanges: "value" as const,
        autoBalance: false };
    });
    return prepared;
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [showValuationDetails, setShowValuationDetails] = useState(false);
  const postableAccounts = useMemo(() => accounts.filter((account) => !account.archivedAt && !account.placeholder)
    .map((account) => ({ account, fullName: fullNames.get(account.id) ?? account.name }))
    .sort((left, right) => left.fullName.localeCompare(right.fullName)), [accounts, fullNames]);
  const accountByFullName = useMemo(() => new Map(postableAccounts.map(({ account, fullName }) => [fullName, account])),
    [postableAccounts]);
  const accountChoices = useMemo(() => postableAccounts.map(({ account, fullName }) => ({
    value: fullName, label: fullName, currencyCode: account.currencyCode,
  })), [postableAccounts]);
  const first = records[0];

  function synchronizeRate(record: EditableImportRecord) {
    const account = accountByFullName.get(record.account_full_name);
    if (account?.currencyCode === record.valuation_currency_code) {
      return { ...record, value_decimal: record.amount_decimal, rateDecimal: "1" };
    }
    return { ...record, rateDecimal: lineRate(record, record.rateDirection) };
  }

  function rebalanceRecords(current: EditableImportRecord[]) {
    const balanceIndex = current.findIndex((record) => record.autoBalance);
    if (balanceIndex < 0) return current;
    const otherTotal = sumDecimals(current.filter((_, index) => index !== balanceIndex)
      .map((record) => record.value_decimal));
    if (otherTotal == null) return current;
    const value = negateDecimal(otherTotal);
    const target = current[balanceIndex];
    const account = accountByFullName.get(target.account_full_name);
    const rate = decimalParts(target.rateDecimal);
    let amount = value;
    if (account && account.currencyCode !== target.valuation_currency_code && rate && rate.units > 0n) {
      amount = target.rateDirection === "value-per-amount"
        ? decimalQuotientToScale(value, target.rateDecimal, account.scale) ?? target.amount_decimal
        : decimalProductToScale(value, target.rateDecimal, account.scale) ?? target.amount_decimal;
    }
    return current.map((record, index) => index === balanceIndex
      ? synchronizeRate({ ...record, amount_decimal: amount, value_decimal: value }) : record);
  }

  function updateTransaction(patch: Partial<Pick<CanonicalImportRecord,
    "transaction_date" | "transaction_at" | "description" | "valuation_currency_code" | "fee_account_full_name">>) {
    setRecords((current) => rebalanceRecords(current.map((record) => synchronizeRate({ ...record, ...patch }))));
  }

  function updateLine(index: number, patch: Partial<CanonicalImportRecord>) {
    const changesValue = Object.hasOwn(patch, "amount_decimal") || Object.hasOwn(patch, "value_decimal");
    setRecords((current) => rebalanceRecords(current.map((record, recordIndex) => recordIndex === index
      ? synchronizeRate({ ...record, ...patch, autoBalance: changesValue ? false : record.autoBalance }) : record)));
  }

  function updateLineAmount(index: number, side: "debit" | "credit", value: string) {
    setRecords((current) => rebalanceRecords(current.map((record, recordIndex) => {
      if (recordIndex !== index) return record;
      const amount = signedAmountForSide(side, value);
      const account = accountByFullName.get(record.account_full_name);
      const next = { ...record, amount_decimal: amount, autoBalance: false };
      if (account?.currencyCode === record.valuation_currency_code) next.value_decimal = amount;
      return synchronizeRate(next);
    })));
  }

  function updateLineValue(index: number, value: string) {
    setRecords((current) => rebalanceRecords(current.map((record, recordIndex) => recordIndex === index
      ? synchronizeRate({ ...record, value_decimal: value, autoBalance: false }) : record)));
  }

  function updateLineRate(index: number, rateDecimal: string) {
    setRecords((current) => rebalanceRecords(current.map((record, recordIndex) => {
      if (recordIndex !== index) return record;
      const valuationCurrency = currencies.find((currency) => currency.code === record.valuation_currency_code);
      const account = accountByFullName.get(record.account_full_name);
      if (record.rateChanges === "amount") {
        const calculatedAmount = record.rateDirection === "value-per-amount"
          ? decimalQuotientToScale(record.value_decimal ?? "", rateDecimal, account?.scale ?? 2)
          : decimalProductToScale(record.value_decimal ?? "", rateDecimal, account?.scale ?? 2);
        return { ...record, rateDecimal, amount_decimal: calculatedAmount ?? record.amount_decimal };
      }
      const calculatedValue = record.rateDirection === "value-per-amount"
        ? decimalProductToScale(record.amount_decimal, rateDecimal, valuationCurrency?.scale ?? 2)
        : decimalQuotientToScale(record.amount_decimal, rateDecimal, valuationCurrency?.scale ?? 2);
      return { ...record, rateDecimal, value_decimal: calculatedValue ?? record.value_decimal };
    })));
  }

  function invertLineRate(index: number) {
    setRecords((current) => rebalanceRecords(current.map((record, recordIndex) => {
      if (recordIndex !== index) return record;
      const rateDirection = oppositeRateDirection(record.rateDirection);
      return { ...record, rateDirection, rateDecimal: lineRate(record, rateDirection) };
    })));
  }

  function addSplit() {
    setRecords((current) => {
      const hasForeignLine = current.some((record) => {
        const account = accountByFullName.get(record.account_full_name);
        return account && account.currencyCode !== record.valuation_currency_code;
      });
      const currentTotal = hasForeignLine ? null
        : sumDecimals(current.map((record) => record.value_decimal), { ignoreBlank: true });
      const balancing = currentTotal == null ? "" : negateDecimal(currentTotal);
      return rebalanceRecords([...current.map((record) => ({ ...record, autoBalance: false })), {
      transaction_external_id: exception.source_identity.transaction_external_id,
      line_external_id: null,
      transaction_date: current[0]?.transaction_date ?? today(),
      transaction_at: current[0]?.transaction_at ?? null,
      description: current[0]?.description ?? null,
      valuation_currency_code: current[0]?.valuation_currency_code ?? "USD",
      fee_account_full_name: current[0]?.fee_account_full_name ?? null,
      account_full_name: "",
      amount_decimal: balancing,
      value_decimal: balancing,
      memo: null,
      editorKey: `new-${crypto.randomUUID()}`,
      rateDirection: "value-per-amount",
      rateDecimal: "",
      rateChanges: "value",
      autoBalance: !hasForeignLine,
    }]);
    });
  }

  const valueTotal = sumDecimals(records.map((record) => record.value_decimal));
  const hasForeignLine = records.some((record) => {
    const account = accountByFullName.get(record.account_full_name);
    return account && account.currencyCode !== record.valuation_currency_code;
  });
  const incompleteLine = records.findIndex((record) => {
    const account = accountByFullName.get(record.account_full_name);
    return !account || !decimalParts(record.amount_decimal)
      || (account.currencyCode === record.valuation_currency_code && !decimalParts(record.value_decimal));
  });
  const valueWithoutAmountLine = records.findIndex((record) => {
    const account = accountByFullName.get(record.account_full_name);
    const amount = decimalParts(record.amount_decimal);
    const value = decimalParts(record.value_decimal);
    return Boolean(account && account.currencyCode !== first?.valuation_currency_code && amount && value
      && amount.units === 0n && value.units !== 0n);
  });
  const signMismatchLine = records.findIndex((record) => {
    const amount = decimalParts(record.amount_decimal);
    const value = decimalParts(record.value_decimal);
    return Boolean(amount && value && amount.units !== 0n && value.units !== 0n
      && (amount.units < 0n) !== (value.units < 0n));
  });
  const invalidRateLine = records.findIndex((record) => {
    const account = accountByFullName.get(record.account_full_name);
    const amount = decimalParts(record.amount_decimal);
    const value = decimalParts(record.value_decimal);
    return Boolean(!hasForeignLine && account && account.currencyCode !== first?.valuation_currency_code
      && amount && value && amount.units !== 0n && value.units !== 0n
      && (!decimalParts(record.rateDecimal) || decimalParts(record.rateDecimal)!.units <= 0n));
  });
  const isQuantityAdjustment = (record: EditableImportRecord) => {
    const account = accountByFullName.get(record.account_full_name);
    const amount = decimalParts(record.amount_decimal);
    const value = decimalParts(record.value_decimal);
    return Boolean(account && account.currencyCode !== first?.valuation_currency_code && amount && value
      && amount.units !== 0n && value.units === 0n);
  };
  const singleLineQuantityAdjustment = records.length === 1 && isQuantityAdjustment(records[0]);
  const hasEnoughLines = records.length >= 2 || singleLineQuantityAdjustment;
  const removableIncompleteLine = records.length === 2 && incompleteLine >= 0
    && isQuantityAdjustment(records[incompleteLine === 0 ? 1 : 0]);
  const balanced = hasForeignLine || valueTotal === "0";
  const canSave = Boolean(first?.transaction_date && first?.valuation_currency_code && hasEnoughLines
    && incompleteLine < 0 && (hasForeignLine || valueWithoutAmountLine < 0)
    && (hasForeignLine || signMismatchLine < 0)
    && invalidRateLine < 0 && balanced);
  const liveStatus = removableIncompleteLine
    ? `Remove split ${incompleteLine + 1}; this zero-value quantity adjustment is valid with one split.`
    : incompleteLine >= 0 ? `Complete the account, amount, and value for split ${incompleteLine + 1}.`
    : !hasEnoughLines ? "Add a balancing split; only a zero-value quantity adjustment may contain one split."
    : valueWithoutAmountLine >= 0 && !hasForeignLine ? `Split ${valueWithoutAmountLine + 1} cannot have value without an amount.`
    : signMismatchLine >= 0 && !hasForeignLine ? `Amount and value must have the same debit or credit sign on split ${signMismatchLine + 1}.`
    : invalidRateLine >= 0 ? `Enter a positive exchange rate for split ${invalidRateLine + 1}.`
    : !balanced ? `Out of balance by ${valueTotal ?? "an invalid value"} ${first?.valuation_currency_code ?? ""}.`
    : hasForeignLine ? "Ready for Accounting to value foreign amounts from reference rates and check the transaction."
      : `Balanced in ${first?.valuation_currency_code ?? "the value currency"} and ready to revalidate.`;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!canSave) { setError(liveStatus); return; }
    setBusy(true); setError("");
    try {
      const corrected = records.map((record) => {
        const { editorKey: _editorKey, rateDecimal: _rateDecimal, rateDirection: _rateDirection,
          rateChanges: _rateChanges, autoBalance: _autoBalance, ...canonical } = record;
        return {
          ...canonical,
          description: canonical.description?.trim() || null,
          memo: canonical.memo?.trim() || null,
          line_external_id: canonical.line_external_id?.trim() || null,
          account_full_name: canonical.account_full_name.trim(),
          amount_decimal: canonical.amount_decimal.trim(),
          value_decimal: canonical.value_decimal == null || canonical.value_decimal.trim() === ""
            ? null : canonical.value_decimal.trim(),
        };
      });
      await api(`/transaction-import-jobs/${importJobId}/exceptions/${encodeURIComponent(exception.source_identity.transaction_external_id)}/retry`, {
        method: "POST",
        body: JSON.stringify({ retryId: crypto.randomUUID(), records: corrected }),
      }, token);
      await onSaved(); onCancel();
    } catch (nextError) { setError(errorMessage(nextError)); }
    finally { setBusy(false); }
  }

  if (!first) return null;
  return <form className="misfit-editor" onSubmit={submit}>
    <div className="misfit-meta">
      <label>Date<input type="date" required value={first.transaction_date}
        onChange={(event) => updateTransaction({ transaction_date: event.target.value })} /></label>
      <label>UTC time (optional)<input value={first.transaction_at ?? ""}
        onChange={(event) => updateTransaction({ transaction_at: event.target.value || null })}
        placeholder="YYYY-MM-DDTHH:mm:ssZ" /></label>
      <label>Description<input value={first.description ?? ""}
        onChange={(event) => updateTransaction({ description: event.target.value })} /></label>
      <label>Value currency<select required value={first.valuation_currency_code}
        onChange={(event) => updateTransaction({ valuation_currency_code: event.target.value })}>
        <CurrencyOptions currencies={currencies} accounts={accounts} valueBy="code" />
      </select></label>
      <label>Fee account (if applicable)<input value={first.fee_account_full_name ?? ""}
        onChange={(event) => updateTransaction({ fee_account_full_name: event.target.value || null })}
        placeholder="Expenses:Conversion Fees" /></label>
    </div>
    <div className="transaction-editor-toolbar"><div><strong>Transaction splits</strong>
      <small>Each indented row is one posting under this transaction.</small></div>
      <button type="button" className="secondary" aria-expanded={showValuationDetails}
        onClick={() => setShowValuationDetails((current) => !current)}>
        {showValuationDetails ? "Hide values & rates" : "Show values & rates"}</button></div>
    {showValuationDetails && <p className="transaction-editor-rule">Amount + value determine each line’s rate. A nonzero amount with zero value is a quantity-only adjustment and has no rate. When changing a rate, choose whether its amount or value should be recalculated.</p>}
    <div className="misfit-lines transaction-split-group">
      <div className="misfit-line-head"><span>Memo</span><span>Account</span><span>Debit</span><span>Credit</span><span /></div>
      {records.map((record, index) => {
        const selectedAccount = accountByFullName.get(record.account_full_name);
        const amountCurrencyCode = selectedAccount?.currencyCode ?? "account currency";
        const isNative = selectedAccount?.currencyCode === first.valuation_currency_code;
        const amount = decimalParts(record.amount_decimal);
        const value = decimalParts(record.value_decimal);
        const isZeroValueAdjustment = Boolean(!isNative && selectedAccount && amount && value
          && amount.units !== 0n && value.units === 0n);
        const canChooseRateDirection = Boolean(selectedAccount && !isNative && !isZeroValueAdjustment);
        const rateIsInvalid = !isZeroValueAdjustment && record.rateDecimal.trim() !== ""
          && (!decimalParts(record.rateDecimal) || decimalParts(record.rateDecimal)!.units <= 0n);
        const hasDifferentRate = !isNative && !isZeroValueAdjustment && Boolean(selectedAccount)
          && records.some((candidate, candidateIndex) =>
          candidateIndex !== index
          && accountByFullName.get(candidate.account_full_name)?.currencyCode === selectedAccount?.currencyCode
          && !sameLineRate(record, candidate));
        const rateUnits = exchangeRateUnits(record.rateDirection, first.valuation_currency_code, amountCurrencyCode);
        const inverseRateUnits = exchangeRateUnits(oppositeRateDirection(record.rateDirection),
          first.valuation_currency_code, amountCurrencyCode);
        return <div className={`misfit-line-wrapper ${record.autoBalance ? "auto-balanced" : ""}`} key={record.editorKey}>
          <div className="misfit-line">
            <input value={record.memo ?? ""} onChange={(event) => updateLine(index, { memo: event.target.value })} placeholder="Memo" />
            <AccountCombobox label={`Account for imported split ${index + 1}`} value={record.account_full_name}
              choices={accountChoices} onChange={(accountFullName) => updateLine(index, { account_full_name: accountFullName })} />
            <input inputMode="decimal" aria-label={`Debit for imported line ${index + 1}`}
              value={amountForSide(record.amount_decimal, "debit")}
              onChange={(event) => updateLineAmount(index, "debit", event.target.value)} />
            <input inputMode="decimal" aria-label={`Credit for imported line ${index + 1}`}
              value={amountForSide(record.amount_decimal, "credit")}
              onChange={(event) => updateLineAmount(index, "credit", event.target.value)} />
            <button type="button" className="quiet" aria-label="Remove split" disabled={records.length === 1}
              onClick={() => setRecords((current) => rebalanceRecords(current.filter((_, recordIndex) => recordIndex !== index)))}>×</button>
          </div>
          {showValuationDetails && <div className={`line-value-rate ${hasDifferentRate ? "different-rate" : ""}`}>
            <label>Value in {first.valuation_currency_code}
              <input inputMode="decimal" disabled={isNative} value={record.value_decimal ?? ""}
                onChange={(event) => updateLineValue(index, event.target.value)} />
            </label>
            <label>Exchange rate
              <span className="rate-input-group"><input inputMode="decimal"
                disabled={isNative || isZeroValueAdjustment}
                placeholder={isZeroValueAdjustment ? "Not applicable" : undefined}
                aria-invalid={rateIsInvalid || undefined}
                value={isNative ? "1" : isZeroValueAdjustment ? "" : record.rateDecimal}
                onChange={(event) => updateLineRate(index, event.target.value)} />
                <button type="button" className="rate-invert"
                  disabled={!canChooseRateDirection}
                  aria-label={canChooseRateDirection
                    ? `Exchange rate shown as ${rateUnits}; click to show ${inverseRateUnits} for line ${index + 1}`
                    : `Exchange rate units for line ${index + 1}: ${rateUnits}`}
                  title={canChooseRateDirection ? `Show ${inverseRateUnits}` : undefined}
                  onClick={() => invertLineRate(index)}><ExchangeRateFraction direction={record.rateDirection}
                    valueCurrencyCode={first.valuation_currency_code} amountCurrencyCode={amountCurrencyCode} /></button></span>
              <small>{isZeroValueAdjustment
                ? "No exchange rate — zero-value quantity adjustment."
                : !selectedAccount ? "Choose an account to set the rate units."
                : isNative ? `No conversion — amount and value are both ${first.valuation_currency_code}.`
                : `Click the unit fraction to show ${inverseRateUnits}.`}</small>
              {!isNative && !isZeroValueAdjustment && <span className="rate-update-choice">Changing rate updates
                <select aria-label={`Exchange-rate update target for line ${index + 1}`} value={record.rateChanges}
                  onChange={(event) => setRecords((current) => current.map((candidate, candidateIndex) => candidateIndex === index
                    ? { ...candidate, rateChanges: event.target.value as "amount" | "value" } : candidate))}>
                  <option value="value">value</option><option value="amount">amount</option>
                </select>
              </span>}
            </label>
            {hasDifferentRate && <p className="rate-note">This line uses a different {selectedAccount?.currencyCode} rate.</p>}
            {rateIsInvalid && <p>Enter a positive exchange rate.</p>}
          </div>}
        </div>;
      })}
      <button type="button" className="add-split-row" onClick={addSplit}><span>＋</span>
        Add another split <small>The balancing debit or credit will be entered automatically</small></button>
    </div>
    <p className={`transaction-live-status ${canSave ? "balanced" : "needs-attention"}`}>{liveStatus}</p>
    <div className="misfit-editor-actions">
      <button type="button" className="link-button" onClick={onCancel}>Cancel</button>
      <button className="primary" disabled={busy || !canSave}>{busy ? "Checking…" : "Save correction"}</button>
    </div>
    {error && <p className="error">{error}</p>}
  </form>;
}

function ImportRestartDialog({ job, token, onClose, onRestarted }: {
  job: TransactionImportJob; token: string; onClose: () => void; onRestarted: () => Promise<void>;
}) {
  const [preview, setPreview] = useState<ImportRestartPreview | null>(null);
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    api<ImportRestartPreview>(`/transaction-import-jobs/${job.import_job_id}/restart-preview`, {
      method: "POST", body: "{}",
    }, token).then(setPreview).catch((nextError) => setError(errorMessage(nextError))).finally(() => setBusy(false));
  }, [job.import_job_id, token]);

  async function restart() {
    if (!preview || confirmation !== "RESTART IMPORT") return;
    setBusy(true); setError("");
    try {
      await api(`/transaction-import-jobs/${job.import_job_id}/restart-commit`, {
        method: "POST", body: JSON.stringify({
          restartPlanId: preview.restartPlanId, previewDigest: preview.previewDigest,
        }),
      }, token);
      await onRestarted(); onClose();
    } catch (nextError) { setError(errorMessage(nextError)); }
    finally { setBusy(false); }
  }

  return <TransactionEditorModal eyebrow="Import data"
    title={`Restart ${job.source_file.name ?? job.source_system}`} onClose={onClose}>
    {busy && !preview && <p className="muted">Preparing an exact restart preview…</p>}
    {preview && <>
      <p className="deletion-explanation">This removes the import job and only the ledger transactions it created. Transactions this import reused are preserved, as are all accounts and currencies.</p>
      <div className="deletion-summary">
        <div><span>Import records</span><strong>{preview.summary.importItemCount}</strong></div>
        <div><span>Created transactions removed</span><strong>{preview.summary.createdTransactionCount}</strong></div>
        <div><span>Reused transactions preserved</span><strong>{preview.summary.preservedReusedTransactionCount}</strong></div>
        <div><span>Line items removed</span><strong>{preview.summary.lineItemCount}</strong></div>
      </div>
      <label>Type <code>RESTART IMPORT</code> to confirm
        <input autoComplete="off" value={confirmation} onChange={(event) => setConfirmation(event.target.value)} />
      </label>
      <div className="destructive-actions"><button type="button" className="link-button" onClick={onClose}>Cancel</button>
        <button type="button" className="danger-button" disabled={busy || confirmation !== "RESTART IMPORT"}
          onClick={() => void restart()}>{busy ? "Restarting…" : "Remove this import and start over"}</button></div>
    </>}
    {error && <p className="error">{error}</p>}
  </TransactionEditorModal>;
}

function ImportMisfits({ jobs, accounts, currencies, token, onChanged }: {
  jobs: TransactionImportJob[]; accounts: Account[]; currencies: Currency[]; token: string;
  onChanged: () => Promise<void>;
}) {
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [job, setJob] = useState<TransactionImportJob | null>(null);
  const [exceptions, setExceptions] = useState<TransactionImportException[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [editingExternalId, setEditingExternalId] = useState<string | null>(null);
  const [filter, setFilter] = useState("unresolved");
  const [preview, setPreview] = useState<TransactionImportJob | null>(null);
  const [restartOpen, setRestartOpen] = useState(false);
  const [busy, setBusy] = useState<"load" | "preview" | "commit" | "exclude" | "">("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (selectedJobId && jobs.some((candidate) => candidate.import_job_id === selectedJobId)) return;
    setSelectedJobId(jobs.find((candidate) => candidate.progress.transaction_totals.exceptions > 0)?.import_job_id
      ?? jobs[0]?.import_job_id ?? null);
  }, [jobs, selectedJobId]);

  async function load(append = false) {
    if (!selectedJobId) { setJob(null); setExceptions([]); setNextCursor(null); return; }
    setBusy("load"); setError("");
    try {
      if (!append) {
        setJob(null); setExceptions([]); setNextCursor(null);
        const jobResult = await api<{ job: TransactionImportJob }>(`/transaction-import-jobs/${selectedJobId}`, {}, token);
        setJob(jobResult.job);
      }
      const cursor = append ? nextCursor : null;
      const suffix = cursor ? `?limit=100&cursor=${encodeURIComponent(cursor)}` : "?limit=100";
      const page: { job: { exceptions: TransactionImportException[]; next_cursor: string | null } } =
        await api(`/transaction-import-jobs/${selectedJobId}/exceptions${suffix}`, {}, token);
      setExceptions((current) => append ? [...current, ...page.job.exceptions] : page.job.exceptions);
      setNextCursor(page.job.next_cursor);
    } catch (nextError) { setError(errorMessage(nextError)); }
    finally { setBusy(""); }
  }

  useEffect(() => { void load(); }, [selectedJobId]);

  async function changed() {
    setPreview(null);
    await onChanged();
    await load();
  }

  async function exclude(exception: TransactionImportException) {
    const reason = window.prompt("Why should this source transaction remain outside the ledger?");
    if (!reason?.trim() || !selectedJobId) return;
    setBusy("exclude"); setError("");
    try {
      await api(`/transaction-import-jobs/${selectedJobId}/exceptions/${encodeURIComponent(exception.source_identity.transaction_external_id)}/exclude`, {
        method: "POST",
        body: JSON.stringify({ exclusionId: crypto.randomUUID(), reason: reason.trim() }),
      }, token);
      await changed();
    } catch (nextError) { setError(errorMessage(nextError)); }
    finally { setBusy(""); }
  }

  async function preparePreview() {
    if (!selectedJobId) return;
    setBusy("preview"); setError("");
    try {
      const result = await api<{ job: TransactionImportJob }>(`/transaction-import-jobs/${selectedJobId}/preview`, {
        method: "POST", body: "{}",
      }, token);
      setPreview(result.job); setJob(result.job);
    } catch (nextError) { setError(errorMessage(nextError)); }
    finally { setBusy(""); }
  }

  async function commitPreview() {
    if (!selectedJobId || !preview?.preview_digest || !preview.ready_to_commit) return;
    const pending = preview.progress.transaction_totals.pending_commit;
    if (!window.confirm(`Add ${pending} imported transaction${pending === 1 ? "" : "s"} to the ledger now? Transactions already in the ledger will not be duplicated.`)) return;
    setBusy("commit"); setError("");
    try {
      await api(`/transaction-import-jobs/${selectedJobId}/commit`, {
        method: "POST", body: JSON.stringify({ previewDigest: preview.preview_digest }),
      }, token);
      setPreview(null); await changed();
    } catch (nextError) { setError(errorMessage(nextError)); }
    finally { setBusy(""); }
  }

  const errorCodes = [...new Set(exceptions.flatMap((exception) => exception.error_codes))].sort();
  const visible = exceptions.filter((exception) => filter === "all"
    || filter === exception.resolution.status || exception.error_codes.includes(filter));
  const editingException = exceptions.find((exception) =>
    exception.source_identity.transaction_external_id === editingExternalId) ?? null;

  return <section className="misfits-page card">
    <div className="section-heading misfits-heading"><div><p className="eyebrow">Import holding area</p>
      <h2>Import misfits</h2><p>Imported transactions that need correction. Fix them here, then add them to the ledger.</p></div>
      {jobs.length > 0 && <div className="misfit-heading-actions">
        {jobs.length > 1 && <select aria-label="Import job" value={selectedJobId ?? ""}
          onChange={(event) => { setSelectedJobId(event.target.value); setPreview(null); }}>
          {jobs.map((candidate) => <option key={candidate.import_job_id} value={candidate.import_job_id}>
            {candidate.source_file.name ?? candidate.source_system} · {candidate.progress.transaction_totals.unresolved_exceptions} unresolved
          </option>)}
        </select>}
        {job && <button type="button" className="danger-link" disabled={Boolean(busy)}
          onClick={() => setRestartOpen(true)}>Restart this import</button>}
      </div>}
    </div>
    {!jobs.length && <p className="misfits-empty">No transaction import jobs yet.</p>}
    {error && <p className="error">{error}</p>}
    {busy === "load" && !job && <p className="misfits-empty">Loading import job…</p>}
    {job && <>
      <div className="misfit-job-summary">
        <div><span>Source</span><strong>{job.source_file.name ?? job.source_system}</strong><small>{job.source_system}</small></div>
        <div><span>Ready for ledger</span><strong>{job.progress.transaction_totals.pending_commit}</strong><small>{job.progress.pending_commit_records} source records</small></div>
        <div><span>In ledger</span><strong>{job.progress.transaction_totals.previously_committed}</strong><small>{job.progress.previously_committed_records} source records</small></div>
        <div><span>Unresolved</span><strong>{job.progress.transaction_totals.unresolved_exceptions}</strong><small>{job.progress.exception_record_totals.unresolved} source records</small></div>
        <div><span>Excluded</span><strong>{job.progress.transaction_totals.excluded}</strong><small>{job.progress.exception_record_totals.excluded} source records</small></div>
      </div>
      <p className="reconciliation-equation">{job.progress.equation}</p>
      <div className="misfit-commit-panel">
        <div><strong>{job.progress.transaction_totals.pending_commit > 0 ? "Source data received" : "No ledger additions ready"}</strong>
          <span>All source data is in Accounting. {job.progress.transaction_totals.pending_commit} transactions are ready for the ledger; {job.progress.transaction_totals.exceptions} are here for correction.</span></div>
        {!preview && job.progress.transaction_totals.pending_commit > 0 ? <button className="secondary" disabled={Boolean(busy) || job.job_status === "committed"}
          onClick={() => void preparePreview()}>{busy === "preview" ? "Preparing…" : "Review ledger addition"}</button>
          : preview?.ready_to_commit ? <button className="primary" disabled={Boolean(busy)} onClick={() => void commitPreview()}>
            {busy === "commit" ? "Adding…" : `Add ${preview.progress.transaction_totals.pending_commit} to ledger`}
          </button> : null}
      </div>
      {preview && <div className="preview-notice"><strong>{preview.ready_to_commit ? "Ready to add." : "Needs correction."}</strong><span>{preview.ready_to_commit ? preview.commit_scope : "Correct unresolved Import misfits before adding transactions to the ledger."}</span></div>}
      <div className="misfit-filters">
        {[{ value: "unresolved", label: "Unresolved" }, { value: "excluded", label: "Excluded" },
          { value: "all", label: "All" }, ...errorCodes.map((code) => ({ value: code, label: code.replaceAll("_", " ") }))]
          .map((option) => <button key={option.value} className={filter === option.value ? "active" : ""}
            onClick={() => setFilter(option.value)}>{option.label}</button>)}
      </div>
      {busy === "load" && <p className="misfits-empty">Loading import exceptions…</p>}
      <div className="misfit-list">{visible.map((exception) => {
        const externalId = exception.source_identity.transaction_external_id;
        return <article className={`misfit-card ${exception.resolution.status}`} key={externalId}>
          <div className="misfit-card-heading"><div><div className="misfit-code-list">
            {exception.error_codes.map((code) => <span key={code}>{code.replaceAll("_", " ")}</span>)}
            {exception.resolution.status === "excluded" && <span className="excluded-label">EXCLUDED</span>}
          </div><h3>{exception.transaction_context.description || "Undescribed transaction"}</h3>
            <p>{exception.transaction_context.transactionDate} · {exception.transaction_context.valuationCurrencyCode} · {exception.canonical_records.length} canonical line{exception.canonical_records.length === 1 ? "" : "s"}</p></div>
            <code title={externalId}>{externalId}</code></div>
          {exception.errors.map((entry) => <p className="misfit-error-message" key={`${entry.code}-${entry.message}`}>
            <strong>{entry.code}</strong> {entry.message}
            {entry.details != null && <code>{JSON.stringify(entry.details)}</code>}
          </p>)}
          {exception.resolution.status === "excluded" && <p className="exclusion-reason">
            Excluded: {exception.resolution.reason} {exception.resolution.resolved_at && <small>· {new Date(exception.resolution.resolved_at).toLocaleString()}</small>}
          </p>}
          <div className="misfit-source-lines">{exception.canonical_records.map((record, index) => <div key={index}>
            <span>{record.account_full_name}</span><strong>{record.amount_decimal}</strong>
            <small>{record.memo || "No memo"}{record.value_decimal != null && ` · value ${record.value_decimal}`}</small>
          </div>)}</div>
          <details className="misfit-source-identity"><summary>Complete source identity</summary>
            <dl><dt>Source system</dt><dd>{exception.source_identity.source_system}</dd>
              <dt>Source file</dt><dd>{exception.source_identity.source_file.name ?? "Unnamed source"}</dd>
              <dt>File SHA-256</dt><dd><code>{exception.source_identity.source_file.sha256}</code></dd>
              <dt>Transaction ID</dt><dd><code>{externalId}</code></dd>
              <dt>Line IDs</dt><dd>{exception.source_identity.line_external_ids.map((id) => id ?? "(none)").join(", ")}</dd></dl>
          </details>
          <div className="misfit-actions"><button className="secondary" onClick={() => setEditingExternalId(externalId)}>
              {exception.resolution.status === "excluded" ? "Reopen and correct" : "Fix transaction"}</button>
              {exception.resolution.status === "unresolved" && <button className="danger-link" disabled={Boolean(busy)}
                onClick={() => void exclude(exception)}>Exclude with reason</button>}</div>
        </article>;
      })}
        {!visible.length && busy !== "load" && <p className="misfits-empty">No exceptions match this view.</p>}
      </div>
      {nextCursor && <button type="button" className="secondary" disabled={Boolean(busy)}
        onClick={() => void load(true)}>{busy === "load" ? "Loading…" : "Load 100 more"}</button>}
    </>}
    {job && editingException && <TransactionEditorModal eyebrow="Import correction"
      title={editingException.transaction_context.description || "Edit transaction"}
      onClose={() => setEditingExternalId(null)}>
      <MisfitEditor key={editingException.source_identity.transaction_external_id}
        exception={editingException} accounts={accounts} currencies={currencies} token={token}
        importJobId={job.import_job_id} onSaved={changed} onCancel={() => setEditingExternalId(null)} />
    </TransactionEditorModal>}
    {job && restartOpen && <ImportRestartDialog job={job} token={token} onClose={() => setRestartOpen(false)}
      onRestarted={async () => {
        setPreview(null); setJob(null); setExceptions([]); setNextCursor(null); setEditingExternalId(null);
        setSelectedJobId(null); await onChanged();
      }} />}
  </section>;
}

type OpenPaymentPicker = {
  target: InvoicePaymentTarget; onChoose: (credit: InvoicePaymentCredit) => void;
};

function InvoiceLinksButton({ links, onOpen }: {
  links: LedgerInvoiceLink[]; onOpen?: (links: LedgerInvoiceLink[]) => void;
}) {
  if (!links.length || !onOpen) return null;
  return <button type="button" className="ledger-invoice-link link-button" onClick={(event) => {
    event.stopPropagation();
    onOpen(links);
  }}>{links.length === 1 ? `Open invoice #${links[0].invoiceNumber}` : "Open linked invoices"}</button>;
}

function Ledger({ accounts, ledgerRevision, selected, onClearSelection, onOpenInRegister, onVerify, onDelete, verification,
  token, paymentPicker, onOpenInvoiceLinks, onBrowseTag, onRecurrence, onLookAhead, recurrenceRevision }: {
  accounts: Account[];
  ledgerRevision: number; selected: TransactionDetail | null; onClearSelection: () => void;
  onOpenInRegister: (transaction: TransactionDetail) => void; onVerify: () => void;
  onDelete: (id: number) => void; verification: string;
  token: string; paymentPicker: OpenPaymentPicker | null;
  onOpenInvoiceLinks: (links: LedgerInvoiceLink[]) => void;
  onBrowseTag: (tag: LedgerTag) => void;
  onRecurrence: (request: RecurrenceRequest) => void;
  onLookAhead: () => void;
  recurrenceRevision: number;
}) {
  type SearchPage = { transactions: TransactionDetail[]; nextCursor: string | null };
  const [text, setText] = useState("");
  const [query, setQuery] = useState<{ text: string } | null>(null);
  const [search, setSearch] = useState<SearchPage | null>(null);
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchError, setSearchError] = useState("");
  const [catalog, setCatalog] = useState<LedgerTag[]>([]);
  const [tagsRevision, setTagsRevision] = useState(0);
  const [tagError, setTagError] = useState("");
  const searchController = useRef<AbortController | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setTagError("");
    void api<{ tags: LedgerTag[] }>("/transaction-tags", { signal: controller.signal }, token)
      .then((result) => setCatalog(result.tags))
      .catch((error) => { if (!controller.signal.aborted) setTagError(errorMessage(error)); });
    return () => controller.abort();
  }, [token, tagsRevision, recurrenceRevision]);
  async function findTransactions(text: string, signal: AbortSignal, cursor?: string) {
    setSearchError("");
    setSearchBusy(true);
    try {
      const params = new URLSearchParams({ text, view: "group" });
      if (cursor) params.set("cursor", cursor);
      const result = await api<SearchPage>(`/transactions?${params}`, { signal }, token);
      if (signal.aborted) return;
      setSearch((current) => {
        if (!cursor || !current) return result;
        const displayedIds = new Set(current.transactions.map(({ id }) => id));
        return { ...result, transactions: [...current.transactions,
          ...result.transactions.filter(({ id }) => !displayedIds.has(id))] };
      });
    } catch (error) { if (!signal.aborted) setSearchError(errorMessage(error)); }
    finally { if (!signal.aborted) setSearchBusy(false); }
  }
  useEffect(() => {
    if (!query) return;
    const controller = new AbortController();
    searchController.current = controller;
    setSearch(null);
    void findTransactions(query.text, controller.signal);
    return () => { controller.abort(); searchController.current = null; };
  }, [query, token, ledgerRevision, recurrenceRevision]);

  function submitSearch(text: string) {
    searchController.current?.abort();
    onClearSelection();
    setSearch(null);
    setSearchError("");
    setSearchBusy(Boolean(text));
    setQuery(text ? { text } : null);
  }

  function renderTransaction(transaction: TransactionDetail) {
    return <LedgerTransactionDetail key={transaction.id} transaction={transaction} accounts={accounts} token={token}
      paymentPicker={paymentPicker} onOpenInvoiceLinks={onOpenInvoiceLinks}
      onOpenInRegister={onOpenInRegister} onDelete={onDelete} onBrowseTag={onBrowseTag} matchedTagId={null}
      onRecurrence={onRecurrence} onTagsChanged={() => setTagsRevision((revision) => revision + 1)} />;
  }
  return <section className="ledger card"><div className="section-heading"><div><p className="eyebrow">Ledger</p><h2>Search</h2></div>
    <div className="invoice-actions">
      <button type="button" className="secondary" onClick={onLookAhead}>Look ahead</button>
      <button className="secondary" onClick={onVerify}>Verify ledger</button>
    </div></div>{verification && <p className="verification">{verification}</p>}
    <div className="ledger-search-controls">
    <form className="invoice-inline-form" onSubmit={(event) => { event.preventDefault(); submitSearch(text.trim()); }}>
      <label>Search all transactions<input type="search" value={text} maxLength={255}
        placeholder="Description or line-item memo"
        onChange={(event) => setText(event.target.value)} /></label>
      <button type="submit" className="secondary" disabled={!text.trim() && !query}>Search</button>
      {query && <button type="button" className="secondary"
        onClick={() => { setText(""); submitSearch(""); }}>Clear search</button>}
    </form>
    <label>Browse tag<select value="" onChange={(event) => {
      const tag = catalog.find((entry) => entry.id === Number(event.target.value));
      if (tag) onBrowseTag(tag);
    }}>
      <option value="">Choose a tag…</option>
      {catalog.map((tag) => <option key={tag.id} value={tag.id}>{tagName(tag)}</option>)}
    </select></label></div>
    {tagError && <p className="error" role="alert">{tagError}</p>}
    {query ? <>
      {Boolean(search?.transactions.length) && <div className="ledger-search-results">
        {search?.transactions.map(renderTransaction)}
      </div>}
      {searchBusy && <p role="status">Searching transactions…</p>}
      {searchError && <p className="error" role="alert">{searchError}</p>}
      {!searchBusy && !searchError && search?.transactions.length === 0 && <p className="muted">No matching transactions.</p>}
      {search?.nextCursor && <button type="button" className="secondary" disabled={searchBusy}
        onClick={() => {
          if (searchController.current && search.nextCursor) {
            void findTransactions(query.text, searchController.current.signal, search.nextCursor);
          }
        }}>More results</button>}
    </> : selected && <div className="ledger-search-results">{renderTransaction(selected)}</div>}
  </section>;
}

function LedgerTransactionDetail({ transaction: selected, accounts, token, paymentPicker, onOpenInvoiceLinks,
  onOpenInRegister, onDelete, onBrowseTag, matchedTagId, onTagsChanged, onRecurrence, group }: {
  transaction: TransactionDetail; accounts: Account[]; token: string; paymentPicker: OpenPaymentPicker | null;
  onOpenInvoiceLinks: (links: LedgerInvoiceLink[]) => void;
  onOpenInRegister: (transaction: TransactionDetail) => void; onDelete: (id: number) => void;
  onBrowseTag: (tag: LedgerTag) => void; matchedTagId: number | null; onTagsChanged: () => void;
  onRecurrence: (request: RecurrenceRequest) => void;
  group?: { account?: Account };
}) {
  const tagEditor = useTransactionTags(selected, token, onTagsChanged);
  const invoiceLinks = selected.invoiceLinks ?? [];
  const invoicePosting = invoiceLinks.find((link) => link.kind === "posting");
  const headerActions = <div className="detail-actions"><span>#{selected.id}</span>
      {invoicePosting ? <InvoiceLinksButton links={[invoicePosting]} onOpen={onOpenInvoiceLinks} />
        : <button type="button" className="secondary" onClick={() => onOpenInRegister(selected)}>Open in register</button>}
      {!invoiceLinks.length && <button type="button" className="danger-link"
        onClick={() => onDelete(selected.id)}>Delete transaction</button>}</div>;
  const headerTags = <TransactionTags editor={tagEditor} token={token} onBrowse={onBrowseTag} matchedTagId={matchedTagId}
    transaction={selected} onRecurrence={onRecurrence} />;
  const lineDetails = (line: DisplayLine) => <>
      <InvoiceLinksButton links={invoiceLinks.filter((link) => link.lineItemId === line.id)} onOpen={onOpenInvoiceLinks} />
      <TransactionTags editor={tagEditor} lineItemId={line.id} token={token} onBrowse={onBrowseTag} matchedTagId={matchedTagId} />
    </>;
  const lineActions = (line: DisplayLine) => paymentPicker && selected.state === "posted"
      && isInvoiceDeposit(paymentPicker.target, accounts.find((account) => account.id === line.accountId), line.amountUnits)
      && <LedgerInvoicePaymentPicker {...paymentPicker} lineItemId={line.id} token={token} />;
  if (group) return <GroupedLedgerTransaction transaction={selected} account={group.account} accounts={accounts}
    descriptionDetails={<>{headerTags}{headerActions}</>} lineDetails={lineDetails} lineActions={lineActions} />;
  return <TransactionDetailView transaction={selected} headerActions={headerActions} headerContent={headerTags}
    lineDetails={lineDetails} lineActions={lineActions} />;
}

type AccountRegisterRow =
  | { kind: "entry"; date: string; order: number; entry: AccountLedgerEntry;
      totalAmountUnits: string; currentAccountLineCount: number; reconciledLineCount: number;
      reconciledThrough: string | null; projectedBalanceUnits: string }
  | { kind: "import"; date: string; order: number; importPlanId: string;
      row: TransactionImportReview["rows"][number]; amountUnits: string; projectedBalanceUnits: string }
  | { kind: "assertion"; date: string; order: number; assertion: BalanceAssertion;
      projectedBalanceUnits: string };

type RegisterSortKey = "date" | "description" | "thisAccount" | "runningBalance"
  | "knownBalance" | "splitAccounts" | "otherAmounts";
type RegisterSort = { key: RegisterSortKey; direction: "asc" | "desc" };
type RegisterAccountingQuestion = {
  lineItemId: number;
  transactionId: number;
  transactionDate: string;
  transactionDescription: string | null;
  accountId: number;
  accountFullName: string;
  currencyId: number;
  amountUnits: string;
  memo: string | null;
};
type SuspenseDescriptionReviewGroup = {
  kind: "description";
  id: string;
  splitAccountLabel: string;
  descriptionFamily: string;
  rows: Array<Extract<AccountRegisterRow, { kind: "entry" }>>;
};
type SuspenseTransferReviewGroup = {
  kind: "transfer";
  id: string;
  manuallyIdentified: boolean;
  dateGapDays: number;
  rows: Array<Extract<AccountRegisterRow, { kind: "entry" }>>;
};

function suspenseTransferGroupId(firstLineItemId: number, secondLineItemId: number) {
  return `transfer:${Math.min(firstLineItemId, secondLineItemId)}:${Math.max(firstLineItemId, secondLineItemId)}`;
}
type SuspenseTransferFollowUp = {
  remainingLineItemId: number;
  departedTransactionId: number;
  departedDescription: string;
  destinationAccountLabel: string;
};
type SuspenseTransferFollowUpGroup = SuspenseTransferFollowUp & {
  kind: "transfer-follow-up";
  id: string;
  rows: Array<Extract<AccountRegisterRow, { kind: "entry" }>>;
};
type SuspenseReviewGroup = SuspenseDescriptionReviewGroup | SuspenseTransferReviewGroup
  | SuspenseTransferFollowUpGroup;
type PurchaseEvidenceJob = {
  id: string;
  sourceRef: string;
  displayName: string;
  status: "ready" | "processing" | "preview_ready" | "committed";
  targetCount: number;
  matchedCount: number;
  unmatchedCount: number;
  itemCount: number;
  copiedPrompt: string;
  updatedAt: string;
  previewRevision: string | null;
  previewPurchases?: Array<{
    targetLineItemId: number;
    transactionDate: string;
    transactionDescription: string | null;
    merchant: string | null;
    purchaseDate: string | null;
    chargeAmountUnits: string;
    taxAmountUnits: string;
    sources: Array<{ kind: string; sourceRef: string; sourceRecordId: string | null; displayName: string | null }>;
    adjustments: Array<{ kind: string; description: string; amountUnits: string }>;
    items: Array<{
      purchaseEvidenceItemId: number;
      sourceItemId: string | null;
      description: string;
      quantityDecimal: string | null;
      preTaxAmountUnits: string;
      allocatedTaxAmountUnits: string;
      allocatedAdjustmentAmountUnits: string;
      finalAmountUnits: string;
      resultingLineItemId: number | null;
    }>;
  }>;
};

const registerSortCollator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });

function registerRowDescription(row: AccountRegisterRow) {
  if (row.kind === "assertion") return "Known balance";
  if (row.kind === "import") return row.row.description || "Imported transaction";
  return row.entry.description || "Untitled transaction";
}

function registerRowSplitAccounts(row: AccountRegisterRow, accountId: number,
  accountNames: Map<number, string> | null = null) {
  if (row.kind === "assertion") return null;
  const names = row.kind === "import"
    ? row.row.otherLines.map((line) => line.accountFullName)
    : row.entry.splits.filter((split) => split.accountId !== accountId)
      .map((split) => accountNames?.get(split.accountId) ?? split.accountName);
  const uniqueNames = [...new Set(names)].sort((left, right) => registerSortCollator.compare(left, right));
  return uniqueNames.length === 0 ? null : uniqueNames.join("\u0000");
}

function registerRowOtherAmounts(row: AccountRegisterRow, accountId: number) {
  if (row.kind === "assertion") return null;
  const values = row.kind === "import"
    ? row.row.otherLines.map((line) => Number(line.amountDecimal))
    : row.entry.splits.filter((split) => split.accountId !== accountId)
      .map((split) => Number(unitsToDecimal(split.amountUnits, split.scale)));
  if (values.length === 0 || values.some((value) => !Number.isFinite(value))) return null;
  return values.reduce((total, value) => total + value, 0);
}

function registerRowSortValue(row: AccountRegisterRow, key: RegisterSortKey,
  account: Account, accountNames: Map<number, string>): string | bigint | number | null {
  if (key === "date") return row.date;
  if (key === "description") return registerRowDescription(row);
  if (key === "splitAccounts") return registerRowSplitAccounts(row, account.id, accountNames);
  if (key === "otherAmounts") return registerRowOtherAmounts(row, account.id);
  if (key === "thisAccount") {
    if (row.kind === "assertion") return null;
    const units = BigInt(row.kind === "entry" ? row.totalAmountUnits : row.amountUnits);
    return units * (debitIncreasesAccount(account.type) ? 1n : -1n);
  }
  if (key === "knownBalance") return row.kind === "assertion" ? BigInt(row.assertion.knownBalanceUnits) : null;
  return row.kind === "assertion" ? null : BigInt(row.projectedBalanceUnits);
}

function compareRegisterSortValues(left: string | bigint | number | null,
  right: string | bigint | number | null,
  direction: RegisterSort["direction"]) {
  if (left == null || right == null) {
    if (left == null && right == null) return 0;
    return left == null ? 1 : -1;
  }
  const numeric = (typeof left === "bigint" && typeof right === "bigint")
    || (typeof left === "number" && typeof right === "number");
  const comparison = numeric ? left < right ? -1 : left > right ? 1 : 0
    : registerSortCollator.compare(String(left), String(right));
  return direction === "asc" ? comparison : -comparison;
}

function compareRegisterRows(left: AccountRegisterRow, right: AccountRegisterRow,
  sort: RegisterSort, account: Account, accountNames: Map<number, string>) {
  const knownBalanceOrder = knownBalanceOrderForSameDate(left.date, left.kind === "assertion",
    right.date, right.kind === "assertion", sort.key === "date" ? sort.direction : null);
  if (knownBalanceOrder != null) return knownBalanceOrder;
  const primary = compareRegisterSortValues(registerRowSortValue(left, sort.key, account, accountNames),
    registerRowSortValue(right, sort.key, account, accountNames), sort.direction);
  if (primary !== 0) return primary;
  if (sort.key === "date" && left.date === right.date) {
    const byChronology = sameDateChronologicalOrder(left.order, right.order, sort.direction);
    if (byChronology !== 0) return byChronology;
  }
  if (sort.key !== "description") {
    const byDescription = registerSortCollator.compare(registerRowDescription(left), registerRowDescription(right));
    if (byDescription !== 0) return byDescription;
  }
  const byDate = right.date.localeCompare(left.date);
  if (byDate !== 0) return byDate;
  return left.order - right.order;
}

function RegisterSortHeader({ label, sortKey, sort, onSort, action }: {
  label: string; sortKey: RegisterSortKey; sort: RegisterSort; onSort: (key: RegisterSortKey) => void;
  action?: ReactNode;
}) {
  const active = sort.key === sortKey;
  const nextDirection = active && sort.direction === "asc" ? "descending" : "ascending";
  return <th aria-sort={active ? sort.direction === "asc" ? "ascending" : "descending" : "none"}>
    <div className="register-column-heading"><button type="button" className="register-sort-button"
        title={`Sort by ${label.toLocaleLowerCase()} ${nextDirection}`}
        onClick={() => onSort(sortKey)}>
        <span>{label}</span><span className={`register-sort-indicator ${active ? "active" : ""}`} aria-hidden="true">
          {active ? sort.direction === "asc" ? "↑" : "↓" : "↕"}</span>
      </button>{action}</div>
  </th>;
}

function importReviewDateRange(review: TransactionImportReview) {
  const dates = review.rows.map((row) => row.transactionDate).sort();
  if (dates.length === 0) return "No dated rows";
  if (dates[0] === dates.at(-1)) return formatRegisterDate(dates[0]);
  return `${formatRegisterDate(dates[0])} – ${formatRegisterDate(dates.at(-1) ?? dates[0])}`;
}

function formatImportReviewExpiry(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function statementSummaryDateAmount(date: string | null, amountUnits: string | null,
  currencyCode: string, scale: number) {
  const formattedDate = date == null ? "not found" : formatRegisterDate(date);
  const formattedAmount = amountUnits == null ? "balance not found"
    : `${unitsToDecimal(amountUnits, scale)} ${currencyCode}`;
  return `${formattedDate} — ${formattedAmount}`;
}

type PostingAccountReview = {
  reviewDigest: string;
  selectedCount: number;
  transactionCount: number;
  splitCount: number;
  invoiceCount: number;
  blockers: { reconciled: number; invoices: number; invoiceDestinations: number; questions: number; statements: number };
  blockedTransactionIds: number[];
};

function AccountRegister({ account, accounts, currencies, entries, assertions, loading, error, token,
  openTransaction, onOpenTransactionHandled, onTransactionCreated, onChanged, paymentPicker, onOpenInvoiceLinks, onBrowseTag,
  onRecurrence, onLookAhead, recurrenceRevision, onBrowseAccountTag, onAccountTagsChanged }: {
  account: Account; accounts: Account[]; currencies: Currency[]; entries: AccountLedgerEntry[];
  assertions: BalanceAssertion[]; loading: boolean; error: string; token: string;
  openTransaction: { transactionId: number; lineItemId: number } | null;
  onOpenTransactionHandled: () => void;
  onTransactionCreated: () => Promise<void>; onChanged: () => Promise<void>;
  paymentPicker: OpenPaymentPicker | null;
  onOpenInvoiceLinks: (links: LedgerInvoiceLink[]) => void;
  onBrowseTag: (tag: LedgerTag) => void;
  onRecurrence: (request: RecurrenceRequest) => void;
  onLookAhead: () => void;
  recurrenceRevision: number;
  onBrowseAccountTag: (tag: LedgerTag) => void; onAccountTagsChanged: (accountId: number, tags: LedgerTag[]) => void;
}) {
  const [view, setView] = useState<"basic" | "auto-split" | "journal">("basic");
  const [registerSort, setRegisterSort] = useState<RegisterSort>({ key: "date", direction: "desc" });
  const [showNewTransaction, setShowNewTransaction] = useState(false);
  const [selectedTransaction, setSelectedTransaction] = useState<TransactionDetail | null>(null);
  const seenRecurrenceRevision = useRef(recurrenceRevision);
  const selectedForRecurrence = selectedTransaction?.id;
  useEffect(() => {
    if (seenRecurrenceRevision.current === recurrenceRevision) return;
    seenRecurrenceRevision.current = recurrenceRevision;
    if (selectedForRecurrence == null) return;
    const controller = new AbortController();
    void api<{ transaction: TransactionDetail }>(`/transactions/${selectedForRecurrence}`, { signal: controller.signal }, token)
      .then(({ transaction }) => {
        if (!controller.signal.aborted) setSelectedTransaction((current) => current?.id === transaction.id ? transaction : current);
      })
      .catch((error) => { if (!controller.signal.aborted) setSelectionError(errorMessage(error)); });
    return () => controller.abort();
  }, [recurrenceRevision, selectedForRecurrence, token]);
  const [deletingTransactionId, setDeletingTransactionId] = useState<number | null>(null);
  const [selectedLineItemId, setSelectedLineItemId] = useState<number | null>(null);
  const [dateEditorOpen, setDateEditorOpen] = useState(false);
  const [selectingTransactionId, setSelectingTransactionId] = useState<number | null>(null);
  const [selectionError, setSelectionError] = useState("");
  const selectionRequest = useRef(0);
  const bulkRequest = useRef(0);
  const [bulkEditing, setBulkEditing] = useState(false);
  const [bulkSelected, setBulkSelected] = useState<Set<number>>(() => new Set());
  const [bulkSource, setBulkSource] = useState("");
  const [bulkTarget, setBulkTarget] = useState("");
  const [bulkReview, setBulkReview] = useState<PostingAccountReview | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkError, setBulkError] = useState("");
  const [bulkNotice, setBulkNotice] = useState("");
  const [knownBalanceFormMode, setKnownBalanceFormMode] = useState<"add-row" | "edit-row" | "manual" | null>(null);
  const [knownBalanceAnchorDate, setKnownBalanceAnchorDate] = useState<string | null>(null);
  const [knownBalanceDate, setKnownBalanceDate] = useState(today());
  const [knownBalance, setKnownBalance] = useState("");
  const [knownBalanceError, setKnownBalanceError] = useState("");
  const [knownBalanceAssertionId, setKnownBalanceAssertionId] = useState<number | null>(null);
  const [knownBalanceBusy, setKnownBalanceBusy] = useState<"" | "save" | "delete">("");
  const [reconcilingAssertionId, setReconcilingAssertionId] = useState<number | null>(null);
  const [reconciliationMessage, setReconciliationMessage] = useState("");
  const [reconciliationError, setReconciliationError] = useState("");
  const [showAccountEditor, setShowAccountEditor] = useState(false);
  const [importReviews, setImportReviews] = useState<TransactionImportReview[]>([]);
  const [importReviewError, setImportReviewError] = useState("");
  const [importReviewBusy, setImportReviewBusy] = useState("");
  const [suspenseReviewOpen, setSuspenseReviewOpen] = useState(false);
  const [suspensePairingOpen, setSuspensePairingOpen] = useState(false);
  const [suspensePairPreview, setSuspensePairPreview] = useState<{
    rows: Extract<AccountRegisterRow, { kind: "entry" }>[];
    residualAmountUnits: string;
  } | null>(null);
  const [pastSplitLineId, setPastSplitLineId] = useState<number | null>(null);
  const [openSuspenseQuestions, setOpenSuspenseQuestions] = useState<RegisterAccountingQuestion[]>([]);
  const [selectedSuspenseLineIds, setSelectedSuspenseLineIds] = useState<Set<number>>(() => new Set());
  const [identifiedSuspenseTransfers, setIdentifiedSuspenseTransfers] = useState<SuspenseTransferSelection[]>([]);
  const suspenseTransferScrollTarget = useRef<string | null>(null);
  const [suspenseTargetAccountId, setSuspenseTargetAccountId] = useState("");
  const [suspenseReviewBusy, setSuspenseReviewBusy] = useState("");
  const [suspenseReviewError, setSuspenseReviewError] = useState("");
  const [suspenseReviewNotice, setSuspenseReviewNotice] = useState("");
  const [suspenseTransferFollowUp, setSuspenseTransferFollowUp] = useState<SuspenseTransferFollowUp | null>(null);
  const [purchaseEvidenceJobs, setPurchaseEvidenceJobs] = useState<PurchaseEvidenceJob[]>([]);
  const [purchaseEvidenceCopiedJobId, setPurchaseEvidenceCopiedJobId] = useState<string | null>(null);
  const accountById = useMemo(() => new Map(accounts.map((candidate) => [candidate.id, candidate])), [accounts]);
  const fullAccountNames = useMemo(() => accountFullNames(accounts), [accounts]);
  const bulkAccounts = useMemo(() => {
    if (!bulkEditing) return { sources: [], targets: [], matching: [] };
    const used = new Set(entries.flatMap((entry) => entry.splits.map((split) => split.accountId)));
    const source = accountById.get(Number(bulkSource));
    const choices = accounts.filter((candidate) => !candidate.placeholder)
      .sort((left, right) => registerSortCollator.compare(fullAccountNames.get(left.id) ?? left.name,
        fullAccountNames.get(right.id) ?? right.name));
    const choice = (candidate: Account) => ({ value: String(candidate.id),
      label: fullAccountNames.get(candidate.id) ?? candidate.name, currencyCode: candidate.currencyCode });
    const matching = source ? [...new Set(entries.filter((entry) =>
      entry.splits.some((split) => split.accountId === source.id)).map((entry) => entry.transactionId))] : [];
    return { sources: choices.filter((candidate) => used.has(candidate.id)).map(choice),
      targets: choices.filter((candidate) => source && !candidate.archivedAt && candidate.id !== source.id
        && candidate.currencyId === source.currencyId).map(choice), matching };
  }, [accountById, accounts, bulkEditing, bulkSource, entries, fullAccountNames]);
  const accountByFullName = useMemo(() => new Map(accounts.map((candidate) =>
    [fullAccountNames.get(candidate.id) ?? candidate.name, candidate])), [accounts, fullAccountNames]);
  const suspenseTargetChoices = useMemo(() => accounts.filter((candidate) => !candidate.placeholder
    && !candidate.archivedAt && candidate.currencyId === account.currencyId && candidate.id !== account.id)
    .map((candidate) => ({ value: String(candidate.id),
      label: fullAccountNames.get(candidate.id) ?? candidate.name, currencyCode: candidate.currencyCode }))
    .sort((left, right) => registerSortCollator.compare(left.label, right.label)),
  [account.currencyId, account.id, accounts, fullAccountNames]);
  const accountAssertions = useMemo(() => assertions.filter((assertion) => assertion.accountId === account.id), [account.id, assertions]);
  const projectedImportBalanceUnits = useMemo(() => (BigInt(account.balanceUnits)
    + importReviews.flatMap((review) => review.rows).filter((row) => row.decision === "include")
      .reduce((sum, row) => sum + BigInt(decimalToUnits(row.amountDecimal, account.scale))
        * (debitIncreasesAccount(account.type) ? 1n : -1n), 0n)).toString(),
  [account.balanceUnits, account.scale, account.type, importReviews]);
  const assertionDates = useMemo(() => new Set(accountAssertions.map((assertion) => assertion.date)), [accountAssertions]);
  const lastEntryByDate = useMemo(() => {
    const lastEntries = new Map<string, number>();
    for (const entry of entries) lastEntries.set(entry.date, entry.lineItemId);
    return lastEntries;
  }, [entries]);
  const { registerRows, postedTransactionCount } = useMemo(() => {
    const groupedEntries = new Map<number, Omit<Extract<AccountRegisterRow, { kind: "entry" }>, "projectedBalanceUnits">>();
    entries.forEach((entry, order) => {
      const previous = groupedEntries.get(entry.transactionId);
      const amountUnits = BigInt(entry.debitUnits ?? (entry.creditUnits == null ? "0" : `-${entry.creditUnits}`));
      groupedEntries.set(entry.transactionId, { kind: "entry", date: entry.date, order, entry,
        totalAmountUnits: (BigInt(previous?.totalAmountUnits ?? "0") + amountUnits).toString(),
        currentAccountLineCount: (previous?.currentAccountLineCount ?? 0) + 1,
        reconciledLineCount: (previous?.reconciledLineCount ?? 0)
          + Number(entry.reconciliationState === "reconciled"),
        reconciledThrough: entry.reconciledAt == null ? previous?.reconciledThrough ?? null
          : previous?.reconciledThrough == null || entry.reconciledAt > previous.reconciledThrough
            ? entry.reconciledAt : previous.reconciledThrough });
    });
    let importedOrder = entries.length;
    const imported = importReviews.flatMap((review) => review.rows.map((row) => ({
      kind: "import" as const, date: row.transactionDate, order: importedOrder++,
      importPlanId: review.importPlanId, row, amountUnits: decimalToUnits(row.amountDecimal, account.scale),
    })));
    const chronological = [
      ...groupedEntries.values(),
      ...imported,
      ...accountAssertions.map((assertion) => ({ kind: "assertion" as const,
        date: assertion.date, order: assertion.id, assertion })),
    ].sort((left, right) => left.date.localeCompare(right.date)
      || Number(left.kind === "assertion") - Number(right.kind === "assertion")
      || left.order - right.order);
    let projectedBalance = 0n;
    const withBalances = chronological.map((row) => {
      if (row.kind === "assertion") return { ...row, projectedBalanceUnits: projectedBalance.toString() };
      const amount = row.kind === "entry" ? BigInt(row.totalAmountUnits)
        : row.row.decision === "include" ? BigInt(row.amountUnits) : 0n;
      projectedBalance += amount * (debitIncreasesAccount(account.type) ? 1n : -1n);
      return { ...row, projectedBalanceUnits: projectedBalance.toString() };
    }) as AccountRegisterRow[];
    return {
      registerRows: withBalances.sort((left, right) =>
        compareRegisterRows(left, right, registerSort, account, fullAccountNames)),
      postedTransactionCount: groupedEntries.size,
    };
  }, [account, accountAssertions, entries, fullAccountNames, importReviews, registerSort]);

  const suspenseReviewRows = useMemo<Array<Extract<AccountRegisterRow, { kind: "entry" }>>>(() =>
    entries.map((entry, order) => {
      const totalAmountUnits = entry.debitUnits ?? (entry.creditUnits == null ? "0" : `-${entry.creditUnits}`);
      return { kind: "entry", date: entry.date, order, entry, totalAmountUnits,
        currentAccountLineCount: 1, reconciledLineCount: Number(entry.reconciliationState === "reconciled"),
        reconciledThrough: entry.reconciledAt, projectedBalanceUnits: entry.runningBalanceUnits };
    }), [entries]);

  const openSuspenseQuestionIds = useMemo(() =>
    new Set(openSuspenseQuestions.filter((question) => question.accountId === account.id)
      .map((question) => question.lineItemId)), [account.id, openSuspenseQuestions]);
  const suspenseTransferCandidates = useMemo(() => suspenseReviewRows.flatMap((row) => {
    const { entry } = row;
    if (!openSuspenseQuestionIds.has(entry.lineItemId) || entry.evidenceFiles.some((file) => file.role === "purchase_breakdown")) return [];
    return [{ lineItemId: entry.lineItemId, transactionId: entry.transactionId, date: row.date,
      amountUnits: row.totalAmountUnits, counterpartAccountIds: entry.splits
        .filter((split) => split.accountId !== account.id && !accountById.get(split.accountId)?.suspense)
        .map((split) => split.accountId) }];
  }), [account.id, accountById, openSuspenseQuestionIds, suspenseReviewRows]);
  const suspensePairCandidateIds = useMemo(() =>
    new Set(suspenseTransferCandidates.map((candidate) => candidate.lineItemId)), [suspenseTransferCandidates]);
  const suspenseReviewGroups = useMemo<SuspenseReviewGroup[]>(() => {
    if (!suspenseReviewOpen) return [];
    const openRows = suspenseReviewRows.filter((row) => openSuspenseQuestionIds.has(row.entry.lineItemId));
    const rowByLineItemId = new Map(openRows.map((row) => [row.entry.lineItemId, row]));
    const manualTransferPairs = findSelectedSuspenseTransferPairs(suspenseTransferCandidates, identifiedSuspenseTransfers);
    const manuallyPairedIds = new Set(manualTransferPairs.flatMap((pair) =>
      [pair.firstLineItemId, pair.secondLineItemId]));
    const currentCandidates = suspenseTransferCandidates.filter((candidate) =>
      candidate.lineItemId !== suspenseTransferFollowUp?.remainingLineItemId
      && !manuallyPairedIds.has(candidate.lineItemId));
    const externalQuestions = openSuspenseQuestions.filter((question) => question.accountId !== account.id
      && question.currencyId === account.currencyId);
    const externalQuestionByLineItemId = new Map(externalQuestions.map((question) =>
      [question.lineItemId, question]));
    const localTransferPairs = findUnambiguousSuspenseTransferPairs(currentCandidates);
    const recoveryPairs = findUnambiguousSuspenseTransferPairs([
      ...currentCandidates,
      ...externalQuestions.map((question) => ({
        lineItemId: question.lineItemId,
        transactionId: question.transactionId,
        date: question.transactionDate,
        amountUnits: question.amountUnits,
        // A moved question's current account is its destination, not its original statement counterpart.
        counterpartAccountIds: [-question.lineItemId],
      })),
    ]);
    const recoveredFollowUpPairs = recoveryPairs.flatMap((pair) => {
      const localRow = rowByLineItemId.get(pair.firstLineItemId) ?? rowByLineItemId.get(pair.secondLineItemId);
      const externalQuestion = externalQuestionByLineItemId.get(pair.firstLineItemId)
        ?? externalQuestionByLineItemId.get(pair.secondLineItemId);
      return localRow && externalQuestion ? [{ localRow, externalQuestion }] : [];
    });
    const pairedLineItemIds = new Set([...manualTransferPairs, ...localTransferPairs].flatMap((pair) =>
      [pair.firstLineItemId, pair.secondLineItemId]));
    for (const pair of recoveredFollowUpPairs) pairedLineItemIds.add(pair.localRow.entry.lineItemId);
    const followUpRow = suspenseTransferFollowUp == null
      || manuallyPairedIds.has(suspenseTransferFollowUp.remainingLineItemId) ? null
      : rowByLineItemId.get(suspenseTransferFollowUp.remainingLineItemId) ?? null;
    if (followUpRow) pairedLineItemIds.add(followUpRow.entry.lineItemId);
    const transferGroups: SuspenseTransferReviewGroup[] = [...manualTransferPairs, ...localTransferPairs].map((pair) => ({
      kind: "transfer",
      id: suspenseTransferGroupId(pair.firstLineItemId, pair.secondLineItemId),
      manuallyIdentified: manuallyPairedIds.has(pair.firstLineItemId),
      dateGapDays: pair.dateGapDays,
      rows: [rowByLineItemId.get(pair.firstLineItemId), rowByLineItemId.get(pair.secondLineItemId)]
        .filter((row): row is Extract<AccountRegisterRow, { kind: "entry" }> => Boolean(row))
        .sort((left, right) => right.date.localeCompare(left.date) || left.order - right.order),
    }));
    const groups = new Map<string, SuspenseDescriptionReviewGroup>();
    for (const row of suspenseReviewRows) {
      if (!openSuspenseQuestionIds.has(row.entry.lineItemId)
        || pairedLineItemIds.has(row.entry.lineItemId)) continue;
      const splitAccountLabel = (registerRowSplitAccounts(row, account.id, fullAccountNames) ?? "No split account")
        .split("\u0000").join(" + ");
      const family = descriptionFamily(row.entry.memo || registerRowDescription(row));
      const id = `${splitAccountLabel.toLocaleLowerCase("en-US")}\u0000${family.key}`;
      const group = groups.get(id) ?? { kind: "description" as const, id, splitAccountLabel,
        descriptionFamily: family.label, rows: [] };
      group.rows.push(row);
      groups.set(id, group);
    }
    const descriptionGroups = [...groups.values()].sort((left, right) => {
      const bySplit = registerSortCollator.compare(left.splitAccountLabel, right.splitAccountLabel);
      return (registerSort.direction === "asc" ? bySplit : -bySplit)
        || registerSortCollator.compare(left.descriptionFamily, right.descriptionFamily);
    })
      .map((group) => ({ ...group, rows: [...group.rows].sort((left, right) =>
        right.date.localeCompare(left.date) || left.order - right.order) }));
    const savedFollowUpGroup: SuspenseTransferFollowUpGroup[] = followUpRow && suspenseTransferFollowUp ? [{
      kind: "transfer-follow-up",
      id: `transfer-follow-up:${followUpRow.entry.lineItemId}`,
      ...suspenseTransferFollowUp,
      rows: [followUpRow],
    }] : [];
    const recoveredFollowUpGroups: SuspenseTransferFollowUpGroup[] = recoveredFollowUpPairs
      .filter(({ localRow }) => localRow.entry.lineItemId !== followUpRow?.entry.lineItemId)
      .map(({ localRow, externalQuestion }) => ({
        kind: "transfer-follow-up",
        id: `transfer-follow-up:${localRow.entry.lineItemId}`,
        remainingLineItemId: localRow.entry.lineItemId,
        departedTransactionId: externalQuestion.transactionId,
        departedDescription: externalQuestion.memo || externalQuestion.transactionDescription
          || `Transaction #${externalQuestion.transactionId}`,
        destinationAccountLabel: externalQuestion.accountFullName,
        rows: [localRow],
      }));
    return [...savedFollowUpGroup, ...recoveredFollowUpGroups, ...transferGroups, ...descriptionGroups];
  }, [account.currencyId, account.id, fullAccountNames, openSuspenseQuestionIds, openSuspenseQuestions,
    suspenseReviewRows, registerSort.direction, suspenseReviewOpen, suspenseTransferFollowUp,
    suspenseTransferCandidates, identifiedSuspenseTransfers]);

  useEffect(() => {
    const target = suspenseTransferScrollTarget.current;
    if (!target || loading || error) return;
    const header = document.getElementById(target);
    if (!header) return;
    suspenseTransferScrollTarget.current = null;
    header.focus({ preventScroll: true });
    header.scrollIntoView({ block: "start", inline: "nearest" });
  }, [suspenseReviewGroups, loading, error]);
  const displayedRegisterRows = suspenseReviewOpen
    ? suspenseReviewGroups.flatMap((group) => group.rows) : registerRows;
  const suspenseGroupStartByLineItemId = useMemo(() => new Map(suspenseReviewGroups
    .filter((group) => group.rows.length > 0)
    .map((group) => [group.rows[0].entry.lineItemId, group])), [suspenseReviewGroups]);
  const suspenseGroupByLineItemId = useMemo(() => new Map(suspenseReviewGroups
    .flatMap((group) => group.rows.map((row) => [row.entry.lineItemId, group] as const))),
  [suspenseReviewGroups]);

  const newRowsAtTop = registerSort.key === "date" && registerSort.direction === "desc";
  const transactionEditorOpen = Boolean(selectedTransaction) || selectingTransactionId != null || showNewTransaction;
  const reviewedDifference = suspensePairPreview?.residualAmountUnits;
  const reviewedDifferenceLabel = reviewedDifference && signedAccountMovement(reviewedDifference, account);
  const reviewedSats = reviewedDifference && account.currencyCode === "BTC" && account.scale === 8
    ? ` (${BigInt(reviewedDifference).toLocaleString()} sats)` : "";

  function changeRegisterSort(key: RegisterSortKey) {
    if (suspenseReviewOpen && key !== "splitAccounts") {
      setSuspenseReviewOpen(false);
      setSelectedSuspenseLineIds(new Set());
    }
    setRegisterSort((current) => current.key === key
      ? { key, direction: current.direction === "asc" ? "desc" : "asc" }
      : { key, direction: "asc" });
  }

  async function loadOpenSuspenseQuestions(accountId?: number) {
    const questions: RegisterAccountingQuestion[] = [];
    let cursor: string | null = null;
    do {
      const result: { questions: RegisterAccountingQuestion[]; nextCursor: string | null } = await api(
        `/accounting-questions?status=open&limit=500${accountId ? `&accountId=${accountId}` : ""}${cursor
          ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, {}, token,
      );
      questions.push(...result.questions);
      cursor = result.nextCursor;
    } while (cursor);
    return questions;
  }

  async function toggleSuspensePairing() {
    setSelectedSuspenseLineIds(new Set());
    setSuspensePairPreview(null);
    setSuspenseReviewError("");
    setSuspenseReviewNotice("");
    if (suspensePairingOpen) {
      setSuspensePairingOpen(false);
      return;
    }
    setSuspenseReviewBusy("pair-load");
    try {
      setOpenSuspenseQuestions(await loadOpenSuspenseQuestions(account.id));
      setSuspensePairingOpen(true);
    } catch (nextError) {
      setSuspenseReviewError(errorMessage(nextError));
    } finally {
      setSuspenseReviewBusy("");
    }
  }

  function reviewSuspensePair() {
    const rows = registerRows.filter((row): row is Extract<AccountRegisterRow, { kind: "entry" }> =>
      row.kind === "entry" && row.currentAccountLineCount === 1 && selectedSuspenseLineIds.has(row.entry.lineItemId));
    const candidates = rows.map((row) => suspenseTransferCandidates.find((candidate) =>
      candidate.lineItemId === row.entry.lineItemId));
    const [first, second] = candidates;
    if (rows.length !== 2 || !first || !second || rows.some((row) => row.reconciledLineCount > 0)) {
      setSuspenseReviewError("Choose two open, unreconciled suspense lines to review.");
      return;
    }
    const review = reviewSelectedSuspenseTransfer(first, second);
    if (review.residualAmountUnits === undefined) {
      setSuspenseReviewError(review.error);
      return;
    }
    setSuspenseReviewError("");
    setSuspenseReviewNotice("");
    setSuspensePairPreview({ rows, residualAmountUnits: review.residualAmountUnits });
  }

  async function toggleSuspenseReview() {
    if (suspenseReviewOpen) {
      setSuspenseReviewOpen(false);
      setSelectedSuspenseLineIds(new Set());
      setSuspenseReviewError("");
      setSuspenseReviewNotice("");
      return;
    }
    setSuspenseReviewBusy("load"); setSuspenseReviewError(""); setSuspenseReviewNotice("");
    try {
      const [questions, jobsResult] = await Promise.all([
        loadOpenSuspenseQuestions(),
        api<{ jobs: PurchaseEvidenceJob[] }>(`/accounts/${account.id}/purchase-evidence-jobs?limit=25`, {}, token),
      ]);
      setOpenSuspenseQuestions(questions);
      setPurchaseEvidenceJobs(jobsResult.jobs);
      setSelectedSuspenseLineIds(new Set());
      setSuspenseTargetAccountId("");
      setRegisterSort({ key: "splitAccounts", direction: "asc" });
      setSuspenseReviewOpen(true);
    } catch (nextError) {
      setSuspenseReviewError(errorMessage(nextError));
    } finally {
      setSuspenseReviewBusy("");
    }
  }

  function toggleSuspenseGroup(group: SuspenseReviewGroup) {
    if (group.kind === "transfer") return;
    const ids = group.rows.map((row) => row.entry.lineItemId);
    setSelectedSuspenseLineIds((current) => {
      const next = new Set(current);
      const allSelected = ids.every((lineItemId) => next.has(lineItemId));
      for (const lineItemId of ids) {
        if (allSelected) next.delete(lineItemId);
        else next.add(lineItemId);
      }
      return next;
    });
  }

  function identifySuspenseTransfer() {
    const [firstId, secondId] = selectedSuspenseLineIds;
    if (selectedSuspenseLineIds.size !== 2 || suspenseReviewBusy) return;
    const selection: SuspenseTransferSelection = [firstId, secondId];
    if (!findSelectedSuspenseTransferPairs(suspenseTransferCandidates, [selection]).length) {
      setSuspenseReviewError(`Choose two open suspense lines with exact opposite amounts in this account, different counterpart accounts, and dates within ${SUSPENSE_TRANSFER_MAX_DATE_GAP_DAYS} days.`);
      return;
    }
    suspenseTransferScrollTarget.current = suspenseTransferGroupId(firstId, secondId);
    setIdentifiedSuspenseTransfers((current) => [selection,
      ...current.filter((pair) => !pair.some((id) => selectedSuspenseLineIds.has(id)))]);
    setSelectedSuspenseLineIds(new Set());
    setSuspenseReviewError("");
    setSuspenseReviewNotice("");
  }

  async function mergeSuspenseTransfer(rows: SuspenseTransferReviewGroup["rows"], retainedTransactionId: number,
    manuallyReviewed = false) {
    setSuspenseReviewBusy(`transfer:${retainedTransactionId}`);
    setSuspenseReviewError("");
    setSuspenseReviewNotice("");
    try {
      const result = await api<{ retainedTransactionId: number; absorbedTransactionId: number;
        retainedDate: string; absorbedDate: string; residualAmountUnits?: string }>("/accounting-questions/merge-transfer", {
        method: "POST",
        body: JSON.stringify({
          lineItemIds: rows.map((row) => row.entry.lineItemId), retainedTransactionId,
          ...(manuallyReviewed ? { reviewedSuspenseLines: rows.map((row) => ({
            lineItemId: row.entry.lineItemId, amountUnits: row.totalAmountUnits, date: row.date,
          })) } : {}),
        }),
      }, token);
      const mergedLineIds = new Set(rows.map((row) => row.entry.lineItemId));
      setSuspensePairPreview(null);
      setIdentifiedSuspenseTransfers((current) => current.filter((pair) => !pair.some((id) => mergedLineIds.has(id))));
      setOpenSuspenseQuestions((current) => current.filter((question) => !mergedLineIds.has(question.lineItemId)));
      setSelectedSuspenseLineIds((current) => {
        const next = new Set(current);
        for (const lineItemId of mergedLineIds) next.delete(lineItemId);
        return next;
      });
      const residual = result.residualAmountUnits;
      const remaining = residual && residual !== "0" ? ` ${signedAccountMovement(residual, account)} remains in ${account.name}.` : "";
      setSuspenseReviewNotice(`Merged into transaction ${result.retainedTransactionId}. Kept ${formatRegisterDate(result.retainedDate)} and preserved the ${formatRegisterDate(result.absorbedDate)} source as merge evidence.${remaining}`);
      const [questions] = await Promise.all([
        loadOpenSuspenseQuestions(manuallyReviewed ? account.id : undefined), onTransactionCreated(),
      ]);
      setOpenSuspenseQuestions(questions);
    } catch (nextError) {
      setSuspenseReviewError(errorMessage(nextError));
    } finally {
      setSuspenseReviewBusy("");
    }
  }

  function toggleSuspenseLine(lineItemId: number) {
    if (suspensePairingOpen) {
      setSuspensePairPreview(null);
      setSuspenseReviewError("");
    }
    setSelectedSuspenseLineIds((current) => {
      const next = new Set(current);
      if (next.has(lineItemId)) next.delete(lineItemId);
      else if (!suspensePairingOpen || next.size < 2) next.add(lineItemId);
      return next;
    });
  }

  async function assignSelectedSuspenseLines() {
    const lineItemIds = [...selectedSuspenseLineIds].sort((left, right) => left - right);
    const targetAccount = accounts.find((candidate) => String(candidate.id) === suspenseTargetAccountId);
    if (!lineItemIds.length || !targetAccount) return;
    const targetName = fullAccountNames.get(targetAccount.id) ?? targetAccount.name;
    if (!window.confirm(`Assign ${lineItemIds.length} selected suspense line${lineItemIds.length === 1 ? "" : "s"} to ${targetName}? Only the suspense side of each balanced transaction will move.`)) return;
    setSuspenseReviewBusy("assign"); setSuspenseReviewError(""); setSuspenseReviewNotice("");
    try {
      const result = await api<{ changedCount: number; unchangedCount: number }>(
        "/accounting-questions/resolve-batch", {
          method: "POST",
          body: JSON.stringify({ lineItemIds, targetAccountId: targetAccount.id,
            resolution: "User bulk-assigned this selection from the grouped suspense register." }),
        }, token,
      );
      const resolvedIds = new Set(lineItemIds);
      setOpenSuspenseQuestions((current) => current.filter((question) => !resolvedIds.has(question.lineItemId)));
      setSelectedSuspenseLineIds(new Set());
      setSuspenseReviewNotice(`${result.changedCount} suspense line${result.changedCount === 1 ? "" : "s"} assigned to ${targetName}${result.unchangedCount ? `; ${result.unchangedCount} already matched that assignment` : ""}.`);
      await onChanged();
    } catch (nextError) {
      setSuspenseReviewError(errorMessage(nextError));
    } finally {
      setSuspenseReviewBusy("");
    }
  }

  async function createPurchaseEvidenceForSelection() {
    const lineItemIds = [...selectedSuspenseLineIds].sort((left, right) => left - right);
    if (!lineItemIds.length) return;
    setSuspenseReviewBusy("evidence-create"); setSuspenseReviewError(""); setSuspenseReviewNotice("");
    try {
      const result = await api<{ job: PurchaseEvidenceJob }>("/purchase-evidence-jobs", {
        method: "POST", body: JSON.stringify({ lineItemIds }),
      }, token);
      setPurchaseEvidenceJobs((current) => [result.job, ...current]);
      setPurchaseEvidenceCopiedJobId(null);
      setSuspenseReviewNotice(`Purchase-evidence job saved here for ${result.job.targetCount} selected charge${result.job.targetCount === 1 ? "" : "s"}. Copy its handoff and paste it with selected receipt emails or attached exports.`);
    } catch (nextError) {
      setSuspenseReviewError(errorMessage(nextError));
    } finally { setSuspenseReviewBusy(""); }
  }

  const activePurchaseEvidenceJobs = purchaseEvidenceJobs.filter((job) => job.status !== "committed");
  const displayedPurchaseEvidenceJobs = activePurchaseEvidenceJobs.length
    ? activePurchaseEvidenceJobs : purchaseEvidenceJobs.slice(0, 1);

  async function refreshPurchaseEvidenceJob(job: PurchaseEvidenceJob) {
    setSuspenseReviewBusy("evidence-refresh"); setSuspenseReviewError("");
    try {
      const result = await api<{ job: PurchaseEvidenceJob }>(
        `/purchase-evidence-jobs/${job.id}`, {}, token);
      setPurchaseEvidenceJobs((current) => [result.job,
        ...current.filter((job) => job.id !== result.job.id)]);
      setSuspenseReviewNotice(`Purchase evidence refreshed: ${result.job.matchedCount} matched, ${result.job.unmatchedCount} unmatched, ${result.job.itemCount} item line${result.job.itemCount === 1 ? "" : "s"}.`);
    } catch (nextError) { setSuspenseReviewError(errorMessage(nextError)); }
    finally { setSuspenseReviewBusy(""); }
  }

  async function copyPurchaseEvidenceHandoff(job: PurchaseEvidenceJob) {
    try {
      await navigator.clipboard.writeText(job.copiedPrompt);
      setPurchaseEvidenceCopiedJobId(job.id);
      setSuspenseReviewNotice("Agent handoff copied. Paste it into your agent with selected receipt emails, an Amazon export, saved order-history page, receipt archive, or other purchase evidence.");
    } catch {
      setPurchaseEvidenceCopiedJobId(null);
      setSuspenseReviewError(`Clipboard access was blocked. Copy ${job.sourceRef} manually.`);
    }
  }

  async function commitPurchaseEvidence(job: PurchaseEvidenceJob) {
    if (job.status !== "preview_ready"
      || !window.confirm(`Split ${job.matchedCount} matched suspense charge${job.matchedCount === 1 ? "" : "s"} into ${job.itemCount} final-cost purchase line${job.itemCount === 1 ? "" : "s"}? Unmatched charges will remain unchanged.`)) return;
    setSuspenseReviewBusy("evidence-commit"); setSuspenseReviewError("");
    try {
      const result = await api<{ job: PurchaseEvidenceJob; resultingItemCount: number }>(
        `/purchase-evidence-jobs/${job.id}/commit`, { method: "POST",
          body: JSON.stringify({ previewRevision: job.previewRevision }) }, token);
      setPurchaseEvidenceJobs((current) => [result.job,
        ...current.filter((job) => job.id !== result.job.id)]);
      setOpenSuspenseQuestions(await loadOpenSuspenseQuestions());
      setSelectedSuspenseLineIds(new Set());
      setSuspenseReviewNotice(`${result.job.matchedCount} matched charge${result.job.matchedCount === 1 ? "" : "s"} split into ${result.resultingItemCount} final-cost purchase lines. Each line remains in this suspense register as its own classification question.`);
      await onChanged();
    } catch (nextError) { setSuspenseReviewError(errorMessage(nextError)); }
    finally { setSuspenseReviewBusy(""); }
  }

  async function restartPurchaseEvidence(job: PurchaseEvidenceJob) {
    if (job.status === "committed" || !window.confirm(
      "Restart this purchase-evidence job? Accounting will retain the exact selected suspense rows but permanently remove the current derived artifact and pending receipt-item preview.",
    )) return;
    setSuspenseReviewBusy("evidence-restart"); setSuspenseReviewError("");
    try {
      const result = await api<{ job: PurchaseEvidenceJob }>(
        `/purchase-evidence-jobs/${job.id}/restart`, { method: "POST", body: "{}" }, token);
      setPurchaseEvidenceJobs((current) => [result.job,
        ...current.filter((candidate) => candidate.id !== result.job.id)]);
      setPurchaseEvidenceCopiedJobId(null);
      setSuspenseReviewNotice("The derived purchase evidence was removed. The same selected suspense rows remain saved and the agent handoff is ready to run again.");
    } catch (nextError) { setSuspenseReviewError(errorMessage(nextError)); }
    finally { setSuspenseReviewBusy(""); }
  }

  useEffect(() => {
    selectionRequest.current += 1;
    bulkRequest.current += 1;
    setBulkEditing(false); setBulkSelected(new Set()); setBulkSource(""); setBulkTarget(""); setBulkReview(null);
    setBulkBusy(false); setBulkError(""); setBulkNotice("");
    setSelectedTransaction(null); setSelectedLineItemId(null); setSelectingTransactionId(null); setSelectionError("");
    setKnownBalanceFormMode(null); setKnownBalanceAnchorDate(null); setKnownBalanceDate(today());
    setKnownBalance(""); setKnownBalanceError(""); setShowNewTransaction(false);
    setReconcilingAssertionId(null); setReconciliationMessage(""); setReconciliationError("");
    setShowAccountEditor(false);
    setImportReviews([]); setImportReviewError(""); setImportReviewBusy("");
    setSuspenseReviewOpen(false); setOpenSuspenseQuestions([]); setSelectedSuspenseLineIds(new Set());
    setSuspensePairingOpen(false); setSuspensePairPreview(null);
    setIdentifiedSuspenseTransfers([]); suspenseTransferScrollTarget.current = null;
    setSuspenseTargetAccountId(""); setSuspenseReviewBusy(""); setSuspenseReviewError("");
    setSuspenseReviewNotice(""); setPurchaseEvidenceJobs([]); setPurchaseEvidenceCopiedJobId(null);
  }, [account.id]);

  useEffect(() => {
    let active = true;
    async function loadImportReviews() {
      try {
        const result = await api<{ reviews: TransactionImportReview[] }>(
          `/accounts/${account.id}/import-reviews`, {}, token);
        if (active) { setImportReviews(result.reviews); setImportReviewError(""); }
      } catch (nextError) {
        if (active) setImportReviewError(errorMessage(nextError));
      }
    }
    void loadImportReviews();
    const interval = window.setInterval(() => { if (!document.hidden) void loadImportReviews(); }, 5000);
    const onFocus = () => void loadImportReviews();
    window.addEventListener("focus", onFocus);
    return () => { active = false; window.clearInterval(interval); window.removeEventListener("focus", onFocus); };
  }, [account.id, token]);

  async function setImportDecision(review: TransactionImportReview, row: TransactionImportReview["rows"][number],
    decision: "include" | "exclude") {
    const busyKey = `${review.importPlanId}:${row.externalId}`;
    setImportReviewBusy(busyKey); setImportReviewError("");
    try {
      const result = await api<{ review: TransactionImportReview }>(
        `/accounts/${account.id}/import-reviews/${review.importPlanId}/rows/${encodeURIComponent(row.externalId)}`,
        { method: "PATCH", body: JSON.stringify({ decision }) }, token);
      setImportReviews((current) => current.map((item) =>
        item.importPlanId === review.importPlanId ? result.review : item));
    } catch (nextError) { setImportReviewError(errorMessage(nextError)); }
    finally { setImportReviewBusy(""); }
  }

  async function reverseImportReviewSigns(review: TransactionImportReview) {
    const busyKey = `${review.importPlanId}:reverse-signs`;
    setImportReviewBusy(busyKey); setImportReviewError("");
    try {
      const result = await api<{ review: TransactionImportReview }>(
        `/accounts/${account.id}/import-reviews/${review.importPlanId}/reverse-signs`,
        { method: "POST", body: "{}" }, token);
      setImportReviews((current) => current.map((item) =>
        item.importPlanId === review.importPlanId ? result.review : item));
    } catch (nextError) { setImportReviewError(errorMessage(nextError)); }
    finally { setImportReviewBusy(""); }
  }

  async function acceptImportReview(review: TransactionImportReview) {
    const newCount = review.statementSummary?.newTransactionCount ?? review.includedCount;
    const excludedCount = review.statementSummary?.excludedTransactionCount ?? review.excludedCount;
    const existingCount = review.statementSummary?.existingTransactionCount ?? 0;
    if (!window.confirm(`Accept these import settings? ${newCount} transaction${newCount === 1 ? "" : "s"} will be added, ${excludedCount} will remain marked for exclusion${existingCount ? `, and ${existingCount} ${existingCount === 1 ? "is" : "are"} already in the ledger` : ""}.`)) return;
    setImportReviewBusy(review.importPlanId); setImportReviewError("");
    try {
      await api(`/accounts/${account.id}/import-reviews/${review.importPlanId}/accept`,
        { method: "POST", body: "{}" }, token);
      setImportReviews((current) => current.filter((item) => item.importPlanId !== review.importPlanId));
      await onTransactionCreated();
    } catch (nextError) { setImportReviewError(errorMessage(nextError)); }
    finally { setImportReviewBusy(""); }
  }

  useEffect(() => {
    if (!openTransaction || loading || bulkEditing) return;
    const entry = entries.find((candidate) => candidate.transactionId === openTransaction.transactionId
      && candidate.lineItemId === openTransaction.lineItemId);
    if (!entry) return;
    onOpenTransactionHandled();
    void activateTransaction(entry);
  }, [openTransaction, loading, entries, bulkEditing]);

  const newTransactionRows = showNewTransaction && <TransactionCard key={`new-${account.id}`}
    accounts={accounts} currencies={currencies} initialAccountId={account.id} layout="register" token={token}
    onCancel={() => setShowNewTransaction(false)} onSaved={async () => {
      await onTransactionCreated(); setShowNewTransaction(false);
    }} />;

  async function activateTransaction(entry: AccountLedgerEntry, openDateEditor = false, clickedLineId?: number) {
    if (bulkEditing || suspenseReviewBusy.startsWith("transfer:")) return;
    function openInvoiceForLine(transaction: TransactionDetail) {
      if (paymentPicker) return false;
      const lineIds = clickedLineId == null
        ? new Set(entry.splits.filter((line) => line.accountId === account.id).map((line) => line.lineItemId))
        : new Set([clickedLineId]);
      lineIds.add(clickedLineId ?? entry.lineItemId);
      const links = (transaction.invoiceLinks ?? []).filter((link) => lineIds.has(link.lineItemId));
      if (!links.length) return false;
      onOpenInvoiceLinks(links[0].kind === "posting" ? [links[0]] : links);
      return true;
    }
    if (selectedTransaction?.id === entry.transactionId) {
      if (openInvoiceForLine(selectedTransaction)) return;
      if (selectedLineItemId === entry.lineItemId && openDateEditor) setDateEditorOpen(true);
      return;
    }
    if (selectedTransaction) {
      setSelectionError("Save or cancel the selected transaction before opening another one.");
      return;
    }
    const request = ++selectionRequest.current;
    setSelectingTransactionId(entry.transactionId); setSelectionError("");
    try {
      const result = await api<{ transaction: TransactionDetail }>(`/transactions/${entry.transactionId}`, {}, token);
      if (request !== selectionRequest.current) return;
      if (openInvoiceForLine(result.transaction)) return;
      setSelectedTransaction(result.transaction); setSelectedLineItemId(entry.lineItemId);
      setDateEditorOpen(openDateEditor);
    } catch (nextError) {
      if (request === selectionRequest.current) setSelectionError(errorMessage(nextError));
    } finally {
      if (request === selectionRequest.current) setSelectingTransactionId(null);
    }
  }

  function closeSelectedTransaction() {
    selectionRequest.current += 1;
    setSelectedTransaction(null); setSelectedLineItemId(null); setSelectingTransactionId(null);
    setDateEditorOpen(false); setSelectionError("");
  }

  function resetBulkReview() {
    setBulkReview(null);
    setBulkError("");
  }

  function toggleBulkTransaction(transactionId: number) {
    setBulkSelected((current) => {
      const next = new Set(current);
      if (next.has(transactionId)) next.delete(transactionId);
      else next.add(transactionId);
      return next;
    });
    resetBulkReview();
  }

  async function submitBulkReplacement(apply: boolean) {
    if (bulkBusy || (apply && !bulkReview)) return;
    const request = ++bulkRequest.current;
    setBulkBusy(true);
    setBulkError("");
    try {
      const result = await api<PostingAccountReview>("/transactions/replace-posting-account", {
        method: "POST", body: JSON.stringify({ sourceAccountId: Number(bulkSource), targetAccountId: Number(bulkTarget),
          transactionIds: [...bulkSelected], reviewDigest: apply ? bulkReview?.reviewDigest : undefined }),
      }, token);
      if (!apply) {
        if (request === bulkRequest.current) setBulkReview(result);
        return;
      }
      if (request === bulkRequest.current) {
        setBulkEditing(false); setBulkSelected(new Set()); setBulkReview(null);
        setBulkNotice(`Moved ${result.splitCount} ${result.splitCount === 1 ? "split" : "splits"} across ${result.transactionCount} ${result.transactionCount === 1 ? "transaction" : "transactions"}.`);
      }
      await onChanged().catch(() => {
        if (request === bulkRequest.current) setBulkError("The splits moved, but the register could not refresh. Reload to see the updated balances.");
      });
    } catch (nextError) {
      if (request === bulkRequest.current) {
        setBulkReview(null);
        setBulkError(errorMessage(nextError));
      }
    } finally {
      if (request === bulkRequest.current) setBulkBusy(false);
    }
  }

  async function finishTransactionCardSave(saved: TransactionCardSave,
    group: SuspenseReviewGroup | undefined, currentEntry: AccountLedgerEntry) {
    const savedRegisterLine = saved.lineItems.find((line) => line.id === currentEntry.lineItemId);
    const movedOutOfSuspense = savedRegisterLine != null && savedRegisterLine.accountId !== account.id;
    const remainingPairRow = group?.kind === "transfer" ? group.rows.find((candidate) =>
      candidate.entry.transactionId !== saved.transactionId) : null;
    const [questions] = suspenseReviewOpen || suspensePairingOpen
      ? await Promise.all([loadOpenSuspenseQuestions(suspensePairingOpen ? account.id : undefined), onTransactionCreated()])
      : [null, await onTransactionCreated()];
    if (questions) setOpenSuspenseQuestions(questions);
    if (suspensePairingOpen) {
      setSuspensePairPreview(null);
      if (movedOutOfSuspense) setSelectedSuspenseLineIds((current) =>
        new Set([...current].filter((id) => id !== currentEntry.lineItemId)));
    }

    if (movedOutOfSuspense && remainingPairRow) {
      const destinationAccount = accountById.get(savedRegisterLine.accountId);
      const destinationAccountLabel = destinationAccount
        ? fullAccountNames.get(destinationAccount.id) ?? destinationAccount.name
        : `account #${savedRegisterLine.accountId}`;
      const followUp: SuspenseTransferFollowUp = {
        remainingLineItemId: remainingPairRow.entry.lineItemId,
        departedTransactionId: saved.transactionId,
        departedDescription: currentEntry.memo || currentEntry.description || `Transaction #${saved.transactionId}`,
        destinationAccountLabel,
      };
      const remainingQuestionIsOpen = questions?.some((question) =>
        question.lineItemId === remainingPairRow.entry.lineItemId) ?? true;
      if (remainingQuestionIsOpen) {
        const result = await api<{ transaction: TransactionDetail }>(
          `/transactions/${remainingPairRow.entry.transactionId}`, {}, token);
        selectionRequest.current += 1;
        setSuspenseTransferFollowUp(followUp);
        setSelectedTransaction(result.transaction);
        setSelectedLineItemId(remainingPairRow.entry.lineItemId);
        setSelectingTransactionId(null); setDateEditorOpen(false); setSelectionError("");
        setSuspenseReviewNotice(`Assigned transaction ${saved.transactionId} to ${destinationAccountLabel}. Its matching transaction is open next and remains in this suspense account.`);
        return;
      }
    }

    const finishedFollowUp = group?.kind === "transfer-follow-up";
    if (finishedFollowUp) setSuspenseTransferFollowUp(null);
    closeSelectedTransaction();
    if (finishedFollowUp) setSuspenseReviewNotice("Finished reviewing both sides of the likely transfer pair.");
  }

  function changeRegisterView(nextView: "basic" | "auto-split" | "journal") {
    if (view === nextView) return;
    if (selectedTransaction) {
      setSelectionError("Save or cancel the selected transaction before changing register views.");
      return;
    }
    setView(nextView);
  }

  function editKnownBalance(assertion: BalanceAssertion) {
    setKnownBalanceAnchorDate(assertion.date);
    setKnownBalanceAssertionId(assertion.id);
    setKnownBalanceDate(assertion.date);
    setKnownBalance(unitsToDecimal(assertion.knownBalanceUnits, assertion.scale));
    setKnownBalanceError(""); setKnownBalanceFormMode("edit-row");
  }

  function addKnownBalance(date: string) {
    setKnownBalanceAnchorDate(date);
    setKnownBalanceAssertionId(null);
    setKnownBalanceDate(date);
    setKnownBalance("");
    setKnownBalanceError(""); setKnownBalanceFormMode("add-row");
  }

  function addKnownBalanceForAnotherDate() {
    setKnownBalanceAnchorDate(null);
    setKnownBalanceAssertionId(null);
    setKnownBalanceDate(today());
    setKnownBalance("");
    setKnownBalanceError(""); setKnownBalanceFormMode("manual");
  }

  async function saveKnownBalance(event: FormEvent) {
    event.preventDefault(); setKnownBalanceBusy("save"); setKnownBalanceError("");
    try {
      await api("/balance-assertions", { method: "POST", body: JSON.stringify({
        accountId: account.id,
        balanceDate: knownBalanceDate,
        knownBalanceUnits: decimalToUnits(knownBalance, account.scale),
      }) }, token);
      await onChanged(); setKnownBalanceFormMode(null); setKnownBalanceAnchorDate(null);
      setKnownBalanceAssertionId(null); setKnownBalance("");
    } catch (nextError) { setKnownBalanceError(errorMessage(nextError)); }
    finally { setKnownBalanceBusy(""); }
  }

  async function deleteKnownBalance() {
    if (knownBalanceFormMode !== "edit-row" || knownBalanceAssertionId == null) return;
    if (!window.confirm(`Delete the known balance for ${formatRegisterDate(knownBalanceDate)}?`)) return;
    setKnownBalanceBusy("delete"); setKnownBalanceError("");
    try {
      await api(`/balance-assertions/${knownBalanceAssertionId}`, { method: "DELETE" }, token);
      await onChanged(); setKnownBalanceFormMode(null); setKnownBalanceAnchorDate(null);
      setKnownBalanceAssertionId(null); setKnownBalance("");
    } catch (nextError) { setKnownBalanceError(errorMessage(nextError)); }
    finally { setKnownBalanceBusy(""); }
  }

  async function reconcileThroughKnownBalance(assertion: BalanceAssertion) {
    if (!assertion.matches) {
      editKnownBalance(assertion);
      return;
    }
    if (selectedTransaction) {
      setReconciliationError("Save or cancel the selected transaction before reconciling this account.");
      return;
    }
    const dateLabel = formatRegisterDate(assertion.date);
    if (!window.confirm(`Reconcile ${account.name} through ${dateLabel}? This marks every posted line in this account on or before that date as reconciled.`)) return;
    setReconcilingAssertionId(assertion.id); setReconciliationMessage(""); setReconciliationError("");
    try {
      const result = await api<AccountReconciliationResult>(`/accounts/${account.id}/reconcile`, {
        method: "POST", body: JSON.stringify({ balanceDate: assertion.date }),
      }, token);
      await onChanged();
      const newlyLabel = `${result.newlyReconciledLineCount} line${result.newlyReconciledLineCount === 1 ? "" : "s"}`;
      const alreadyLabel = result.alreadyReconciledLineCount > 0
        ? ` ${result.alreadyReconciledLineCount} ${result.alreadyReconciledLineCount === 1 ? "was" : "were"} already reconciled.`
        : "";
      setReconciliationMessage(`Reconciled through ${formatRegisterDate(result.balanceDate)}: ${newlyLabel} updated.${alreadyLabel}`);
    } catch (nextError) {
      setReconciliationError(errorMessage(nextError));
    } finally {
      setReconcilingAssertionId(null);
    }
  }

  const knownBalanceForm = knownBalanceFormMode && <form id="known-balance-form" className="known-balance-form" onSubmit={saveKnownBalance}>
    <label>End of date<input type="date" required readOnly={knownBalanceFormMode === "edit-row"} value={knownBalanceDate}
      onChange={(event) => setKnownBalanceDate(event.target.value)} /></label>
    <label>Known ending balance ({account.currencyCode})<input required placeholder="Known balance" value={knownBalance}
      onChange={(event) => setKnownBalance(event.target.value)} /></label>
    <div className="known-balance-form-actions"><button className="secondary" disabled={knownBalanceBusy !== ""}>
      {knownBalanceBusy === "save" ? "Saving…" : "Save balance"}</button>
      {knownBalanceFormMode === "edit-row" && <button type="button" className="danger-button"
        disabled={knownBalanceBusy !== ""} onClick={() => void deleteKnownBalance()}>
        {knownBalanceBusy === "delete" ? "Deleting…" : "Delete known balance"}</button>}
      <button type="button" className="link-button" onClick={() => {
        setKnownBalanceFormMode(null); setKnownBalanceAnchorDate(null); setKnownBalanceAssertionId(null);
      }} disabled={knownBalanceBusy !== ""}>Cancel</button></div>
    {knownBalanceError && <p className="error">{knownBalanceError}</p>}
  </form>;

  return <><section className="account-register card">
    <div className="section-heading"><div>
      <div className="register-account-name"><h2>{account.name}</h2>
        <span className="register-account-currency" aria-label={`Account currency ${account.currencyCode}`}>
          · {account.currencyCode}</span>
        <button type="button" className="register-account-edit-button" aria-label={`Edit account ${account.name}`}
          title="Edit account" onClick={() => setShowAccountEditor(true)}>✎</button>
        {!loading && !error && <span className="register-transaction-count" title="Posted transactions in this account">
          {postedTransactionCount.toLocaleString()} {postedTransactionCount === 1 ? "transaction" : "transactions"}</span>}
        <div className="register-view-controls register-heading-view-controls" role="group" aria-label="Register view">
          <button className={view === "basic" ? "active" : ""} aria-pressed={view === "basic"}
            onClick={() => changeRegisterView("basic")}>Basic Ledger</button>
          <button className={view === "auto-split" ? "active" : ""} aria-pressed={view === "auto-split"}
            onClick={() => changeRegisterView("auto-split")}>Auto-Split Ledger</button>
          <button className={view === "journal" ? "active" : ""} aria-pressed={view === "journal"}
            onClick={() => changeRegisterView("journal")}>Transaction Journal</button>
        </div></div></div>
      <div className="register-heading-actions">
        <button type="button" className="secondary" onClick={onLookAhead}>Look ahead</button>
        {!paymentPicker && !suspenseReviewOpen && !suspensePairingOpen && entries.length > 0 && !bulkEditing &&
          <button type="button" className="secondary" disabled={bulkBusy || loading || Boolean(error)
            || Boolean(suspenseReviewBusy) || transactionEditorOpen} onClick={() => {
            setBulkNotice(""); resetBulkReview();
            setBulkSource(""); setBulkTarget(""); setBulkEditing(true);
          }}>Bulk edit</button>}
        <div className="register-current-balance">
          <div><span>Current balance</span>
            <strong>{unitsToDecimal(account.balanceUnits, account.scale)} {account.currencyCode}</strong></div>
          {importReviews.length > 0 && <small>Projected {unitsToDecimal(projectedImportBalanceUnits, account.scale)} {account.currencyCode}</small>}
        </div>
      </div></div>
    <AccountTags key={account.id} account={account} token={token}
      onBrowse={onBrowseAccountTag} onChanged={onAccountTagsChanged} />
    {bulkEditing && <section className="register-bulk-edit" aria-label="Bulk edit transactions">
      <div className="register-bulk-toolbar">
        <strong>Replace posting account</strong>
        <span>{bulkSelected.size} selected</span>
        <button type="button" className="link-button" disabled={bulkBusy} onClick={() => {
          setBulkEditing(false); setBulkSelected(new Set()); resetBulkReview();
        }}>Cancel</button>
      </div>
      <div className="register-bulk-fields">
        <div><span>From account</span><AccountCombobox label="Source posting account" value={bulkSource}
          choices={bulkAccounts.sources} disabled={bulkBusy} onChange={(value) => {
            setBulkSource(value); setBulkTarget(""); resetBulkReview();
          }} /></div>
        <div><span>To account</span><AccountCombobox label="Destination posting account" value={bulkTarget}
          choices={bulkAccounts.targets} disabled={bulkBusy || !bulkSource} onChange={(value) => {
            setBulkTarget(value); resetBulkReview();
          }} /></div>
      </div>
      <div className="register-bulk-toolbar">
        <button type="button" className="secondary" disabled={bulkBusy || !bulkAccounts.matching.length}
          onClick={() => { setBulkSelected(new Set(bulkAccounts.matching)); resetBulkReview(); }}>
          Select all matching in this register{bulkAccounts.matching.length ? ` (${bulkAccounts.matching.length})` : ""}</button>
        <button type="button" className="link-button" disabled={bulkBusy || !bulkSelected.size}
          onClick={() => { setBulkSelected(new Set()); resetBulkReview(); }}>Clear selection</button>
        {!bulkReview && <button type="button" className="primary" disabled={bulkBusy || loading || Boolean(error)
          || !bulkSource || !bulkTarget || !bulkSelected.size || bulkSelected.size > 10000}
          onClick={() => void submitBulkReplacement(false)}>{bulkBusy ? "Reviewing…" : "Review changes"}</button>}
      </div>
      {bulkSelected.size > 10000 && <p role="alert">Select at most 10,000 transactions per batch.</p>}
      {bulkReview && <div className="register-bulk-result" role="status">
        <p>{bulkReview.splitCount === 0 ? "No selected transactions have a split in the source account."
          : `${bulkReview.splitCount} ${bulkReview.splitCount === 1 ? "split" : "splits"} in ${bulkReview.transactionCount} of ${bulkReview.selectedCount} selected transactions match.`}</p>
        {bulkReview.invoiceCount > 0 && <p>Includes billing splits from {bulkReview.invoiceCount} posted {bulkReview.invoiceCount === 1 ? "invoice" : "invoices"}.</p>}
        {bulkReview.blockedTransactionIds.length > 0 ? <>
          <p>Protected splits block this batch.</p>
          <ul>{([
            ["Reconciled", bulkReview.blockers.reconciled], ["Protected invoice posting or payment", bulkReview.blockers.invoices],
            ["Destination ineligible for invoice billing", bulkReview.blockers.invoiceDestinations],
            ["Accounting question", bulkReview.blockers.questions], ["Statement evidence", bulkReview.blockers.statements],
          ] as const).filter(([, count]) => count > 0).map(([label, count]) => <li key={label}>{label} · {count}</li>)}</ul>
          <button type="button" className="secondary" onClick={() => {
            const blocked = new Set(bulkReview.blockedTransactionIds);
            setBulkSelected((current) => new Set([...current].filter((id) => !blocked.has(id))));
            resetBulkReview();
          }}>Deselect {bulkReview.blockedTransactionIds.length} blocked {bulkReview.blockedTransactionIds.length === 1 ? "transaction" : "transactions"}</button>
        </> : bulkReview.splitCount > 0 && <button type="button" className="primary"
          disabled={bulkBusy || loading || Boolean(error)} onClick={() => void submitBulkReplacement(true)}>
          {bulkBusy ? "Moving…" : `Move ${bulkReview.splitCount} ${bulkReview.splitCount === 1 ? "split" : "splits"}`}</button>}
      </div>}
    </section>}
    {bulkNotice && <p className="register-reconciliation-message" role="status">{bulkNotice}</p>}
    {bulkError && <p className="error" role="alert">{bulkError}</p>}
    {importReviews.map((review) => <div className="register-import-review" key={review.importPlanId}>
      <div><strong>{review.sourceSystem === "single_account_transaction_list"
        ? "Pending transaction-list import" : "Pending statement import"} · not posted</strong>
        {review.statementSummary ? <div className="register-import-summary">
          <span><b>Beginning</b>{statementSummaryDateAmount(review.statementSummary.beginningDate,
            review.statementSummary.beginningAmountUnits, review.statementSummary.currencyCode,
            review.statementSummary.scale)}</span>
          <span><b>Ending</b>{statementSummaryDateAmount(review.statementSummary.endingDate,
            review.statementSummary.endingAmountUnits, review.statementSummary.currencyCode,
            review.statementSummary.scale)}</span>
          <span><b>Transactions found</b>{review.statementSummary.transactionsFound}</span>
          <span><b>On acceptance</b>{review.statementSummary.newTransactionCount} new · {review.statementSummary.excludedTransactionCount} marked for exclusion{review.statementSummary.existingTransactionCount
            ? ` · ${review.statementSummary.existingTransactionCount} already in the ledger` : ""}</span>
          <span><b>Closing known balance</b>{review.statementSummary.closingBalanceStatus === "planned"
            ? "Will be recorded" : review.statementSummary.closingBalanceStatus === "preserved_matching"
              ? "Already recorded" : review.statementSummary.closingBalanceStatus === "preserved_conflicting"
                ? "Existing known balance differs and will not be overwritten" : "Not available"}</span>
          <span className={`register-import-balance-check ${review.statementSummary.balanceCheck.status}`}><b>Balance check</b>{review.statementSummary.balanceCheck.status === "unverified"
            ? "Could not be verified"
            : `${unitsToDecimal(review.statementSummary.balanceCheck.resultingEndingUnits ?? "0", review.statementSummary.scale)} ${review.statementSummary.currencyCode} ${review.statementSummary.balanceCheck.status === "matches" ? "matches" : `does not match ${unitsToDecimal(review.statementSummary.balanceCheck.statementEndingUnits ?? "0", review.statementSummary.scale)} ${review.statementSummary.currencyCode}`}`}</span>
        </div> : <small>{review.rows.length} proposed rows ({review.includedCount} included · {review.excludedCount} excluded) · {importReviewDateRange(review)}</small>}
        {review.signInterpretation && <small><b>Sign interpretation:</b> {review.signInterpretation.summary}
          {review.signsReversed ? " Signs have been reversed by the user in this preview." : ""}</small>}
        {review.exchangeDetailsStale && <small role="status">Exchange postings have changed since this preview was saved. Prepare a new preview before posting.</small>}
        <small>Saved in this account register. Review the highlighted rows below, then accept to post them. Expires {formatImportReviewExpiry(review.expiresAt)}.</small></div>
      <div className="register-heading-actions">
        {review.sourceSystem === "single_account_transaction_list" && !review.containsExchanges && <button type="button"
          className="secondary" disabled={importReviewBusy !== ""}
          onClick={() => void reverseImportReviewSigns(review)}>
          {importReviewBusy === `${review.importPlanId}:reverse-signs` ? "Reversing…"
            : review.signsReversed ? "Restore original signs" : "Reverse all movement signs"}</button>}
        <button type="button" className="primary" disabled={importReviewBusy !== "" || review.exchangeDetailsStale}
          onClick={() => void acceptImportReview(review)}>
          {importReviewBusy === review.importPlanId ? "Accepting…" : "Accept import settings"}</button>
      </div>
    </div>)}
    {account.suspense && <section className={`suspense-group-review ${suspenseReviewOpen || suspensePairingOpen ? "open" : ""}`}>
      {suspensePairingOpen ? <>
        <div className="suspense-group-review-heading"><div><strong>Pair transactions</strong>
          <small>{suspensePairCandidateIds.size === 0 ? "There are no open suspense lines to pair."
            : `Select two open suspense rows in the register. ${selectedSuspenseLineIds.size} of 2 selected.`}</small></div>
          <div className="suspense-pair-toolbar">
            {!suspensePairPreview && <button type="button" className="secondary"
              disabled={selectedSuspenseLineIds.size !== 2 || Boolean(suspenseReviewBusy) || transactionEditorOpen}
              onClick={reviewSuspensePair}>Review pair</button>}
            <button type="button" className="link-button" disabled={Boolean(suspenseReviewBusy)}
              onClick={() => void toggleSuspensePairing()}>Done</button>
          </div>
        </div>
        {suspensePairPreview && <div className="suspense-pair-preview">
          <div><strong>Choose which transaction to keep</strong>
            <small>{reviewedDifference === "0" ? "Both suspense lines will clear."
              : `${reviewedDifferenceLabel}${reviewedSats} will remain in ${account.name}.`}</small></div>
          <div className="suspense-pair-choices">
            {suspensePairPreview.rows.map((candidate) => <div key={candidate.entry.lineItemId}>
              <strong>{candidate.entry.description || candidate.entry.memo || "Untitled transaction"}</strong>
              <small>{(registerRowSplitAccounts(candidate, account.id, fullAccountNames) ?? "").split("\u0000").join(" + ")}</small>
              <span>{signedAccountMovement(candidate.totalAmountUnits, account)} in {account.name}</span>
              <button type="button" className="secondary" disabled={Boolean(suspenseReviewBusy) || transactionEditorOpen}
                onClick={() => void mergeSuspenseTransfer(suspensePairPreview.rows, candidate.entry.transactionId, true)}>
                {suspenseReviewBusy === `transfer:${candidate.entry.transactionId}` ? "Merging…"
                  : `Keep ${formatRegisterDate(candidate.date)} and merge`}
              </button>
            </div>)}
          </div>
        </div>}
      </> : !suspenseReviewOpen ? <><div><strong>Classify unresolved suspense lines in groups</strong>
        <small>Group this register by split account, then description. Select a group and remove any exceptions before assigning it.</small></div>
        <div className="suspense-pair-toolbar">
          {!paymentPicker && <button type="button" className="secondary" disabled={Boolean(suspenseReviewBusy)
            || bulkEditing || loading || Boolean(error) || transactionEditorOpen || entries.length === 0}
            onClick={() => void toggleSuspensePairing()}>
            {suspenseReviewBusy === "pair-load" ? "Loading questions…" : "Pair transactions"}</button>}
          <button type="button" className="secondary" disabled={Boolean(suspenseReviewBusy) || bulkEditing}
            onClick={() => void toggleSuspenseReview()}>
            {suspenseReviewBusy === "load" ? "Loading questions…" : "Review groups"}</button>
        </div></>
      : <><div className="suspense-group-review-heading"><div><strong>Likely transfers first, then split account → similar description prefix</strong>
        <small>{openSuspenseQuestionIds.size} unresolved line{openSuspenseQuestionIds.size === 1 ? "" : "s"} in {suspenseReviewGroups.length} group{suspenseReviewGroups.length === 1 ? "" : "s"}. Unique exact opposite suspense amounts within three days are shown as transfer pairs, including when counterpart postings use other currencies. Remaining lines are grouped by split account and description.</small></div>
        <button type="button" className="link-button" disabled={Boolean(suspenseReviewBusy)}
          onClick={() => void toggleSuspenseReview()}>Done</button></div>
        <div className="suspense-bulk-actions">
          <div><span>Destination account</span><AccountCombobox label="Destination account for selected suspense lines"
            value={suspenseTargetAccountId} choices={suspenseTargetChoices}
            onChange={setSuspenseTargetAccountId} placeholder="Type to filter accounts…" /></div>
          <button type="button" className="primary"
            disabled={selectedSuspenseLineIds.size === 0 || selectedSuspenseLineIds.size > 500
              || !suspenseTargetAccountId || Boolean(suspenseReviewBusy)}
            onClick={() => void assignSelectedSuspenseLines()}>
            {suspenseReviewBusy === "assign" ? "Assigning…"
              : `Assign ${selectedSuspenseLineIds.size || "selected"}`}</button>
          <button type="button" className="secondary suspense-identify-transfer"
            disabled={selectedSuspenseLineIds.size !== 2 || Boolean(suspenseReviewBusy)}
            onClick={identifySuspenseTransfer}>Identify transfer pair</button>
          <small>{selectedSuspenseLineIds.size > 500
            ? "Choose no more than 500 lines at once."
            : `${selectedSuspenseLineIds.size} selected`}</small>
        </div>
        <div className="purchase-evidence-actions">
          <div><strong>Need receipts before classifying?</strong>
            <small>Save the exact selection as an Accounting job, then let the agent match connected receipt emails or attached exports. Accounting checks the amount, allocates receipt tax and explicit discounts or fees, and prepares item-level suspense splits.</small></div>
          <button type="button" className="secondary"
            disabled={selectedSuspenseLineIds.size === 0 || selectedSuspenseLineIds.size > 500
              || Boolean(suspenseReviewBusy)} onClick={() => void createPurchaseEvidenceForSelection()}>
            {suspenseReviewBusy === "evidence-create" ? "Saving evidence job…"
              : `Collect evidence for ${selectedSuspenseLineIds.size || "selected"}`}</button>
        </div>
        {displayedPurchaseEvidenceJobs.map((job) => <div className="purchase-evidence-job" key={job.id}>
          <div><strong>Purchase evidence · {job.status.replaceAll("_", " ")}</strong>
            <small>{job.targetCount} selected · {job.matchedCount} matched · {job.unmatchedCount} unmatched · {job.itemCount} item lines</small>
            <code>{job.sourceRef}</code></div>
          {job.previewPurchases && job.previewPurchases.length > 0 && <details className="purchase-evidence-preview" open>
            <summary>Review {job.itemCount} proposed item line{job.itemCount === 1 ? "" : "s"}</summary>
            <div>{job.previewPurchases.map((purchase) => <article key={purchase.targetLineItemId}>
              <header><strong>{purchase.merchant || purchase.transactionDescription || "Purchase"}</strong>
                <span>{purchase.purchaseDate || purchase.transactionDate} · charge {unitsToDecimal(purchase.chargeAmountUnits, account.scale)} {account.currencyCode}</span></header>
              {purchase.items.map((item) => <div className="purchase-evidence-preview-item"
                key={item.purchaseEvidenceItemId}>
                <span>{item.description}{item.quantityDecimal ? ` · qty ${item.quantityDecimal}` : ""}</span>
                <span>pre-tax {unitsToDecimal(item.preTaxAmountUnits, account.scale)}
                  {BigInt(item.allocatedTaxAmountUnits) !== 0n
                    ? ` + tax ${unitsToDecimal(item.allocatedTaxAmountUnits, account.scale)}` : ""}
                  {BigInt(item.allocatedAdjustmentAmountUnits) !== 0n
                    ? ` + adjustments ${unitsToDecimal(item.allocatedAdjustmentAmountUnits, account.scale)}` : ""}
                  {` = ${unitsToDecimal(item.finalAmountUnits, account.scale)} ${account.currencyCode}`}</span>
              </div>)}
              {purchase.adjustments.length > 0 && <small>Receipt adjustments: {purchase.adjustments
                .map((adjustment) => `${adjustment.description} ${unitsToDecimal(adjustment.amountUnits, account.scale)} ${account.currencyCode}`)
                .join(" · ")}</small>}
              <small>Evidence: {purchase.sources.map((source) => source.displayName
                || source.sourceRecordId || source.sourceRef).join(" · ")}</small>
            </article>)}</div>
          </details>}
          <div className="purchase-evidence-job-buttons">
            <button type="button" className={`primary handoff-copy${purchaseEvidenceCopiedJobId === job.id ? " copied" : ""}`}
              disabled={Boolean(suspenseReviewBusy) || job.status === "committed"}
              onClick={() => void copyPurchaseEvidenceHandoff(job)}>
              {purchaseEvidenceCopiedJobId === job.id ? "✓ Handoff copied" : "Copy agent handoff"}</button>
            <button type="button" className="secondary" disabled={Boolean(suspenseReviewBusy)}
              onClick={() => void refreshPurchaseEvidenceJob(job)}>
              {suspenseReviewBusy === "evidence-refresh" ? "Refreshing…"
                : job.status === "preview_ready" && !job.previewPurchases ? "Load preview" : "Refresh status"}</button>
            {job.status === "preview_ready" && <button type="button" className="primary"
              disabled={Boolean(suspenseReviewBusy) || !job.previewPurchases}
              title={!job.previewPurchases ? "Load and review the proposed item lines first." : undefined}
              onClick={() => void commitPurchaseEvidence(job)}>
              {suspenseReviewBusy === "evidence-commit" ? "Splitting charges…" : "Apply item splits"}</button>}
            {job.status !== "ready" && job.status !== "committed" && <button type="button"
              className="link-button" disabled={Boolean(suspenseReviewBusy)}
              onClick={() => void restartPurchaseEvidence(job)}>
              {suspenseReviewBusy === "evidence-restart" ? "Restarting…" : "Restart evidence collection"}</button>}
          </div>
        </div>)}
        </>}
      {suspenseReviewNotice && <p className="suspense-review-notice" role="status">{suspenseReviewNotice}</p>}
      {suspenseReviewError && <p className="error" role="alert">{suspenseReviewError}</p>}
    </section>}
    {knownBalanceFormMode === "manual" && knownBalanceForm}
    {error && <p className="error">{error}</p>}
    {importReviewError && <p className="error" aria-live="assertive">{importReviewError}</p>}
    {selectionError && <p className="error">{selectionError}</p>}
    {reconciliationMessage && <p className="register-reconciliation-message" aria-live="polite">{reconciliationMessage}</p>}
    {reconciliationError && <p className="error" aria-live="assertive">{reconciliationError}</p>}
    {loading ? <p className="register-message" aria-live="polite">Loading account transactions…</p>
      : !error && displayedRegisterRows.length === 0 && !showNewTransaction
        && (account.placeholder || account.archivedAt)
      ? <p className="register-message">{suspenseReviewOpen
        ? "No open suspense questions remain in this account."
        : "No posted transactions or known balances in this account."}</p>
      : !error && <div className="register-table-wrap"><table className="register-table">
        <thead><tr>
          <RegisterSortHeader label="Date" sortKey="date" sort={registerSort} onSort={changeRegisterSort} />
          <RegisterSortHeader label="Description" sortKey="description" sort={registerSort} onSort={changeRegisterSort} />
          <RegisterSortHeader label="This account" sortKey="thisAccount" sort={registerSort} onSort={changeRegisterSort} />
          <RegisterSortHeader label="Other accounts" sortKey="otherAmounts" sort={registerSort} onSort={changeRegisterSort} />
          <RegisterSortHeader label="Split account(s)" sortKey="splitAccounts" sort={registerSort} onSort={changeRegisterSort} />
          <RegisterSortHeader label="Running balance" sortKey="runningBalance" sort={registerSort} onSort={changeRegisterSort} />
          <RegisterSortHeader label="Known balance" sortKey="knownBalance" sort={registerSort}
            onSort={changeRegisterSort} action={!account.placeholder && !account.archivedAt
              ? <button type="button" className="register-known-balance-header-action"
                  aria-label="Add known balance for another date" title="Add known balance for another date"
                  onClick={addKnownBalanceForAnotherDate}>+</button>
              : null} />
        </tr></thead>
        <tbody>{!suspenseReviewOpen && newRowsAtTop && newTransactionRows}
          {displayedRegisterRows.length === 0 && !showNewTransaction && <tr><td colSpan={7}
            className="register-empty-row">{suspenseReviewOpen
              ? "No open suspense questions remain in this account."
              : "No posted transactions or known balances in this account."}</td></tr>}
          {displayedRegisterRows.map((row) => {
          if (row.kind === "assertion") {
            const { assertion } = row;
            const projectedDifferenceUnits = (BigInt(assertion.knownBalanceUnits)
              - BigInt(row.projectedBalanceUnits)).toString();
            const projectedMatches = projectedDifferenceUnits === "0";
            const comparisonIncludesPendingImports = row.projectedBalanceUnits !== assertion.calculatedBalanceUnits;
            const canReconcile = assertion.matches && projectedMatches;
            return <Fragment key={`assertion-${assertion.id}`}><tr className={`register-assertion-row ${projectedMatches ? "matches" : "mismatch"}`}>
              <td>{formatRegisterDate(assertion.date)}</td>
              <td><strong>Known balance</strong><small className={projectedMatches ? undefined : "known-balance-difference"}>{projectedMatches
                ? comparisonIncludesPendingImports ? "Matches the projected register" : "Matches the ledger"
                : `Difference ${unitsToDecimal(projectedDifferenceUnits, assertion.scale)} ${assertion.currencyCode}${comparisonIncludesPendingImports ? " from the projected register" : ""}`}</small>
                {comparisonIncludesPendingImports && <small>Pending included imports are part of this comparison.</small>}
                {assertion.evidenceFiles?.map((evidence) => <button type="button" className="register-evidence-link"
                  key={evidence.id} onClick={() => void downloadEvidenceFile(
                    evidence.downloadPath ?? `/api/evidence-files/${evidence.id}/content`, evidence.fileName, token,
                  ).catch((nextError) => setReconciliationError(errorMessage(nextError)))}>
                  PDF evidence · {evidence.fileName}</button>)}</td>
              <td></td>
              <td></td><td>—</td>
              <td></td>
              <td className="amount known-balance"><div className="known-balance-controls">
                <button type="button" className={canReconcile ? "known-balance-reconcile" : "known-balance-edit"}
                  aria-label={canReconcile ? `Reconcile ${account.name} through ${assertion.date}` : `Edit known balance for ${assertion.date}`}
                  disabled={reconcilingAssertionId != null}
                  onClick={() => canReconcile ? void reconcileThroughKnownBalance(assertion) : editKnownBalance(assertion)}>
                  {unitsToDecimal(assertion.knownBalanceUnits, assertion.scale)}
                  {canReconcile && <small>{reconcilingAssertionId === assertion.id ? "Reconciling…" : "Reconcile"}</small>}
                </button>
                {canReconcile && <button type="button" className="known-balance-edit-icon"
                  aria-label={`Edit known balance for ${assertion.date}`} title="Edit known balance"
                  disabled={reconcilingAssertionId != null} onClick={() => editKnownBalance(assertion)}>✎</button>}
              </div></td>
            </tr>
              {knownBalanceFormMode === "edit-row" && knownBalanceAnchorDate === assertion.date
                && <tr className="register-known-balance-form-row"><td colSpan={7}>{knownBalanceForm}</td></tr>}
            </Fragment>;
          }
          if (row.kind === "import") {
            const review = importReviews.find((item) => item.importPlanId === row.importPlanId);
            if (!review) return null;
            const busyKey = `${review.importPlanId}:${row.row.externalId}`;
            const otherAccounts = row.row.otherLines.map((line) => line.accountFullName);
            return <Fragment key={`import-${row.importPlanId}-${row.row.externalId}`}>
              <tr className={`register-import-row ${row.row.decision === "exclude" ? "excluded" : "included"} ${view === "journal" ? "register-journal-header" : ""}`}>
                <td>{formatRegisterDate(row.date)}</td>
                <td className="register-description"><strong title={row.row.description ?? "Imported transaction"}>
                  {row.row.description || "Imported transaction"}</strong>
                  <small>{row.row.reason}</small>
                  {row.row.matchedTransactionIds.length > 0 && <small>
                    Possible duplicate of transaction {row.row.matchedTransactionIds.join(", ")}</small>}
                  <button type="button" className={`import-decision ${row.row.decision}`}
                    disabled={importReviewBusy !== ""}
                    aria-label={`${row.row.decision === "include" ? "Exclude" : "Include"} imported transaction ${row.row.sourceRecordId ?? row.row.externalId}`}
                    onClick={() => void setImportDecision(review, row.row,
                      row.row.decision === "include" ? "exclude" : "include")}>
                    {importReviewBusy === busyKey ? "Updating…"
                      : `Imported · ${row.row.decision}`}</button></td>
                <td className={`amount ${movementEffectClass(row.amountUnits, account.type)}`}>
                  {signedAccountMovement(row.amountUnits, account)}</td>
                <td className="amount">{row.row.otherLines.map((line, index) => {
                  const splitAccount = accountByFullName.get(line.accountFullName);
                  return <span className="import-other-amount" key={`${line.accountFullName}-${index}`}>
                    <small>{(line.currencyCode && line.memo) || (otherAccounts.length > 1 ? line.accountFullName : "")}</small>
                    {splitAccount ? signedAccountMovement(decimalToUnits(line.amountDecimal, splitAccount.scale), splitAccount)
                      : `${line.amountDecimal} ${line.currencyCode ?? account.currencyCode}`}</span>;
                })}</td>
                <td title={otherAccounts.join("\n") || undefined}>
                  {otherAccounts.length === 1 ? otherAccounts[0] : otherAccounts.length > 1 ? "Split" : "—"}</td>
                <td className="amount balance">{row.row.decision === "include"
                  ? unitsToDecimal(row.projectedBalanceUnits, account.scale) : ""}</td>
                <td></td>
              </tr>
              {view !== "basic" && [
                ...(view === "journal" ? [{ accountFullName: fullAccountNames.get(account.id) ?? account.name,
                  amountDecimal: row.row.amountDecimal, memo: row.row.memo, thisAccount: true }] : []),
                ...row.row.otherLines.map((line) => ({ ...line, thisAccount: false })),
              ].map((line, index) => {
                const splitAccount = line.thisAccount ? account : accountByFullName.get(line.accountFullName);
                const amountUnits = splitAccount ? decimalToUnits(line.amountDecimal, splitAccount.scale) : null;
                return <tr className={`register-line-item-row register-import-line ${row.row.decision === "exclude" ? "excluded" : ""}`}
                  key={`import-line-${row.importPlanId}-${row.row.externalId}-${index}`}>
                  <td></td><td>{line.memo && <small>{line.memo}</small>}</td>
                  <td className={`amount ${line.thisAccount && amountUnits
                    ? movementEffectClass(amountUnits, account.type) : ""}`}>
                    {line.thisAccount && amountUnits ? signedAccountMovement(amountUnits, account) : ""}</td>
                  <td className={`amount ${!line.thisAccount && splitAccount && amountUnits
                    ? movementEffectClass(amountUnits, splitAccount.type) : ""}`}>
                    {!line.thisAccount && splitAccount && amountUnits
                      ? signedAccountMovement(amountUnits, splitAccount) : !line.thisAccount ? line.amountDecimal : ""}</td>
                  <td title={line.accountFullName}><strong>{line.accountFullName}</strong></td><td></td><td></td>
                </tr>;
              })}
            </Fragment>;
          }
          const { entry } = row;
          const counterpartAccounts = [...new Map(entry.splits
            .filter((split) => split.accountId !== account.id)
            .map((split) => [split.accountId, split])).values()];
          const counterpartLabel = counterpartAccounts.length === 0 ? "—"
            : counterpartAccounts.length === 1 ? counterpartAccounts[0].accountName : "Split";
          const counterpartTitle = counterpartAccounts
            .map((split) => fullAccountNames.get(split.accountId) ?? split.accountName).join("\n");
          const suspenseGroup = suspenseGroupStartByLineItemId.get(entry.lineItemId);
          const rowSuspenseGroup = suspenseGroupByLineItemId.get(entry.lineItemId);
          const suspenseGroupLineIds = suspenseGroup?.rows.map((candidate) => candidate.entry.lineItemId) ?? [];
          const suspenseGroupSelectedCount = suspenseGroupLineIds
            .filter((lineItemId) => selectedSuspenseLineIds.has(lineItemId)).length;
          const suspenseGroupHeader = suspenseGroup && <tr className="suspense-register-group-row"
            id={suspenseGroup.kind === "transfer" ? suspenseGroup.id : undefined}
            tabIndex={suspenseGroup.kind === "transfer" ? -1 : undefined}>
            <td colSpan={7}><div className="suspense-register-group-content"><div><div>
              {suspenseGroup.kind === "transfer" ? <>
                <strong>Likely transfer pair</strong>
                <span>{suspenseGroup.manuallyIdentified ? "Manually identified · " : ""}Exact opposite amounts · {suspenseGroup.dateGapDays} day{suspenseGroup.dateGapDays === 1 ? "" : "s"} apart</span>
              </> : suspenseGroup.kind === "transfer-follow-up" ? <>
                <strong>Remaining side of likely transfer</strong>
                <span>Transaction #{suspenseGroup.departedTransactionId} was assigned to {suspenseGroup.destinationAccountLabel}</span>
              </> : <>
                <strong>{suspenseGroup.splitAccountLabel}</strong>
                <span>Similar description: {suspenseGroup.descriptionFamily}</span>
              </>}</div>
              <small>{suspenseGroup.kind === "transfer"
                ? "Choose which imported transaction supplies the surviving date and header. Both statement postings and their evidence remain connected to it."
                : suspenseGroup.kind === "transfer-follow-up"
                  ? `The matching transaction “${suspenseGroup.departedDescription}” no longer appears here because it no longer posts to this suspense account. Review this side next.`
                : `${suspenseGroup.rows.length} unresolved line${suspenseGroup.rows.length === 1 ? "" : "s"}`}</small></div>
              {suspenseGroup.kind === "transfer" ? <div className="suspense-transfer-actions">
                {suspenseGroup.rows.map((candidate) => <button type="button" className="secondary"
                  key={candidate.entry.transactionId} disabled={Boolean(suspenseReviewBusy)}
                  onClick={() => void mergeSuspenseTransfer(suspenseGroup.rows, candidate.entry.transactionId)}>
                  {suspenseReviewBusy === `transfer:${candidate.entry.transactionId}` ? "Merging…"
                    : `Keep ${formatRegisterDate(candidate.date)} · ${(registerRowSplitAccounts(candidate, account.id, fullAccountNames) ?? "transaction").split("\u0000").join(" + ")}`}
                </button>)}
                {suspenseGroup.manuallyIdentified && <button type="button" className="link-button"
                  disabled={Boolean(suspenseReviewBusy)} onClick={() => setIdentifiedSuspenseTransfers((current) =>
                    current.filter(([firstId, secondId]) => suspenseTransferGroupId(firstId, secondId) !== suspenseGroup.id))}>
                  Undo identification</button>}
              </div> : suspenseGroup.kind === "transfer-follow-up"
                ? <span className="suspense-follow-up-status">Next in pair</span>
                : <button type="button" className="secondary" disabled={Boolean(suspenseReviewBusy)}
                onClick={() => toggleSuspenseGroup(suspenseGroup)}>
                {suspenseGroupSelectedCount === suspenseGroup.rows.length
                  ? `Clear all ${suspenseGroup.rows.length}` : `Select all ${suspenseGroup.rows.length}`}</button>}
            </div></td>
          </tr>;
          const expanded = view !== "basic";
          const isEndOfDateEntry = lastEntryByDate.get(entry.date) === entry.lineItemId;
          const showAddKnownBalance = isEndOfDateEntry && !assertionDates.has(entry.date)
            && !account.placeholder && !account.archivedAt;
          const reconciliationStatusLabel = row.reconciledLineCount === row.currentAccountLineCount
            ? `Reconciled${row.reconciledThrough ? ` through ${formatRegisterDate(row.reconciledThrough)}` : ""}`
            : `${row.reconciledLineCount} of ${row.currentAccountLineCount} account postings reconciled`;
          const reconciliationIndicator = row.reconciledLineCount > 0 && <span
            className={`register-reconciliation-status ${row.reconciledLineCount === row.currentAccountLineCount ? "complete" : "partial"}`}
            role="img" aria-label={reconciliationStatusLabel} title={reconciliationStatusLabel}>
            <span aria-hidden="true">{row.reconciledLineCount === row.currentAccountLineCount ? "✓" : "◐"}</span>
          </span>;
          const knownBalanceAction = (showAddKnownBalance || reconciliationIndicator) && <div
            className="register-known-balance-cell">
            {showAddKnownBalance && <button type="button"
              className="known-balance-add" aria-label={`Add known balance for ${entry.date}`}
              aria-expanded={knownBalanceFormMode === "add-row" && knownBalanceAnchorDate === entry.date}
              aria-controls="known-balance-form" title={`Add known balance for ${formatRegisterDate(entry.date)}`}
              onClick={(event) => { event.stopPropagation(); addKnownBalance(entry.date); }}
              onKeyDown={(event) => event.stopPropagation()}>+</button>}
            {reconciliationIndicator}
          </div>;
          const rowBalanceForm = showAddKnownBalance && knownBalanceFormMode === "add-row" && knownBalanceAnchorDate === entry.date
            && <tr className="register-known-balance-form-row"><td colSpan={7}>{knownBalanceForm}</td></tr>;
          if (selectedTransaction?.id === entry.transactionId && !paymentPicker) {
            return <Fragment key={entry.lineItemId}>
              {suspenseGroupHeader}
              {newRowsAtTop && rowBalanceForm}
              <TransactionCard key={`${entry.transactionId}:${entry.lineItemId}`}
                accounts={accounts} currencies={currencies} initialAccountId={account.id}
                initialLineItemId={selectedLineItemId ?? entry.lineItemId}
                initialTransaction={selectedTransaction}
                initialDateEditorOpen={dateEditorOpen}
                evidenceFiles={entry.evidenceFiles}
                knownBalanceAction={knownBalanceAction} layout="register-edit" token={token}
                onDelete={selectedTransaction.invoiceLinks?.length ? undefined : () => setDeletingTransactionId(entry.transactionId)}
                onOpenInvoiceLinks={onOpenInvoiceLinks}
                onBrowseTag={onBrowseTag}
                onRecurrence={onRecurrence}
                onCancel={closeSelectedTransaction} onSaved={(saved) =>
                  finishTransactionCardSave(saved, rowSuspenseGroup, entry)} />
              {!newRowsAtTop && rowBalanceForm}
            </Fragment>;
          }
          return <Fragment key={entry.lineItemId}>
            {suspenseGroupHeader}
            {newRowsAtTop && rowBalanceForm}
            <LedgerTransactionRow date={entry.date} dateControl={<button type="button" className="register-date-edit"
                aria-label={`Edit date for transaction ${entry.transactionId}`}
                disabled={bulkEditing}
                onClick={(event) => { event.stopPropagation(); void activateTransaction(entry, true); }}
                onKeyDown={(event) => event.stopPropagation()}>{formatRegisterDate(entry.date)}</button>}
              onActivate={bulkEditing ? undefined : () => void activateTransaction(entry)}
              expanded={expanded} journal={view === "journal"}
              descriptionTitle={entry.memo || entry.description || "Untitled transaction"}
              description={suspenseReviewOpen && entry.memo ? entry.memo : entry.description || "Untitled transaction"}
              selection={<>{bulkEditing && <input type="checkbox"
                  aria-label={`Select transaction ${entry.transactionId}: ${entry.description || "Untitled transaction"}`}
                  checked={bulkSelected.has(entry.transactionId)} disabled={bulkBusy}
                  onClick={(event) => event.stopPropagation()}
                  onChange={() => toggleBulkTransaction(entry.transactionId)} />}
                {(suspenseReviewOpen || (suspensePairingOpen && row.currentAccountLineCount === 1
                  && row.reconciledLineCount === 0 && suspensePairCandidateIds.has(entry.lineItemId))) && <input type="checkbox"
                  aria-label={`Select suspense line ${entry.lineItemId}: ${entry.memo || entry.description || "Untitled transaction"}`}
                  checked={selectedSuspenseLineIds.has(entry.lineItemId)} disabled={Boolean(suspenseReviewBusy)
                    || (suspensePairingOpen && selectedSuspenseLineIds.size === 2 && !selectedSuspenseLineIds.has(entry.lineItemId))}
                  onClick={(event) => event.stopPropagation()}
                  onChange={() => toggleSuspenseLine(entry.lineItemId)} />}</>}
              descriptionDetails={<>{suspenseReviewOpen && entry.memo && entry.description && <small>Original charge: {entry.description}</small>}
                {entry.evidenceFiles.filter((file) => file.role === "purchase_breakdown" || file.role === "source_receipt")
                  .map((file) => <button type="button" className="register-evidence-link" key={`${file.id}:${file.role}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      void downloadEvidenceFile(file.downloadPath ?? `/api/evidence-files/${file.id}/content`, file.fileName, token)
                        .catch((error) => setSuspenseReviewError(errorMessage(error)));
                    }}>{file.role === "purchase_breakdown" ? "Receipt breakdown" : file.fileName}</button>)}
                {selectingTransactionId === entry.transactionId && <small>Opening transaction…</small>}
                {account.suspense && entry.reconciliationState !== "reconciled" && !entry.evidenceFiles.some((file) => file.role === "purchase_breakdown")
                  && !paymentPicker && !bulkEditing && !selectedTransaction &&
                  <button type="button" className="link-button past-split-action" disabled={Boolean(suspenseReviewBusy)}
                    onClick={(event) => { event.stopPropagation(); setPastSplitLineId(entry.lineItemId); }}>Use a past split</button>}</>}
              accountAmountClass={movementEffectClass(row.totalAmountUnits, account.type)}
              accountAmount={<>{signedAccountMovement(row.totalAmountUnits, account)}
                {paymentPicker && view !== "journal" && entry.splits.filter((line) => line.accountId === account.id
                  && isInvoiceDeposit(paymentPicker.target, account, line.amountUnits)).map((line) =>
                  <LedgerInvoicePaymentPicker key={line.lineItemId} {...paymentPicker} lineItemId={line.lineItemId}
                    label={row.currentAccountLineCount > 1 ? signedAccountMovement(line.amountUnits, account) : undefined}
                    token={token} />)}</>}
              splitAccounts={counterpartLabel} splitAccountsTitle={counterpartTitle || undefined}
              trailingCells={<><td className="amount balance">{unitsToDecimal(row.projectedBalanceUnits, account.scale)}</td>
                <td className="amount known-balance">{knownBalanceAction}</td></>} />
            {(view !== "basic" || (paymentPicker && selectedTransaction?.id === entry.transactionId)) && entry.splits
              .filter((split) => view === "journal" || split.accountId !== account.id)
              .map((split) => {
                const splitAccount = accountById.get(split.accountId);
                const isThisAccount = split.accountId === account.id;
                return <LedgerPostingRow key={split.lineItemId} memo={split.memo} accountName={split.accountName}
                  accountTitle={fullAccountNames.get(split.accountId) ?? split.accountName} isThisAccount={isThisAccount}
                  amount={splitAccount && signedAccountMovement(split.amountUnits, splitAccount)}
                  amountClass={splitAccount && movementEffectClass(split.amountUnits, splitAccount.type)}
                  onActivate={bulkEditing ? undefined : () => void activateTransaction(entry, false, split.lineItemId)}
                  lineActions={paymentPicker && isInvoiceDeposit(paymentPicker.target, splitAccount, split.amountUnits)
                    && <LedgerInvoicePaymentPicker {...paymentPicker} lineItemId={split.lineItemId} token={token} />}
                  trailingCells={<><td /><td /></>} />;
              })}
            {!newRowsAtTop && rowBalanceForm}
          </Fragment>;
        })}{!suspenseReviewOpen && !newRowsAtTop && newTransactionRows}</tbody>
      </table></div>}
    {!bulkEditing && !showNewTransaction && !loading && !error && !account.placeholder && !account.archivedAt
      && <div className="register-actions"><button className="primary"
      onClick={() => setShowNewTransaction(true)}>＋ New transaction</button></div>}
  </section>
    {pastSplitLineId != null && <PastSplitReview key={pastSplitLineId} lineItemId={pastSplitLineId} accounts={accounts}
      token={token} onClose={() => setPastSplitLineId(null)} onApplied={({ transactionId, lineItemIds }) => {
        setPastSplitLineId(null);
        setOpenSuspenseQuestions((current) => current.filter((question) => question.lineItemId !== pastSplitLineId));
        setSelectedSuspenseLineIds((current) => new Set([...current].filter((id) => id !== pastSplitLineId)));
        if (suspenseTransferFollowUp?.remainingLineItemId === pastSplitLineId) setSuspenseTransferFollowUp(null);
        setSuspenseReviewError("");
        setSuspenseReviewNotice(`Saved ${lineItemIds.length} replacement ${lineItemIds.length === 1 ? "split" : "splits"} on transaction #${transactionId}.`);
        void onChanged().catch(() => setSuspenseReviewError("The splits were saved. Reload the register to see the updated postings."));
      }} />}
    {showAccountEditor && <AccountEditDialog key={account.id} account={account} accounts={accounts} currencies={currencies}
      token={token} onClose={() => setShowAccountEditor(false)} onChanged={onChanged} />}
    {deletingTransactionId != null && <TransactionDeletionDialog scope="selected"
      transactionIds={[deletingTransactionId]} deleteAccounts={false} deleteImportHistory={false}
      token={token} onClose={() => setDeletingTransactionId(null)} onDeleted={async () => {
        closeSelectedTransaction(); await onChanged();
      }} />}
  </>;
}

function displayDate(value: string | null) {
  if (!value) return "Never";
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
}

function TransactionDeletionDialog({ scope, transactionIds, deleteAccounts, deleteImportHistory,
  token, onClose, onDeleted }: {
  scope: "all" | "selected"; transactionIds: number[]; deleteAccounts: boolean;
  deleteImportHistory: boolean; token: string;
  onClose: () => void; onDeleted: () => Promise<void>;
}) {
  const [preview, setPreview] = useState<TransactionDeletionPreview | null>(null);
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    api<TransactionDeletionPreview>("/data/transactions/delete-preview", {
      method: "POST", body: JSON.stringify({ scope,
        transactionIds: scope === "selected" ? transactionIds : [], deleteAccounts, deleteImportHistory }),
    }, token).then(setPreview).catch((nextError) => setError(errorMessage(nextError))).finally(() => setBusy(false));
  }, [scope, token, transactionIds, deleteAccounts, deleteImportHistory]);

  function requiredConfirmation(candidate: TransactionDeletionPreview) {
    const parts = [`${candidate.summary.transactionCount} ${candidate.summary.transactionCount === 1 ? "TRANSACTION" : "TRANSACTIONS"}`];
    if (candidate.summary.deleteAccounts) parts.push(`${candidate.summary.accountCount} ACCOUNTS`);
    if (candidate.summary.deleteImportHistory) parts.push(`${candidate.summary.importJobCount} IMPORT JOBS`);
    return `DELETE ${parts.join(" AND ")}`;
  }

  const singleTransaction = scope === "selected" && transactionIds.length === 1
    && preview?.summary.transactionCount === 1 && !preview.summary.deleteAccounts && !preview.summary.deleteImportHistory;
  const required = preview ? requiredConfirmation(preview) : "";
  const canDelete = Boolean(preview) && (singleTransaction || confirmation === required);

  async function commit() {
    if (!preview || busy || !canDelete) return;
    setBusy(true); setError("");
    try {
      await api("/data/transactions/delete-commit", { method: "POST", body: JSON.stringify({
        deletionPlanId: preview.deletionPlanId, previewDigest: preview.previewDigest,
      }) }, token);
      await onDeleted(); onClose();
    } catch (nextError) { setError(errorMessage(nextError)); }
    finally { setBusy(false); }
  }

  return <TransactionEditorModal eyebrow="Danger zone"
    title={scope === "all" ? deleteAccounts && deleteImportHistory ? "Clear ledger, accounts, and imports"
      : deleteAccounts ? "Clear ledger and accounts"
      : deleteImportHistory ? "Clear ledger and import history" : "Clear ledger transactions"
      : "Delete transaction"} onClose={onClose}>
    {busy && !preview && <p className="muted">Preparing an exact deletion preview…</p>}
    {preview && <>
      {singleTransaction ? <p>Delete transaction #{transactionIds[0]} and its ledger lines?</p> : <>
      <div className="deletion-summary">
        <div><span>Transactions</span><strong>{preview.summary.transactionCount}</strong></div>
        <div><span>Line items</span><strong>{preview.summary.lineItemCount}</strong></div>
        <div><span>Tags</span><strong>{preview.summary.tagAssignmentCount}</strong></div>
        {preview.summary.deleteAccounts
          ? <div><span>Accounts</span><strong>{preview.summary.accountCount}</strong></div>
          : <div><span>Legacy rates</span><strong>{preview.summary.exchangeRateCount}</strong></div>}
        {preview.summary.deleteImportHistory
          && <div><span>Import jobs</span><strong>{preview.summary.importJobCount}</strong></div>}
      </div>
      <p className="deletion-explanation">
        {preview.summary.deleteAccounts
          ? `The complete chart of accounts and ${preview.summary.balanceAssertionCount} known-balance records will also be removed. `
          : "Accounts are preserved. "}
        {preview.summary.deleteImportHistory
          ? `${preview.summary.importItemCount} imported transaction records and their import receipts will be removed, so they will not become misfits. `
          : "Import history is preserved and affected references are safely reopened or marked deleted. "}
        Currencies and your login remain.
      </p>
      <label>Type <code>{required}</code> to confirm
        <input autoComplete="off" value={confirmation} onChange={(event) => setConfirmation(event.target.value)} />
      </label>
      </>}
      <div className="destructive-actions"><button type="button" className="link-button" disabled={busy} onClick={onClose}>Cancel</button>
        <button type="button" className="danger-button" disabled={busy || !canDelete}
          onClick={() => void commit()}>{busy ? "Deleting…" : singleTransaction ? "Delete transaction" : "Permanently delete"}</button></div>
    </>}
    {error && <p className="error">{error}</p>}
  </TransactionEditorModal>;
}

function AccountDataDialog({ user, token, onClearLedger, onDeleted, onClose }: {
  user: User; token: string;
  onClearLedger: (deleteAccounts: boolean, deleteImportHistory: boolean) => void;
  onDeleted: () => void; onClose: () => void;
}) {
  const [summary, setSummary] = useState<DataSummary | null>(null);
  const [deleteAccounts, setDeleteAccounts] = useState(false);
  const [deleteImportHistory, setDeleteImportHistory] = useState(false);
  const [password, setPassword] = useState("");
  const [preview, setPreview] = useState<UserDeletionPreview | null>(null);
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState<"preview" | "delete" | "">("");
  const [error, setError] = useState("");

  useEffect(() => {
    api<{ summary: DataSummary }>("/data/summary", {}, token)
      .then((result) => setSummary(result.summary))
      .catch((nextError) => setError(errorMessage(nextError)));
  }, [token]);

  async function previewDeletion(event: FormEvent) {
    event.preventDefault(); setBusy("preview"); setError("");
    try {
      setPreview(await api<UserDeletionPreview>("/data/user/delete-preview", {
        method: "POST", body: JSON.stringify({ currentPassword: password }),
      }, token));
    } catch (nextError) { setError(errorMessage(nextError)); }
    finally { setBusy(""); }
  }

  async function deleteUser() {
    if (!preview || confirmation !== preview.confirmationText) return;
    setBusy("delete"); setError("");
    try {
      await api("/data/user/delete-commit", { method: "POST", body: JSON.stringify({
        deletionPlanId: preview.deletionPlanId,
        previewDigest: preview.previewDigest,
        currentPassword: password,
        confirmationText: confirmation,
      }) }, token);
      onDeleted();
    } catch (nextError) { setError(errorMessage(nextError)); }
    finally { setBusy(""); }
  }

  return <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => {
    if (event.target === event.currentTarget) onClose();
  }}><section className="agent-dialog account-data-dialog" role="dialog" aria-modal="true" aria-labelledby="account-data-title">
    <div className="dialog-heading"><div><p className="eyebrow">Settings</p><h2 id="account-data-title">Account &amp; data</h2></div>
      <button type="button" className="dialog-close" aria-label="Close account and data settings" onClick={onClose}>×</button></div>
    <section className="settings-section"><h3>Ledger data</h3>
      <p>{summary ? `${summary.transactionCount} transactions · ${summary.accountCount} accounts · ${summary.importJobCount} import jobs`
        : "Counting all stored accounting data…"}</p>
      <label className="checkbox-field data-delete-choice"><input type="checkbox" checked={deleteAccounts}
        disabled={Boolean(summary?.invoiceCount)}
        onChange={(event) => setDeleteAccounts(event.target.checked)} />
        Also delete the complete chart of accounts and known balances</label>
      {Boolean(summary?.invoiceCount) && <p className="muted">Saved invoices require the chart of accounts.</p>}
      <label className="checkbox-field data-delete-choice"><input type="checkbox" checked={deleteImportHistory}
        onChange={(event) => setDeleteImportHistory(event.target.checked)} />
        Also delete all {summary?.importJobCount ?? ""} import jobs and their staged or misfit records</label>
      <button type="button" className="danger-button"
        disabled={!summary || (summary.transactionCount === 0 && (!deleteAccounts || summary.accountCount === 0)
          && (!deleteImportHistory || summary.importJobCount === 0))}
        onClick={() => onClearLedger(deleteAccounts, deleteImportHistory)}>Review exact data deletion</button>
      <small>{deleteImportHistory ? "Selected import history will be removed instead of resurfacing as misfits. " : "Import history remains. "}
        {!deleteAccounts && "Accounts remain. "}Currencies and your login remain.</small>
    </section>
    <section className="settings-section danger-zone"><h3>Delete user account</h3>
      <p>Permanently deletes {user.email} and all accounting data owned by it.</p>
      {!preview ? <form onSubmit={previewDeletion}><label>Current password
        <input type="password" required autoComplete="current-password" value={password}
          onChange={(event) => setPassword(event.target.value)} /></label>
        <button className="danger-button" disabled={Boolean(busy)}>{busy === "preview" ? "Preparing preview…" : "Review complete account deletion"}</button>
      </form> : <>
        <div className="deletion-summary">
          <div><span>Transactions</span><strong>{preview.summary.transactionCount}</strong></div>
          <div><span>Accounts</span><strong>{preview.summary.accountCount}</strong></div>
          <div><span>Invoices</span><strong>{preview.summary.invoiceCount}</strong></div>
          <div><span>Evidence files</span><strong>{preview.summary.evidenceFileCount}</strong></div>
          <div><span>Import jobs</span><strong>{preview.summary.importJobCount}</strong></div>
          <div><span>Rate sources</span><strong>{preview.summary.rateSourceCount}</strong></div>
          <div><span>API tokens</span><strong>{preview.summary.apiTokenCount}</strong></div>
        </div>
        <label>Type <code>{preview.confirmationText}</code>
          <input autoComplete="off" value={confirmation} onChange={(event) => setConfirmation(event.target.value)} />
        </label>
        <button type="button" className="danger-button" disabled={Boolean(busy) || confirmation !== preview.confirmationText}
          onClick={() => void deleteUser()}>{busy === "delete" ? "Deleting account…" : "Permanently delete my account"}</button>
      </>}
      {error && <p className="error">{error}</p>}
    </section>
  </section></div>;
}

function CurrencyManagerDialog({ currencies, accounts, token, onClose, onChanged }: {
  currencies: Currency[]; accounts: Account[]; token: string;
  onClose: () => void; onChanged: () => Promise<void>;
}) {
  const [catalogQuery, setCatalogQuery] = useState("");
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [editingCurrency, setEditingCurrency] = useState<Currency | null>(null);
  const [currencyCode, setCurrencyCode] = useState("");
  const [currencyDisplayName, setCurrencyDisplayName] = useState("");
  const [currencyType, setCurrencyType] = useState<Exclude<CurrencyType, "iso_4217">>("security");
  const [currencyScale, setCurrencyScale] = useState("4");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const usageByCurrency = useMemo(() => {
    const usage = new Map<number, number>();
    for (const account of accounts) {
      usage.set(account.currencyId, (usage.get(account.currencyId) ?? 0) + 1);
    }
    return usage;
  }, [accounts]);
  const inUseCurrencies = currencies.filter((currency) => usageByCurrency.has(currency.id));
  const personalCurrencies = currencies.filter((currency) => currency.userDefined);
  const normalizedQuery = catalogQuery.trim().toLocaleLowerCase("en-US");
  const catalogMatches = normalizedQuery
    ? currencies.filter((currency) => !currency.userDefined && [currency.code, currency.displayName, currency.type]
      .some((value) => value.toLocaleLowerCase("en-US").includes(normalizedQuery)))
    : [];
  const structuralFieldsLocked = Boolean(editingCurrency && usageByCurrency.has(editingCurrency.id));

  function closeCurrencyForm() {
    setShowCreateForm(false); setEditingCurrency(null); setError("");
  }

  function beginCreate() {
    setEditingCurrency(null); setCurrencyCode(""); setCurrencyDisplayName("");
    setCurrencyType("security"); setCurrencyScale("4"); setError(""); setShowCreateForm(true);
  }

  function beginEdit(currency: Currency) {
    setEditingCurrency(currency); setCurrencyCode(currency.code); setCurrencyDisplayName(currency.displayName);
    setCurrencyType(currency.type as Exclude<CurrencyType, "iso_4217">); setCurrencyScale(String(currency.scale));
    setError(""); setShowCreateForm(true);
  }

  async function saveCurrency(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError("");
    try {
      await api(editingCurrency ? `/currencies/${editingCurrency.id}` : "/currencies", {
        method: editingCurrency ? "PATCH" : "POST", body: JSON.stringify({
        code: currencyCode,
        displayName: currencyDisplayName,
        type: currencyType,
        scale: Number(currencyScale),
      }) }, token);
      closeCurrencyForm(); await onChanged();
    } catch (nextError) { setError(errorMessage(nextError)); }
    finally { setBusy(false); }
  }

  function currencyRow(currency: Currency, showUsage: boolean, editable = false) {
    const accountCount = usageByCurrency.get(currency.id);
    return <div className="currency-row" key={currency.id}>
      <div><strong>{currency.code}</strong><span>{currency.displayName}</span></div>
      <div className="currency-row-meta">
        <small>{currency.type === "iso_4217" ? "ISO 4217" : currency.type} · {currency.scale} decimals</small>
        {showUsage && accountCount && <small>{accountCount} {accountCount === 1 ? "account" : "accounts"}</small>}
        {!showUsage && <small>{accountCount ? "In use" : currency.userDefined ? "Not currently used" : "Catalog"}</small>}
        {editable && <button type="button" className="currency-edit-button" onClick={() => beginEdit(currency)}>Edit</button>}
      </div>
    </div>;
  }

  return <div className="dialog-backdrop" role="presentation" onMouseDown={(event) => {
    if (event.target === event.currentTarget) onClose();
  }}><section className="agent-dialog currency-manager-dialog" role="dialog" aria-modal="true"
    aria-labelledby="currency-manager-title">
    <div className="dialog-heading"><div><p className="eyebrow">Accounting units</p>
      <h2 id="currency-manager-title">Currencies &amp; securities</h2></div>
      <button type="button" className="dialog-close" aria-label="Close currencies and securities" onClick={onClose}>×</button></div>
    <p className="muted">Currencies in the ledger appear first. Search the full catalog only when you need another one.</p>

    <section className="settings-section currency-manager-section"><div className="currency-section-heading">
      <div><h3>In use</h3><p>Assigned to one or more accounts in your chart.</p></div>
      <span>{inUseCurrencies.length}</span></div>
      <div className="currency-list">{inUseCurrencies.map((currency) => currencyRow(currency, true))}
        {!inUseCurrencies.length && <p className="assertion-empty">No currencies are in use yet.</p>}
      </div>
    </section>

    <section className="settings-section currency-manager-section"><div className="currency-section-heading">
      <div><h3>Personal units</h3><p>Your securities, funds, crypto assets, commodities, and custom units.</p></div>
      <button type="button" className="secondary" onClick={showCreateForm ? closeCurrencyForm : beginCreate}>
        {showCreateForm ? "Cancel" : "＋ Add unit"}</button></div>
      {showCreateForm && <form className="compact-form currency-create-form" onSubmit={saveCurrency}>
        <strong>{editingCurrency ? `Edit ${editingCurrency.code}` : "Add a personal unit"}</strong>
        <div className="form-row"><input required disabled={structuralFieldsLocked} maxLength={50} placeholder="Code or ticker" value={currencyCode}
          onChange={(event) => setCurrencyCode(event.target.value.toUpperCase())} />
          <select disabled={structuralFieldsLocked} value={currencyType} onChange={(event) => setCurrencyType(event.target.value as Exclude<CurrencyType, "iso_4217">)}>
            <option value="security">Security / fund</option><option value="crypto">Crypto</option>
            <option value="commodity">Commodity</option><option value="custom">Custom unit</option>
          </select></div>
        <input required maxLength={255} placeholder="Display name" value={currencyDisplayName}
          onChange={(event) => setCurrencyDisplayName(event.target.value)} />
        <label>Decimal places<input required disabled={structuralFieldsLocked} type="number" min="0" max="18" value={currencyScale}
          onChange={(event) => setCurrencyScale(event.target.value)} /></label>
        {structuralFieldsLocked && <small className="currency-edit-note">This unit is assigned to an account. Its code, type, and decimal places are locked so existing amounts keep their meaning.</small>}
        {error && <p className="error">{error}</p>}
        <button className="primary" disabled={busy}>{busy ? "Saving…" : editingCurrency ? "Save unit" : "Create unit"}</button>
      </form>}
      <div className="currency-list">{personalCurrencies.map((currency) => currencyRow(currency, false, true))}
        {!personalCurrencies.length && <p className="assertion-empty">No personal units yet.</p>}
      </div>
    </section>

    <section className="settings-section currency-manager-section"><h3>Currency catalog</h3>
      <p>Search standard currencies and shared accounting units by code or name.</p>
      <label className="catalog-search">Search catalog<input value={catalogQuery} placeholder="For example, PEN or Peruvian sol"
        onChange={(event) => setCatalogQuery(event.target.value)} /></label>
      <div className="currency-list">{catalogMatches.map((currency) => currencyRow(currency, false))}
        {!normalizedQuery && <p className="assertion-empty">Enter a code or name to browse the catalog.</p>}
        {normalizedQuery && !catalogMatches.length && <p className="assertion-empty">No catalog currencies match “{catalogQuery.trim()}”.</p>}
      </div>
    </section>
  </section></div>;
}

function AppMenu({ open, onToggle, onCurrencies, onAgentAccess, onAccountData, onSignOut }: {
  open: boolean; onToggle: () => void; onCurrencies: () => void; onAgentAccess: () => void;
  onAccountData: () => void; onSignOut: () => void;
}) {
  return <div className="app-menu"><button type="button" className="header-menu-button" aria-label="Open application menu"
    aria-expanded={open} onClick={onToggle}><span aria-hidden="true">☰</span></button>
    {open && <div className="app-menu-popover" role="menu">
      <button type="button" role="menuitem" onClick={onCurrencies}>Currencies &amp; securities</button>
      <button type="button" role="menuitem" onClick={onAccountData}>Account &amp; data</button>
      <button type="button" role="menuitem" onClick={onAgentAccess}>Agent access</button>
      <button type="button" role="menuitem" onClick={onSignOut}>Sign out</button>
    </div>}
  </div>;
}

function AgentAccessDialog({ loginToken, onClose }: { loginToken: string; onClose: () => void }) {
  const [credentials, setCredentials] = useState<ApiTokenCredential[]>([]);
  const [name, setName] = useState("My accounting agent");
  const [expiresAt, setExpiresAt] = useState("");
  const [createdToken, setCreatedToken] = useState("");
  const [copied, setCopied] = useState<"url" | "token" | "">("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const endpoint = mcpEndpointUrl();

  async function loadCredentials() {
    const result = await api<{ tokens: ApiTokenCredential[] }>("/auth/tokens", {}, loginToken);
    setCredentials(result.tokens);
  }

  useEffect(() => {
    void loadCredentials().catch((nextError) => setError(errorMessage(nextError)));
  }, []);

  async function createCredential(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError(""); setCreatedToken("");
    try {
      const result = await api<CreatedApiToken>("/auth/tokens", {
        method: "POST",
        body: JSON.stringify({
          name,
          expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
        }),
      }, loginToken);
      setCreatedToken(result.token);
      setCredentials((current) => [result.credential, ...current]);
      setName("My accounting agent"); setExpiresAt("");
    } catch (nextError) { setError(errorMessage(nextError)); }
    finally { setBusy(false); }
  }

  async function revokeCredential(credential: ApiTokenCredential) {
    if (!window.confirm(`Revoke “${credential.name}”? Any agent using it will immediately lose access.`)) return;
    setError("");
    try {
      await api(`/auth/tokens/${credential.id}`, { method: "DELETE" }, loginToken);
      await loadCredentials();
    } catch (nextError) { setError(errorMessage(nextError)); }
  }

  async function copy(value: string, target: "url" | "token") {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(target);
      window.setTimeout(() => setCopied(""), 1800);
    } catch {
      setError("Clipboard access was blocked. Select the value and copy it manually.");
    }
  }

  return <div className="dialog-backdrop" role="presentation">
    <section className="agent-dialog" role="dialog" aria-modal="true" aria-labelledby="agent-access-title">
      <div className="dialog-heading"><div><p className="eyebrow">Integrations</p><h2 id="agent-access-title">Agent access</h2></div>
        <button className="dialog-close" aria-label="Close agent access" onClick={onClose}>×</button></div>
      <p className="muted">Generate a private bearer token here, then enter this MCP URL and token in your agent's Add MCP dialog. The agent can list first-class accounting.account objects; each postable account advertises an Import statement action that starts the four-question workflow.</p>

      <div className="connection-field"><label>MCP URL</label><div><input readOnly value={endpoint} onFocus={(event) => event.currentTarget.select()} />
        <button className="secondary" onClick={() => void copy(endpoint, "url")}>{copied === "url" ? "Copied" : "Copy"}</button></div></div>

      {createdToken && <section className="new-token-notice" aria-live="polite">
        <strong>Copy this API token now.</strong>
        <p>For security, Accounting cannot show it again after you close this dialog.</p>
        <div><input aria-label="New API token" readOnly value={createdToken} onFocus={(event) => event.currentTarget.select()} />
          <button className="primary" onClick={() => void copy(createdToken, "token")}>{copied === "token" ? "Copied" : "Copy token"}</button></div>
      </section>}

      <form className="token-form" onSubmit={createCredential}>
        <label>Token name<input required maxLength={128} value={name} onChange={(event) => setName(event.target.value)} /></label>
        <label>Expires <span>(optional)</span><input type="datetime-local" value={expiresAt} onChange={(event) => setExpiresAt(event.target.value)} /></label>
        <button className="primary" disabled={busy}>{busy ? "Generating…" : "Generate API token"}</button>
      </form>
      {error && <p className="error">{error}</p>}

      <div className="token-list-heading"><h3>Generated tokens</h3><span>{credentials.length}</span></div>
      <div className="token-list">{credentials.map((credential) => {
        const expired = credential.expiresAt != null && new Date(credential.expiresAt).getTime() <= Date.now();
        const status = credential.revokedAt ? "Revoked" : expired ? "Expired" : "Active";
        return <div className="token-row" key={credential.id}><div><strong>{credential.name}</strong>
          <code>{credential.prefix}…</code><small>Created {displayDate(credential.createdAt)} · Last used {displayDate(credential.lastUsedAt)}</small></div>
          <div><span className={`token-status ${status.toLowerCase()}`}>{status}</span>
            {!credential.revokedAt && !expired && <button className="danger-link" onClick={() => void revokeCredential(credential)}>Revoke</button>}</div></div>;
      })}
        {!credentials.length && <p className="empty-token-list">No API tokens yet.</p>}
      </div>
    </section>
  </div>;
}

function RecentAccountNav({ currentAccount, recentAccounts, accounts, active, onSelect }: {
  currentAccount: Account;
  recentAccounts: Account[];
  accounts: Account[];
  active: boolean;
  onSelect: (account: Account) => void;
}) {
  const [open, setOpen] = useState(false);
  const controlRef = useRef<HTMLDivElement>(null);
  const paths = useMemo(() => accountFullNames(accounts), [accounts]);

  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: PointerEvent) => {
      if (!controlRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [open]);

  function choose(account: Account) {
    setOpen(false);
    onSelect(account);
  }

  return <div className={`recent-account-nav ${active ? "active" : ""}`} ref={controlRef}
    onKeyDown={(event) => {
      if (event.key === "Escape" && open) {
        event.stopPropagation();
        setOpen(false);
      }
    }}>
    <button type="button" className="recent-account-current" aria-pressed={active}
      title={`Return to ${paths.get(currentAccount.id) ?? currentAccount.name}`}
      onClick={() => choose(currentAccount)}>← {currentAccount.name}</button>
    <button type="button" className="recent-account-toggle" aria-label="Show recent accounts"
      aria-expanded={open} onClick={() => setOpen((current) => !current)}>▾</button>
    {open && <div className="recent-account-menu" role="menu">
      <strong>Recent accounts</strong>
      {recentAccounts.map((account) => <button type="button" role="menuitem" key={account.id}
        className={account.id === currentAccount.id ? "selected" : ""} onClick={() => choose(account)}>
        <span>{paths.get(account.id) ?? account.name}</span><small>{account.currencyCode}</small>
      </button>)}
    </div>}
  </div>;
}

export default function App() {
  const [token, setToken] = useState(() => localStorage.getItem(tokenKey));
  const [user, setUser] = useState<User | null>(null);
  const [currencies, setCurrencies] = useState<Currency[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [assertions, setAssertions] = useState<BalanceAssertion[]>([]);
  const [ledgerRevision, setLedgerRevision] = useState(0);
  const [importJobs, setImportJobs] = useState<TransactionImportJob[]>([]);
  const [selected, setSelected] = useState<TransactionDetail | null>(null);
  const [taggedGroup, setTaggedGroup] = useState<LedgerTag | null>(null);
  const [taggedAccounts, setTaggedAccounts] = useState<LedgerTag | null>(null);
  const [recurrenceReview, setRecurrenceReview] = useState<RecurrenceRequest | null>(null);
  const [lookAhead, setLookAhead] = useState<{ accountId: number | null } | null>(null);
  const [recurrenceRevision, setRecurrenceRevision] = useState(0);
  const ledgerSelectionRequest = useRef(0);
  const [selectedAccountId, setSelectedAccountId] = useState<number | null>(null);
  const [recentAccountState, setRecentAccountState] = useState<{ personId: number | null; ids: number[] }>({
    personId: null, ids: [],
  });
  const [accountLedgerEntries, setAccountLedgerEntries] = useState<AccountLedgerEntry[]>([]);
  const [accountLedgerLoading, setAccountLedgerLoading] = useState(false);
  const [accountLedgerError, setAccountLedgerError] = useState("");
  const [accountLedgerRefresh, setAccountLedgerRefresh] = useState(0);
  const [openRegisterTransaction, setOpenRegisterTransaction] = useState<{
    transactionId: number; lineItemId: number;
  } | null>(null);
  const [verification, setVerification] = useState("");
  const [showAgentAccess, setShowAgentAccess] = useState(false);
  const [showCurrencyManager, setShowCurrencyManager] = useState(false);
  const [showAccountData, setShowAccountData] = useState(false);
  const [showAppMenu, setShowAppMenu] = useState(false);
  const [deletionRequest, setDeletionRequest] = useState<{
    scope: "all" | "selected"; transactionIds: number[]; deleteAccounts: boolean;
    deleteImportHistory: boolean;
  } | null>(null);
  const [workspaceView, setWorkspaceView] = useState<WorkspaceView>(
    () => linkedWorkspaceFromHash(window.location.hash) ?? "chart",
  );
  const [pendingInvoicePayment, setPendingInvoicePayment] = useState<InvoicePaymentTarget | null>(null);
  const [paymentReturn, setPaymentReturn] = useState<InvoicePaymentReturn | null>(null);
  const [invoiceLinkChoices, setInvoiceLinkChoices] = useState<LedgerInvoiceLink[]>([]);
  const [loading, setLoading] = useState(true);
  const mainContentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!user) {
      setRecentAccountState({ personId: null, ids: [] });
      return;
    }
    let ids: number[] = [];
    try {
      const stored = JSON.parse(localStorage.getItem(recentAccountsKey(user.personId)) ?? "[]");
      if (Array.isArray(stored)) ids = stored.filter((id): id is number => Number.isInteger(id) && id > 0).slice(0, 10);
    } catch {
      // Ignore malformed local history and rebuild it as accounts are visited.
    }
    setRecentAccountState({ personId: user.personId, ids });
  }, [user?.personId]);

  useEffect(() => {
    if (!user || accounts.length === 0) return;
    const availableIds = new Set(accounts.map((account) => account.id));
    const persistedIds = accounts.filter((account) => account.lastViewedAt != null)
      .sort((left, right) => String(right.lastViewedAt).localeCompare(String(left.lastViewedAt)) || right.id - left.id)
      .map((account) => account.id);
    setRecentAccountState((current) => {
      const localIds = current.personId === user.personId ? current.ids : [];
      const ids = [...persistedIds, ...localIds.filter((id) => !persistedIds.includes(id))]
        .filter((id) => availableIds.has(id)).slice(0, 10);
      if (current.personId === user.personId && ids.length === current.ids.length
        && ids.every((id, index) => id === current.ids[index])) return current;
      localStorage.setItem(recentAccountsKey(user.personId), JSON.stringify(ids));
      return { personId: user.personId, ids };
    });
  }, [accounts, user?.personId]);

  function revealMainContent() {
    requestAnimationFrame(() => {
      const content = mainContentRef.current;
      if (!content) return;
      content.scrollIntoView({ behavior: "smooth", block: "start" });
      content.focus({ preventScroll: true });
    });
  }

  function rememberAccount(account: Account) {
    if (!user || !token) return;
    setSelectedAccountId(account.id);
    setRecentAccountState((current) => {
      const currentIds = current.personId === user.personId
        ? current.ids.filter((id) => accounts.some((candidate) => candidate.id === id)) : [];
      const ids = [account.id, ...currentIds.filter((id) => id !== account.id)].slice(0, 10);
      localStorage.setItem(recentAccountsKey(user.personId), JSON.stringify(ids));
      return { personId: user.personId, ids };
    });
    void api<{ accountId: number; lastViewedAt: string }>(`/accounts/${account.id}/view`, { method: "POST" }, token)
      .then((result) => setAccounts((current) => current.map((candidate) => candidate.id === result.accountId
        ? { ...candidate, lastViewedAt: result.lastViewedAt } : candidate)))
      .catch(() => { /* Keep the local recent-account fallback when persistence is temporarily unavailable. */ });
  }

  function selectAccount(account: Account) {
    rememberAccount(account);
    selectWorkspaceView("account");
  }

  function selectWorkspaceView(view: WorkspaceView) {
    setWorkspaceView(view);
    const current = linkedWorkspaceFromHash(window.location.hash);
    const viewHash = workspaceHashes[view];
    if (viewHash) {
      if (view !== current) window.history.pushState(null, "", viewHash);
    } else if (current) {
      window.history.pushState(null, "", `${window.location.pathname}${window.location.search}`);
    }
    revealMainContent();
  }

  function beginPaymentBrowse(target: InvoicePaymentTarget) {
    setPendingInvoicePayment(target);
    setPaymentReturn(null);
    selectWorkspaceView("chart");
  }

  function finishPaymentBrowse(credit?: InvoicePaymentCredit) {
    if (!pendingInvoicePayment) return;
    setPaymentReturn({ invoiceId: pendingInvoicePayment.invoiceId, credit, postingDraft: pendingInvoicePayment.postingDraft });
    setPendingInvoicePayment(null);
    selectWorkspaceView("invoices");
  }

  function openLedgerInvoice(link: LedgerInvoiceLink) {
    setInvoiceLinkChoices([]);
    setPendingInvoicePayment(null);
    setPaymentReturn({
      invoiceId: link.invoiceId,
      focusId: link.kind === "payment" ? `invoice-payment-${link.paymentId}`
        : link.invoiceLineId ? `invoice-line-${link.invoiceLineId}` : "invoice-receivable-account",
    });
    selectWorkspaceView("invoices");
  }

  function openLedgerInvoiceLinks(links: LedgerInvoiceLink[]) {
    if (links.length === 1) openLedgerInvoice(links[0]);
    if (links.length > 1) setInvoiceLinkChoices(links);
  }

  useEffect(() => {
    if (workspaceView === "invoices" && pendingInvoicePayment) {
      setPaymentReturn({ invoiceId: pendingInvoicePayment.invoiceId });
      setPendingInvoicePayment(null);
    }
  }, [workspaceView, pendingInvoicePayment]);

  useEffect(() => {
    if (!token) { setUser(null); setCurrencies([]); setLoading(false); return; }
    setLoading(true);
    api<{ user: User }>("/auth/me", {}, token).then((result) => setUser(result.user)).catch(() => {
      localStorage.removeItem(tokenKey); setToken(null);
    }).finally(() => setLoading(false));
  }, [token]);

  useEffect(() => {
    const syncViewFromUrl = () => {
      const linked = linkedWorkspaceFromHash(window.location.hash);
      setWorkspaceView((current) => linked ?? (workspaceHashes[current] ? "chart" : current));
    };
    window.addEventListener("popstate", syncViewFromUrl);
    window.addEventListener("hashchange", syncViewFromUrl);
    return () => {
      window.removeEventListener("popstate", syncViewFromUrl);
      window.removeEventListener("hashchange", syncViewFromUrl);
    };
  }, []);

  async function refresh() {
    if (!token) return;
    const [currencyResult, accountResult, assertionResult, importJobResult] = await Promise.all([
      api<{ currencies: Currency[] }>("/currencies", {}, token),
      api<{ accounts: Account[] }>("/accounts", {}, token),
      api<{ assertions: BalanceAssertion[] }>("/balance-assertions", {}, token),
      api<{ jobs: TransactionImportJob[] }>("/transaction-import-jobs", {}, token),
    ]);
    setCurrencies(currencyResult.currencies); setAccounts(accountResult.accounts);
    setAssertions(assertionResult.assertions); setLedgerRevision((revision) => revision + 1);
    setImportJobs(importJobResult.jobs);
  }
  useEffect(() => { if (token && user) void refresh(); }, [token, user]);

  useEffect(() => {
    if (!token || selectedAccountId == null) {
      setAccountLedgerEntries([]); setAccountLedgerError(""); setAccountLedgerLoading(false); return;
    }
    let active = true;
    setAccountLedgerLoading(true); setAccountLedgerError("");
    api<{ entries: AccountLedgerEntry[] }>(`/accounts/${selectedAccountId}/ledger`, {}, token)
      .then((result) => { if (active) setAccountLedgerEntries(result.entries); })
      .catch((nextError) => { if (active) { setAccountLedgerEntries([]); setAccountLedgerError(errorMessage(nextError)); } })
      .finally(() => { if (active) setAccountLedgerLoading(false); });
    return () => { active = false; };
  }, [token, selectedAccountId, accountLedgerRefresh]);

  useEffect(() => {
    if (selectedAccountId != null && !accounts.some((account) => account.id === selectedAccountId)) {
      setSelectedAccountId(null);
      setWorkspaceView("chart");
    }
  }, [accounts, selectedAccountId]);

  function authenticated(nextToken: string, nextUser: User) {
    localStorage.setItem(tokenKey, nextToken); setToken(nextToken); setUser(nextUser);
  }
  function logout() {
    localStorage.removeItem(tokenKey); setToken(null); setUser(null); setSelectedAccountId(null);
    setRecentAccountState({ personId: null, ids: [] });
    setImportJobs([]); setSelected(null); setTaggedGroup(null); setTaggedAccounts(null); setWorkspaceView("chart");
    setShowAppMenu(false); setShowAgentAccess(false); setShowAccountData(false); setDeletionRequest(null);
    setOpenRegisterTransaction(null);
    setPendingInvoicePayment(null); setPaymentReturn(null); setInvoiceLinkChoices([]);
    setRecurrenceReview(null); setLookAhead(null);
  }
  async function refreshAfterTransaction() {
    await refresh();
    if (token && selected) {
      try {
        const result = await api<{ transaction: TransactionDetail }>(`/transactions/${selected.id}`, {}, token);
        setSelected(result.transaction);
      } catch { setSelected(null); }
    }
    setAccountLedgerRefresh((current) => current + 1);
  }
  async function selectTransaction(id: number) {
    if (!token) return;
    const request = ++ledgerSelectionRequest.current;
    const { transaction } = await api<{ transaction: TransactionDetail }>(`/transactions/${id}`, {}, token);
    if (request === ledgerSelectionRequest.current) setSelected(transaction);
  }
  function clearLedgerSelection() {
    ledgerSelectionRequest.current += 1;
    setSelected(null);
  }
  function openTransactionInRegister(transaction: TransactionDetail) {
    const linkedLineIds = new Set(transaction.invoiceLinks?.map((link) => link.lineItemId));
    const available = transaction.lineItems.filter((line) => !linkedLineIds.has(line.id)
      && accounts.some((account) => account.id === line.accountId));
    const line = available.find((candidate) => BigInt(candidate.amountUnits) > 0n) ?? available[0];
    if (!line) {
      setSelected(transaction);
      selectWorkspaceView("activity");
      return;
    }
    const targetAccount = accounts.find((account) => account.id === line.accountId);
    if (!targetAccount) return;
    setOpenRegisterTransaction({ transactionId: transaction.id, lineItemId: line.id });
    selectAccount(targetAccount);
  }
  async function verify() {
    if (!token) return;
    setVerification("Checking every posted transaction…");
    try {
      const result = await api<{ valid: boolean; checked: number }>("/ledger/verify", { method: "POST", body: "{}" }, token);
      setVerification(`Verified: all ${result.checked} posted transactions balance.`);
    } catch (error) { setVerification(errorMessage(error)); }
  }

  if (loading) return <div className="loading">Loading accounting…</div>;
  if (!token || !user) return <AuthScreen onAuthenticated={authenticated} />;
  const selectedAccount = accounts.find((account) => account.id === selectedAccountId) ?? null;
  const groupAccount = workspaceView === "account" ? selectedAccount ?? undefined : undefined;
  function updateAccountTags(accountId: number, tags: LedgerTag[]) {
    setAccounts((current) => current.map((account) => account.id === accountId ? { ...account, tags } : account));
  }
  const recentAccounts = (recentAccountState.personId === user.personId ? recentAccountState.ids : [])
    .map((id) => accounts.find((account) => account.id === id)).filter((account): account is Account => account != null);
  const currentAccount = selectedAccount ?? recentAccounts[0] ?? null;
  const unresolvedMisfits = importJobs.reduce((total, job) => total + job.progress.transaction_totals.unresolved_exceptions, 0);
  const paymentPicker = pendingInvoicePayment ? { target: pendingInvoicePayment, onChoose: finishPaymentBrowse } : null;
  return <div className="app-shell"><header><div><p className="eyebrow">Time v3 Tech</p><h1>Accounting</h1></div><div className="user-menu"><span>{user.name}</span>
    <AppMenu open={showAppMenu} onToggle={() => setShowAppMenu((current) => !current)}
      onCurrencies={() => { setShowAppMenu(false); setShowCurrencyManager(true); }}
      onAccountData={() => { setShowAppMenu(false); setShowAccountData(true); }}
      onAgentAccess={() => { setShowAppMenu(false); setShowAgentAccess(true); }}
      onSignOut={logout} /></div></header>
    <main className="workspace">
      <div className="workspace-navigation">
      <nav className="workspace-nav" aria-label="Accounting views">
        <button className={workspaceView === "chart" ? "active" : ""} aria-pressed={workspaceView === "chart"}
          onClick={() => selectWorkspaceView("chart")}>Chart of accounts</button>
        {currentAccount && <RecentAccountNav currentAccount={currentAccount} recentAccounts={recentAccounts}
          accounts={accounts} active={workspaceView === "account"} onSelect={selectAccount} />}
        <button className={workspaceView === "statements" ? "active" : ""} aria-pressed={workspaceView === "statements"}
          onClick={() => selectWorkspaceView("statements")}>Import</button>
        <button className={workspaceView === "activity" ? "active" : ""} aria-pressed={workspaceView === "activity"}
          onClick={() => selectWorkspaceView("activity")}>Search</button>
        <button className={workspaceView === "invoices" ? "active" : ""} aria-pressed={workspaceView === "invoices"}
          onClick={() => pendingInvoicePayment ? finishPaymentBrowse() : selectWorkspaceView("invoices")}>Invoices</button>
        <button type="button" className={workspaceView === "exchange-rates" ? "active" : ""}
          aria-pressed={workspaceView === "exchange-rates"} onClick={() => selectWorkspaceView("exchange-rates")}>Exchange Rates</button>
        <button className={workspaceView === "misfits" ? "active" : ""} aria-pressed={workspaceView === "misfits"}
          onClick={() => selectWorkspaceView("misfits")}>Import issues
          {unresolvedMisfits > 0 && <span>{unresolvedMisfits}</span>}</button>
      </nav>
      {pendingInvoicePayment && workspaceView !== "invoices" && <div className="invoice-payment-banner">
        <span><strong>Applying payment to invoice #{pendingInvoicePayment.invoiceNumber}.</strong> Find the money coming into your account and click Apply deposit.</span>
        <button type="button" className="secondary" onClick={() => finishPaymentBrowse()}>Cancel and return to invoice</button>
      </div>}
      </div>
      <div id="import-misfits" className="main-column" ref={mainContentRef} tabIndex={-1}>
        {workspaceView === "chart"
          ? <ChartOfAccounts accounts={accounts} currencies={currencies} selectedAccountId={selectedAccountId}
              token={token} onSelectAccount={selectAccount} onChanged={refresh}
              onBrowseAccountTag={setTaggedAccounts} onAccountTagsChanged={updateAccountTags} />
          : workspaceView === "invoices"
          ? <InvoiceWorkspace token={token} accounts={accounts} onPostingChanged={refreshAfterTransaction}
            paymentReturn={paymentReturn} onPaymentReturnHandled={setPaymentReturn} onFindPayment={beginPaymentBrowse} onOpenPosting={async (id) => {
            const { transaction } = await api<{ transaction: TransactionDetail }>(`/transactions/${id}`, {}, token);
            openTransactionInRegister(transaction);
          }} />
          : workspaceView === "exchange-rates"
          ? <ExchangeRatesWorkspace token={token} currencies={currencies} onOpenTransaction={async (id, signal) => {
            const { transaction } = await api<{ transaction: TransactionDetail }>(`/transactions/${id}`, { signal }, token);
            if (!signal.aborted) openTransactionInRegister(transaction);
          }} />
          : workspaceView === "misfits"
          ? <ImportMisfits jobs={importJobs} accounts={accounts} currencies={currencies} token={token} onChanged={refresh} />
          : workspaceView === "statements"
          ? <StatementWorkspace accounts={accounts} assertions={assertions} token={token}
              initialAccountId={selectedAccountId} onAccountSelected={(accountId) => {
                const account = accounts.find((candidate) => candidate.id === accountId);
                if (account) rememberAccount(account);
              }} onChanged={refresh} />
          : workspaceView === "account" && selectedAccount
          ? <AccountRegister account={selectedAccount} accounts={accounts} currencies={currencies}
              entries={accountLedgerEntries} assertions={assertions}
              loading={accountLedgerLoading} error={accountLedgerError} token={token} paymentPicker={paymentPicker}
              onOpenInvoiceLinks={openLedgerInvoiceLinks}
              onBrowseTag={setTaggedGroup}
              onBrowseAccountTag={setTaggedAccounts} onAccountTagsChanged={updateAccountTags}
              onRecurrence={setRecurrenceReview} recurrenceRevision={recurrenceRevision}
              onLookAhead={() => setLookAhead({ accountId: selectedAccount.id })}
              openTransaction={openRegisterTransaction}
              onOpenTransactionHandled={() => setOpenRegisterTransaction(null)}
              onTransactionCreated={refreshAfterTransaction}
              onChanged={refreshAfterTransaction} />
          : <Ledger onBrowseTag={setTaggedGroup}
              onRecurrence={setRecurrenceReview} recurrenceRevision={recurrenceRevision}
              onLookAhead={() => setLookAhead({ accountId: null })}
              accounts={accounts} ledgerRevision={ledgerRevision} selected={selected}
              token={token} paymentPicker={paymentPicker} onClearSelection={clearLedgerSelection}
              onOpenInvoiceLinks={openLedgerInvoiceLinks}
              onOpenInRegister={openTransactionInRegister}
              onDelete={(id) => setDeletionRequest({ scope: "selected", transactionIds: [id],
                deleteAccounts: false, deleteImportHistory: false })}
              onVerify={() => void verify()} verification={verification} />}</div></main>
    {taggedAccounts && <TransactionEditorModal eyebrow="Tagged accounts" title={tagName(taggedAccounts)}
      onClose={() => setTaggedAccounts(null)}>
      <TaggedAccounts accounts={accounts} tagId={taggedAccounts.id}
        onSelect={(account) => { setTaggedAccounts(null); selectAccount(account); }} />
    </TransactionEditorModal>}
    {taggedGroup && <div hidden={recurrenceReview != null || deletionRequest != null}><TransactionEditorModal
      eyebrow="Tagged transactions" title={tagName(taggedGroup)} onClose={() => setTaggedGroup(null)}>
      <TaggedTransactionGroup key={`${taggedGroup.id}:${recurrenceRevision}`} tagId={taggedGroup.id} token={token}
        showAccountAmount={Boolean(groupAccount)}
        onRecurrence={(tag) => setRecurrenceReview(tag.key === "accounting.recurrence" ? { tagId: tag.id } : { sourceTag: tag })}
        renderTransaction={(transaction) => <LedgerTransactionDetail transaction={transaction} accounts={accounts} token={token}
          group={{ account: groupAccount }}
          paymentPicker={paymentPicker} onBrowseTag={setTaggedGroup} matchedTagId={taggedGroup.id} onRecurrence={setRecurrenceReview}
          onOpenInRegister={(entry) => { setTaggedGroup(null); openTransactionInRegister(entry); }}
          onOpenInvoiceLinks={(links) => { setTaggedGroup(null); openLedgerInvoiceLinks(links); }}
          onDelete={(id) => setDeletionRequest({ scope: "selected", transactionIds: [id],
            deleteAccounts: false, deleteImportHistory: false })}
          onTagsChanged={() => {
            setRecurrenceRevision((revision) => revision + 1);
            if (selected?.id === transaction.id) void selectTransaction(selected.id).catch(() => clearLedgerSelection());
          }} />} />
    </TransactionEditorModal></div>}
    {lookAhead && <div hidden={recurrenceReview != null}><TransactionEditorModal eyebrow="Ledger" title="Look ahead"
      onClose={() => setLookAhead(null)}>
      <LookAhead token={token} accounts={accounts} initialAccountId={lookAhead.accountId} revision={recurrenceRevision}
        onManage={(tagId) => setRecurrenceReview({ tagId })} />
    </TransactionEditorModal></div>}
    {recurrenceReview && <TransactionEditorModal eyebrow="Recurring transactions"
      title={"tagId" in recurrenceReview ? "Edit recurring series" : "Set up recurrence"} onClose={() => setRecurrenceReview(null)}>
      <RecurrenceSetup request={recurrenceReview} token={token} account={groupAccount} accounts={accounts}
        onCancel={() => setRecurrenceReview(null)}
        onSaved={(tagId, label) => {
          setRecurrenceReview(null);
          setRecurrenceRevision((revision) => revision + 1);
          setTaggedGroup((current) => current?.id === tagId ? { id: tagId, key: "accounting.recurrence", value: label } : current);
          if (selected && workspaceView === "activity") void selectTransaction(selected.id).catch(() => clearLedgerSelection());
        }} />
    </TransactionEditorModal>}
    {invoiceLinkChoices.length > 0 && <TransactionEditorModal eyebrow="Applied payments" title="Open an invoice"
      onClose={() => setInvoiceLinkChoices([])}>
      <div className="ledger-invoice-payment-splits">{invoiceLinkChoices.map((link) => {
        const formatter = link.kind === "payment" ? new Intl.NumberFormat(undefined, { style: "currency", currency: link.currency }) : null;
        const amount = formatter && link.kind === "payment"
          ? formatter.format(link.amountMinor / 10 ** (formatter.resolvedOptions().maximumFractionDigits ?? 2)) : null;
        return <button type="button" className="secondary"
          key={link.kind === "payment" ? link.paymentId : link.lineItemId} onClick={() => openLedgerInvoice(link)}>
          Invoice #{link.invoiceNumber}{amount && ` · ${amount} applied`}
        </button>;
      })}</div>
    </TransactionEditorModal>}
    {showAgentAccess && <AgentAccessDialog loginToken={token} onClose={() => setShowAgentAccess(false)} />}
    {showCurrencyManager && <CurrencyManagerDialog currencies={currencies} accounts={accounts}
      token={token} onClose={() => setShowCurrencyManager(false)} onChanged={refresh} />}
    {showAccountData && <AccountDataDialog user={user} token={token} onClose={() => setShowAccountData(false)}
      onClearLedger={(deleteAccounts, deleteImportHistory) => { setShowAccountData(false);
        setDeletionRequest({ scope: "all", transactionIds: [], deleteAccounts, deleteImportHistory }); }}
      onDeleted={logout} />}
    {deletionRequest && <TransactionDeletionDialog scope={deletionRequest.scope}
      transactionIds={deletionRequest.transactionIds} deleteAccounts={deletionRequest.deleteAccounts}
      deleteImportHistory={deletionRequest.deleteImportHistory}
      token={token} onClose={() => setDeletionRequest(null)}
      onDeleted={async () => {
        setSelected(null); await refresh(); setAccountLedgerRefresh((current) => current + 1);
        if (taggedGroup) setRecurrenceRevision((revision) => revision + 1);
      }} />}
  </div>;
}
