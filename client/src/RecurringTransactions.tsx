import { FormEvent, useEffect, useMemo, useState } from "react";
import { addDays, recurrenceCadences, recurrenceDate, suggestRecurrenceCadence,
  type RecurrenceCadence } from "../../shared/recurrence-calendar.mjs";
import { api } from "./api";
import { descriptionFamily } from "./description-family";
import { debitIncreasesAccount, unitsToDecimal } from "./money";
import { formatRegisterDate, GroupedLedgerTransaction } from "./LedgerTransactionRows";
import type { DisplayTransaction } from "./TransactionDetailView";
import TransactionGroupView from "./TransactionGroupView";
import type { Account, LedgerTag, TransactionDetail } from "./types";

export type RecurrenceRequest = { transaction: TransactionDetail; label: string }
  | { tagId: number; transaction?: TransactionDetail } | { sourceTag: LedgerTag; transaction?: TransactionDetail };
type Posting = Pick<TransactionDetail["lineItems"][number], "accountId" | "amountUnits" | "valueUnits">;
type Occurrence = Pick<TransactionDetail, "id" | "date" | "description" | "state">
  & { alreadyRecurring?: boolean; postings?: Posting[] };
type Candidate = Pick<Occurrence, "id" | "date" | "description"> & { valuationCurrencyId: number; postings: Posting[] };
type Series = { tagId: number; label: string; anchorDate: string; cadence: RecurrenceCadence;
  templateTransactionId: number | null; active: boolean };
type Forecast = { series: Series[]; through: string; projected: Array<{
  tagId: number; date: string; overdue: boolean; transaction: Omit<DisplayTransaction, "date">;
}> };

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const dateOrder = (left: Occurrence, right: Occurrence) => right.date.localeCompare(left.date) || right.id - left.id;

const eligibleOccurrence = (entry: Occurrence, asOf: string) =>
  entry.state === "posted" && entry.date <= asOf && !entry.alreadyRecurring;

function localDate() {
  const now = new Date();
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("-");
}

function similarOccurrences(source: TransactionDetail, candidates: Candidate[]): Occurrence[] {
  const sourceDescription = descriptionFamily(source.description ?? "").key;
  const tokens = new Set(sourceDescription.split(" ").filter(Boolean));
  const position = (line: Posting) => `${line.accountId}:${BigInt(line.amountUnits) < 0n ? "-" : "+"}`;
  const sourcePositions = new Set(source.lineItems.map(position));
  const totalValue = (postings: Posting[]) => postings.reduce((total, line) => {
    const value = BigInt(line.valueUnits ?? 0);
    return total + (value > 0n ? value : 0n);
  }, 0n);
  const sourceAmount = totalValue(source.lineItems.map((line) => ({ ...line,
    valueUnits: line.valueUnits ?? (line.currencyId === source.valuationCurrencyId ? line.amountUnits : null) })));
  return candidates.flatMap((candidate) => {
    const family = descriptionFamily(candidate.description ?? "").key;
    const exact = Boolean(sourceDescription) && family === sourceDescription;
    const words = new Set(family.split(" ").filter(Boolean));
    const shared = [...words].filter((word) => tokens.has(word)).length;
    const similarity = shared / Math.max(words.size, tokens.size, 1);
    const accounts = new Set(candidate.postings.map(position));
    const sharedAccounts = [...accounts].filter((account) => sourcePositions.has(account)).length;
    const sameAmount = source.valuationCurrencyId === candidate.valuationCurrencyId && sourceAmount > 0n
      && totalValue(candidate.postings) === sourceAmount;
    const interval = suggestRecurrenceCadence([source.date, candidate.date]) ? 1 : 0;
    const similar = similarity >= 0.5 && (sharedAccounts > 0 || sameAmount);
    const samePostings = sameAmount && sharedAccounts > 0 && sharedAccounts === sourcePositions.size && sharedAccounts === accounts.size;
    if (!exact && !similar && !(samePostings && interval)) return [];
    const score = (exact ? 12 : similarity * 7) + Math.min(sharedAccounts, 4) * 2 + (sameAmount ? 2 : 0) + interval;
    return [{ id: candidate.id, date: candidate.date, description: candidate.description, state: "posted", postings: candidate.postings, score }];
  }).sort((left, right) => right.score - left.score || dateOrder(left, right)).slice(0, 24);
}

function OccurrenceReview({ occurrence, detail, token, account, accounts, checked, eligible, onToggle }: {
  occurrence: Occurrence; detail?: TransactionDetail; token: string; account?: Account; accounts: Account[];
  checked: boolean; eligible: boolean; onToggle: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [loaded, setLoaded] = useState<TransactionDetail | null>(null);
  const [error, setError] = useState("");
  const transaction = detail ?? loaded;
  useEffect(() => {
    if (!expanded || transaction) return;
    const controller = new AbortController();
    setError("");
    void api<{ transaction: TransactionDetail }>(`/transactions/${occurrence.id}`, { signal: controller.signal }, token)
      .then((result) => { if (!controller.signal.aborted) setLoaded(result.transaction); })
      .catch((nextError) => { if (!controller.signal.aborted) setError(errorText(nextError)); });
    return () => controller.abort();
  }, [expanded, occurrence.id, token, transaction]);
  const previewLines = transaction ? [] : occurrence.postings?.flatMap((posting, index) => {
    const splitAccount = accounts.find(({ id }) => id === posting.accountId);
    return splitAccount ? [{ ...posting, id: index, memo: null, accountName: splitAccount.name,
      scale: splitAccount.scale, currencyCode: splitAccount.currencyCode }] : [];
  }) ?? [];
  return <GroupedLedgerTransaction transaction={transaction ?? { ...occurrence, lineItems: previewLines }} account={account}
    accounts={accounts} expanded={expanded}
    selection={<input type="checkbox" checked={checked} disabled={!eligible} onChange={onToggle}
      aria-label={`Select ${occurrence.description || "untitled transaction"} on ${occurrence.date}`} />}
    descriptionDetails={<>
      {!eligible && <small>{occurrence.alreadyRecurring ? "In another series"
        : occurrence.state === "posted" ? "Future dated" : occurrence.state}</small>}
      <button type="button" className="link-button" aria-expanded={expanded}
        onClick={() => setExpanded((current) => !current)}>{expanded ? "Hide transaction" : "View transaction"}</button>
      {expanded && !transaction && (error ? <small className="error" role="alert">{error}</small>
        : <small role="status">Loading transaction…</small>)}
    </>} />;
}

export function RecurrenceSetup({ request, token, account, accounts, onSaved, onCancel }: {
  request: RecurrenceRequest; token: string; onSaved: (tagId: number, label: string) => void; onCancel: () => void;
  account?: Account; accounts: Account[];
}) {
  const [asOf] = useState(localDate);
  const [source, setSource] = useState<TransactionDetail | null>(request.transaction ?? null);
  const [label, setLabel] = useState("label" in request ? request.label : "sourceTag" in request ? request.sourceTag.value : "");
  const [series, setSeries] = useState<Series | null>(null);
  const [history, setHistory] = useState<Occurrence[]>(request.transaction ? [request.transaction] : []);
  const [suggestions, setSuggestions] = useState<Occurrence[]>([]);
  const [chosen, setChosen] = useState<number[]>(request.transaction ? [request.transaction.id] : []);
  const [cadence, setCadence] = useState<RecurrenceCadence | "">("");
  const [date, setDate] = useState<string | null>(null);
  const [template, setTemplate] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [suggestionsError, setSuggestionsError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const existingTagId = "tagId" in request ? request.tagId : null;
  const sourceTagId = "sourceTag" in request ? request.sourceTag.id : null;

  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    async function load() {
      let seed = request.transaction ?? null;
      if (sourceTagId != null) {
        const { tag, transactions } = await api<{ tag: LedgerTag; transactions: Occurrence[] }>(
          `/transaction-recurrences/from-tag/${sourceTagId}`, options, token);
        if (controller.signal.aborted) return;
        const eligible = transactions.filter((entry) => eligibleOccurrence(entry, asOf));
        setLabel(tag.value); setHistory(transactions); setChosen(eligible.map((entry) => entry.id));
        if (!seed && eligible[0]) {
          seed = (await api<{ transaction: TransactionDetail }>(`/transactions/${eligible[0].id}`, options, token)).transaction;
          if (!controller.signal.aborted) setSource(seed);
        }
      }
      if ("tagId" in request) {
        const result = await api<{ series: Series; occurrences: Occurrence[] }>(
          `/transaction-recurrences/${request.tagId}`, options, token);
        if (controller.signal.aborted) return;
        const confirmed = result.occurrences.filter((entry) => eligibleOccurrence(entry, asOf));
        const template = confirmed.find((entry) => entry.id === result.series.templateTransactionId) ?? confirmed[0];
        if (request.transaction && !confirmed.some((entry) => entry.id === request.transaction?.id)) {
          confirmed.unshift(request.transaction);
        }
        setSeries(result.series); setLabel(result.series.label); setHistory(confirmed);
        setChosen(confirmed.map((entry) => entry.id)); setCadence(result.series.cadence);
        setDate(result.series.anchorDate); setTemplate(template?.id ?? null);
        if (template && !seed) {
          seed = (await api<{ transaction: TransactionDetail }>(`/transactions/${template.id}`, options, token)).transaction;
          if (!controller.signal.aborted) setSource(seed);
        }
      }
      const params = new URLSearchParams({ asOf, seedId: String(seed?.id ?? 0) });
      if (existingTagId != null) params.set("tagId", String(existingTagId));
      if (seed) {
        try {
          const { candidates } = await api<{ candidates: Candidate[] }>(
            `/transaction-recurrences/candidates?${params}`, options, token);
          if (controller.signal.aborted) return;
          setSuggestions(similarOccurrences(seed, candidates));
        } catch (error) { if (!controller.signal.aborted) setSuggestionsError(errorText(error)); }
      }
    }
    void load().catch((error) => { if (!controller.signal.aborted) setError(errorText(error)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [request, existingTagId, sourceTagId, asOf, token]);

  const rows = [...history, ...suggestions.filter((entry) => !history.some((existing) => existing.id === entry.id))];
  const eligible = rows.filter((entry) => eligibleOccurrence(entry, asOf));
  const confirmed = eligible.filter((entry) => chosen.includes(entry.id)).sort(dateOrder);
  const allSelected = eligible.length > 0 && confirmed.length === eligible.length;
  const suggestedCadence = suggestRecurrenceCadence(confirmed.map((entry) => entry.date));
  const frequency = cadence || suggestedCadence || "";
  const last = confirmed[0];
  const previewFrequency = suggestRecurrenceCadence(rows.map((entry) => entry.date));
  const proposedDate = last && frequency ? recurrenceDate(last.date, frequency, 1) : "";
  const expectedDate = date ?? proposedDate;
  const templateId = confirmed.some((entry) => entry.id === template) ? template : last?.id ?? null;

  async function save(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setError("");
    try {
      const result = await api<{ tagId: number }>(existingTagId == null ? "/transaction-recurrences"
        : `/transaction-recurrences/${existingTagId}`, {
        method: existingTagId == null ? "POST" : "PUT",
        body: JSON.stringify({ label, cadence: frequency, anchorDate: expectedDate, asOf,
          templateTransactionId: templateId, transactionIds: confirmed.map((entry) => entry.id),
          sourceTagId, reviewedTagTransactionIds: sourceTagId == null ? undefined : history.map((entry) => entry.id) }),
      }, token);
      onSaved(result.tagId, label.trim());
    } catch (error) { setError(errorText(error)); }
    finally { setBusy(false); }
  }

  async function changeActive() {
    if (!series) return;
    setBusy(true); setError("");
    try {
      await api(`/transaction-recurrences/${series.tagId}`, {
        method: "PATCH", body: JSON.stringify({ active: !series.active }),
      }, token);
      onSaved(series.tagId, series.label);
    } catch (error) { setError(errorText(error)); }
    finally { setBusy(false); }
  }

  return <form className="recurrence-setup" onSubmit={save}>
    <div className="recurrence-form-fields">
      <label>Series name<input required maxLength={80} value={label} onChange={(event) => setLabel(event.target.value)} /></label>
      <label>Frequency<select required value={frequency} onChange={(event) => {
        setCadence(event.target.value as RecurrenceCadence | "");
        if (!series) setDate(null);
      }}>
        <option value="">Choose frequency</option>
        {Object.entries(recurrenceCadences).map(([key, heading]) => <option value={key} key={key}>{heading}</option>)}
      </select></label>
      <label>{series ? "Schedule starts" : "Next expected date"}<input type="date" required value={expectedDate}
        min={!series && last ? addDays(last.date, 1) : "1000-01-01"}
        max="9998-12-31" onChange={(event) => setDate(event.target.value)} /></label>
      <label>Amounts and splits from<select required value={templateId ?? ""}
        onChange={(event) => setTemplate(Number(event.target.value))}>
        <option value="">Select a transaction</option>
        {confirmed.map((entry) => <option key={entry.id} value={entry.id}>{entry.date} · {entry.description || `#${entry.id}`}</option>)}
      </select></label>
    </div>
    <div className="recurrence-history-heading"><h3>Past occurrences</h3>
      {!frequency && previewFrequency && <small>Possible frequency from matches: {recurrenceCadences[previewFrequency]}</small>}</div>
    {loading && <p role="status">Looking for similar transactions…</p>}
    {sourceTagId != null && history.length > 0 && <p>Only checked transactions will keep this tag and join the recurring series.</p>}
    {suggestionsError && <p className="error" role="alert">Couldn’t load matches. {suggestionsError}</p>}
    {!loading && !suggestions.length && rows.length <= 1 && <p className="muted">{series && rows.length === 0
      ? "Open a posted transaction and add it to this series to restore its template."
      : "You can set a schedule using a single past transaction."}</p>}
    <TransactionGroupView transactions={rows} transactionKey={(entry) => entry.id} showAccountAmount={Boolean(account)}
      descriptionHeaderControl={eligible.length > 0 && <button type="button" className="link-button" disabled={loading || busy}
        onClick={() => setChosen(allSelected ? [] : eligible.map(({ id }) => id))}>
        {allSelected ? "Clear all" : "Select all"}
      </button>}
      renderTransaction={(entry) => <OccurrenceReview occurrence={entry} detail={source?.id === entry.id ? source : undefined}
        token={token} account={account} accounts={accounts}
        checked={chosen.includes(entry.id)} eligible={eligibleOccurrence(entry, asOf)} onToggle={() => setChosen((current) =>
          current.includes(entry.id) ? current.filter((id) => id !== entry.id) : [...current, entry.id])} />} />
    {error && <p className="error" role="alert">{error}</p>}
    <div className="recurrence-actions">
      {series && <button type="button" className="secondary" disabled={busy} onClick={() => void changeActive()}>
        {series.active ? "Stop recurrence" : "Resume recurrence"}</button>}
      <button type="button" className="secondary" disabled={busy} onClick={onCancel}>Cancel</button>
      <button className="primary" disabled={loading || busy || !label.trim() || !frequency || !expectedDate || !templateId}>
        {busy ? "Saving…" : series ? "Save changes" : "Confirm recurrence"}</button>
    </div>
  </form>;
}

export function LookAhead({ token, accounts, initialAccountId, onManage, revision }: {
  token: string; accounts: Account[]; initialAccountId: number | null; revision: number; onManage: (tagId: number) => void;
}) {
  const [asOf] = useState(localDate);
  const [accountId, setAccountId] = useState(initialAccountId);
  const [days, setDays] = useState(30);
  const [sortDirection, setSortDirection] = useState<"asc" | "desc">("desc");
  const [forecast, setForecast] = useState<Forecast | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const account = accounts.find((entry) => entry.id === accountId);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError("");
    void api<Forecast>(`/transaction-recurrences?from=${asOf}&days=${days}`, { signal: controller.signal }, token)
      .then((result) => { if (!controller.signal.aborted) setForecast(result); })
      .catch((error) => { if (!controller.signal.aborted) { setForecast(null); setError(errorText(error)); } })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [days, asOf, token, revision]);

  const rows = useMemo(() => {
    let balance = BigInt(account?.balanceUnits ?? 0);
    const sign = account && !debitIncreasesAccount(account.type) ? -1n : 1n;
    return (forecast?.projected ?? []).flatMap((entry) => {
      const lines = entry.transaction.lineItems.filter((line) => line.accountId === account?.id);
      if (account && !lines.length) return [];
      const movement = lines.reduce((total, line) => total + BigInt(line.amountUnits), 0n) * sign;
      balance += movement;
      return [{ ...entry, movement: movement.toString(), balance: balance.toString() }];
    });
  }, [account, forecast]);
  const displayedRows = sortDirection === "asc" ? rows : [...rows].reverse();
  const pastCount = rows.filter((entry) => entry.date < asOf).length;
  const todayIndex = sortDirection === "asc" ? pastCount : rows.length - pastCount;

  return <div className="look-ahead">
    <div className="recurrence-form-fields">
      <label>Account<select value={accountId ?? ""} onChange={(event) => setAccountId(event.target.value ? Number(event.target.value) : null)}>
        <option value="">All accounts</option>
        {accounts.filter((entry) => !entry.placeholder).map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
      </select></label>
      <label>Show next<select value={days} onChange={(event) => setDays(Number(event.target.value))}>
        <option value={30}>30 days</option><option value={90}>90 days</option><option value={365}>365 days</option>
      </select></label>
      {account && <p>Current ledger balance <strong>{unitsToDecimal(account.balanceUnits, account.scale)} {account.currencyCode}</strong></p>}
    </div>
    <TransactionGroupView transactions={loading ? [] : displayedRows} transactionKey={(entry) => `${entry.tagId}:${entry.date}`}
      showAccountAmount={Boolean(account)}
      dateSort={{ direction: sortDirection, onToggle: () => setSortDirection((direction) => direction === "asc" ? "desc" : "asc") }}
      divider={{ index: todayIndex, label: `Today · ${formatRegisterDate(asOf)}` }}
      loadingMessage={loading ? "Loading projections…" : undefined} error={error}
      emptyMessage="No projected transactions in this view."
      renderTransaction={(entry) => <GroupedLedgerTransaction transaction={{ ...entry.transaction, date: entry.date }} projected
        overdue={entry.overdue} account={account} accounts={accounts} descriptionDetails={account && <div className="projection-balances">
          <span>Account change <strong>{unitsToDecimal(entry.movement, account.scale)} {account.currencyCode}</strong></span>
          <span>Projected balance <strong>{unitsToDecimal(entry.balance, account.scale)} {account.currencyCode}</strong></span>
        </div>} />} />
    {Boolean(forecast?.series.length) && <details className="recurrence-manage">
      <summary>Manage recurring series</summary>
      {forecast?.series.map((series) => <div key={series.tagId}>
        <span><strong>{series.label}</strong> · {recurrenceCadences[series.cadence]}{series.active ? "" : " · Stopped"}</span>
        <button type="button" className="link-button" onClick={() => onManage(series.tagId)}>Edit series</button>
      </div>)}
    </details>}
  </div>;
}
