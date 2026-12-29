import { FormEvent, useEffect, useMemo, useState } from "react";
import { addDays, recurrenceCadences, recurrenceDate, suggestRecurrenceCadence,
  type RecurrenceCadence } from "../../shared/recurrence-calendar.mjs";
import { api } from "./api";
import { debitIncreasesAccount, unitsToDecimal } from "./money";
import { formatRegisterDate, GroupedLedgerTransaction, LedgerTransactionRow, movementEffectClass,
  PostingAmountCells } from "./LedgerTransactionRows";
import type { DisplayTransaction } from "./TransactionDetailView";
import TransactionGroupView from "./TransactionGroupView";
import type { Account, LedgerTag, TransactionDetail } from "./types";

export type RecurrenceRequest = { transaction: TransactionDetail; label: string }
  | { tagId: number; transaction?: TransactionDetail } | { sourceTag: LedgerTag; transaction?: TransactionDetail };
type Posting = Pick<TransactionDetail["lineItems"][number], "accountId" | "amountUnits" | "valueUnits">;
type Occurrence = Pick<TransactionDetail, "id" | "date" | "description" | "state">
  & { alreadyRecurring?: boolean; postings?: Posting[] };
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
  const [visibleSuggestions, setVisibleSuggestions] = useState(24);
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
          const { candidates } = await api<{ candidates: Occurrence[] }>(
            `/transaction-recurrences/candidates?${params}`, options, token);
          if (controller.signal.aborted) return;
          setSuggestions(candidates);
        } catch (error) { if (!controller.signal.aborted) setSuggestionsError(errorText(error)); }
      }
    }
    void load().catch((error) => { if (!controller.signal.aborted) setError(errorText(error)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [request, existingTagId, sourceTagId, asOf, token]);

  const historyIds = new Set(history.map(({ id }) => id));
  const otherSuggestions = suggestions.filter(({ id }) => !historyIds.has(id));
  const rows = [...history, ...otherSuggestions.slice(0, visibleSuggestions)];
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
    <TransactionGroupView transactions={rows} transactionKey={(entry) => entry.id} columnAccountType={account?.type}
      descriptionHeaderControl={eligible.length > 0 && <button type="button" className="link-button" disabled={loading || busy}
        onClick={() => setChosen(allSelected ? [] : eligible.map(({ id }) => id))}>
        {allSelected ? "Clear all" : "Select all"}
      </button>}
      renderTransaction={(entry) => <OccurrenceReview occurrence={entry} detail={source?.id === entry.id ? source : undefined}
        token={token} account={account} accounts={accounts}
        checked={chosen.includes(entry.id)} eligible={eligibleOccurrence(entry, asOf)} onToggle={() => setChosen((current) =>
          current.includes(entry.id) ? current.filter((id) => id !== entry.id) : [...current, entry.id])} />} />
    {otherSuggestions.length > visibleSuggestions && <button type="button" className="secondary"
      onClick={() => setVisibleSuggestions((current) => current + 24)}>Show more matches</button>}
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
  const [dismissedThrough, setDismissedThrough] = useState<Map<number, string>>(() => new Map());
  const [dismissing, setDismissing] = useState<string | null>(null);
  const [dismissError, setDismissError] = useState("");

  async function dismiss(entry: Forecast["projected"][number]) {
    const key = `${entry.tagId}:${entry.date}`;
    setDismissing(key); setDismissError("");
    try {
      const result = await api<{ tagId: number; dismissedThrough: string }>(`/transaction-recurrences/${entry.tagId}/dismissals`, {
        method: "POST", body: JSON.stringify({ date: entry.date, asOf }),
      }, token);
      setDismissedThrough((current) => new Map(current).set(result.tagId, result.dismissedThrough));
    } catch (error) { setDismissError(errorText(error)); }
    finally { setDismissing(null); }
  }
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
      const cutoff = dismissedThrough.get(entry.tagId);
      if (cutoff && entry.date <= cutoff) return [];
      const lines = entry.transaction.lineItems.filter((line) => line.accountId === account?.id);
      if (account && !lines.length) return [];
      const amount = lines.reduce((total, line) => total + BigInt(line.amountUnits), 0n);
      balance += amount * sign;
      return [{ ...entry, amountUnits: amount.toString(), balance: balance.toString() }];
    });
  }, [account, forecast, dismissedThrough]);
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
    {dismissError && <p className="error" role="alert">{dismissError}</p>}
    <TransactionGroupView transactions={loading ? [] : displayedRows} transactionKey={(entry) => `${entry.tagId}:${entry.date}`}
      showAccountAmount={Boolean(account)} columnAccountType={account?.type} forecast
      dateSort={{ direction: sortDirection, onToggle: () => setSortDirection((direction) => direction === "asc" ? "desc" : "asc") }}
      divider={{ index: todayIndex, label: `Today · ${formatRegisterDate(asOf)}` }}
      loadingMessage={loading ? "Loading projections…" : undefined} error={error}
      emptyMessage="No projected transactions in this view."
      renderTransaction={(entry) => <LedgerTransactionRow date={entry.date} description={entry.transaction.description || "Untitled transaction"}
        journal projected overdue={entry.overdue}
        amountCells={account ? <PostingAmountCells columnAccountType={account.type} amount={unitsToDecimal(entry.amountUnits, account.scale)}
          currencyCode={account.currencyCode} amountClass={movementEffectClass(entry.amountUnits, account.type)} /> : <></>}
        trailingCells={account && <td className="amount balance">
          {unitsToDecimal(entry.balance, account.scale)} {account.currencyCode}
        </td>}
        descriptionDetails={entry.overdue && <button type="button" className="link-button" disabled={dismissing != null}
            aria-label={`Dismiss ${entry.transaction.description || "transaction"} projections through ${formatRegisterDate(entry.date)}`}
            onClick={() => void dismiss(entry)}>{dismissing === `${entry.tagId}:${entry.date}` ? "Dismissing…" : "Dismiss through this date"}</button>} />} />
    {Boolean(forecast?.series.length) && <details className="recurrence-manage">
      <summary>Manage recurring series</summary>
      {forecast?.series.map((series) => <div key={series.tagId}>
        <span><strong>{series.label}</strong> · {recurrenceCadences[series.cadence]}{series.active ? "" : " · Stopped"}</span>
        <button type="button" className="link-button" onClick={() => onManage(series.tagId)}>Edit series</button>
      </div>)}
    </details>}
  </div>;
}
