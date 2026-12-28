import { useEffect, useState } from "react";
import { api } from "./api";
import { unitsToDecimal } from "./money";
import type { Account, AnchoredImportSettings, StatementImportJob } from "./types";

type Preview = {
  status: string;
  importPlanId: string;
  summary: { anchoredReview?: {
    accountChanges: Array<{ accountId: number; amountUnits: string }>;
    transactions: Array<{
      externalId: string; transactionDate: string; description: string | null; status: string; valuationCurrencyCode: string;
      completion?: { transactionId: number; suspenseLineItemId: number; preservedLineItemId: number };
      lines: Array<{
        accountId: number; amountUnits: string; memo: string | null; sourceAt: string | null;
        externalId: string | null; preserved: boolean;
        quote: { validAt: string; sourceId: number; distanceMs: number; fromUnits: string; toUnits: string } | null;
      }>;
    }>;
  } };
};

const roleLabels = {
  preserve: "Preserve existing postings",
  suspense: "Clear or hold in suspense",
  expense: "Post fees or spread",
};

export default function RelatedAccountsImport({ job, accounts, paths, token, onSaved, onCommitted }: {
  job: StatementImportJob;
  accounts: Account[];
  paths: Map<number, string>;
  token: string;
  onSaved: (job: StatementImportJob) => void;
  onCommitted: () => Promise<void>;
}) {
  const [settings, setSettings] = useState<AnchoredImportSettings>(job.anchoredImport ?? {
    instructions: "", anchorInstructions: "", accounts: [], referenceRateSourceId: null, maximumQuoteAgeMinutes: 60,
  });
  const [sources, setSources] = useState<Array<{ id: number; name: string }>>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const endpoint = `/statement-import-jobs/${job.id}/related-accounts`;
  const editable = job.status === "ready";
  const saved = JSON.stringify(job.anchoredImport) === JSON.stringify(settings);
  const review = preview?.summary.anchoredReview;
  const eligible = accounts.filter((account) => account.id !== job.account.id && !account.placeholder && !account.archivedAt);

  function report(failure: unknown) {
    setError(failure instanceof Error ? failure.message : "The operation failed.");
  }

  useEffect(() => {
    api<{ sources: Array<{ id: number; name: string }> }>("/exchange-rate-sources", {}, token)
      .then((result) => setSources(result.sources)).catch(report);
  }, [token]);

  useEffect(() => {
    if (!job.importPlanId || !job.anchoredImport) return;
    api<Preview>(`${endpoint}/preview`, {}, token).then(setPreview).catch(report);
  }, [endpoint, job.importPlanId, job.anchoredImport, token]);

  function renderAmount(accountId: number, amountUnits: string) {
    const account = accounts.find((candidate) => candidate.id === accountId);
    return account ? `${unitsToDecimal(amountUnits, account.scale)} ${account.currencyCode}` : amountUnits;
  }

  async function save() {
    setBusy(true); setError(""); setNotice("");
    try {
      const { job: updated } = await api<{ job: StatementImportJob }>(endpoint,
        { method: "PUT", body: JSON.stringify(settings) }, token);
      if (updated.anchoredImport) setSettings(updated.anchoredImport);
      onSaved(updated);
      setNotice("Account rules and instructions saved.");
    } catch (failure) { report(failure); }
    finally { setBusy(false); }
  }

  async function copy() {
    if (!job.anchoredCopiedPrompt) return;
    try {
      await navigator.clipboard.writeText(job.anchoredCopiedPrompt);
      setNotice("Agent handoff copied.");
    } catch (failure) { report(failure); }
  }

  async function commit() {
    if (preview?.status !== "ready" || !window.confirm("Post this related-accounts import and apply the suspense replacements shown?")) return;
    setBusy(true); setError(""); setNotice("");
    try {
      await api(`${endpoint}/commit`, { method: "POST", body: JSON.stringify({ importPlanId: preview.importPlanId }) }, token);
      await onCommitted();
    } catch (failure) { report(failure); }
    finally { setBusy(false); }
  }

  return <>
    <h3>Related accounts</h3>
    <p className="muted">Every proposed transaction adds or completes activity in the anchor account.</p>
    <fieldset disabled={!editable || busy}>
      <label>Instructions for the anchor account<textarea rows={2} value={settings.anchorInstructions}
        onChange={(event) => setSettings({ ...settings, anchorInstructions: event.target.value })} /></label>
      {settings.accounts.map((selection) => <div key={selection.accountId} className="statement-file">
        <strong>{paths.get(selection.accountId)}</strong>
        <label>Ledger rule<select value={selection.role} onChange={(event) => {
          const role = event.target.value as typeof selection.role;
          setSettings({ ...settings, accounts: settings.accounts.map((row) =>
            row.accountId === selection.accountId ? { ...row, role } : row) });
        }}>
          {Object.entries(roleLabels).filter(([role]) => {
            const account = eligible.find((candidate) => candidate.id === selection.accountId);
            return role === selection.role || (account?.suspense ? role === "suspense"
              : role === "preserve" || (role === "expense" && account?.type === "expense"));
          }).map(([role, label]) => <option key={role} value={role}>{label}</option>)}
        </select></label>
        <label>Instructions for {paths.get(selection.accountId)}<textarea rows={2} value={selection.instructions}
          onChange={(event) => setSettings({ ...settings, accounts: settings.accounts.map((row) =>
            row.accountId === selection.accountId ? { ...row, instructions: event.target.value } : row) })} /></label>
        {editable && <button type="button" className="link-button" onClick={() =>
          setSettings({ ...settings, accounts: settings.accounts.filter((row) => row.accountId !== selection.accountId) })}>Remove account</button>}
      </div>)}
      {editable && <label>Add related account<select value="" onChange={(event) => {
        const account = eligible.find((candidate) => candidate.id === Number(event.target.value));
        if (account) setSettings({ ...settings, accounts: [...settings.accounts, {
          accountId: account.id, role: account.suspense ? "suspense" : account.type === "expense" ? "expense" : "preserve", instructions: "",
        }] });
      }}>
        <option value="">Choose account</option>
        {eligible.filter((account) => !settings.accounts.some((selection) => selection.accountId === account.id))
          .map((account) => <option value={account.id} key={account.id}>{paths.get(account.id)} · {account.currencyCode}</option>)}
      </select></label>}
      <label>Instructions for the whole import<textarea rows={3} value={settings.instructions}
        onChange={(event) => setSettings({ ...settings, instructions: event.target.value })} /></label>
      <label>Independent reference-rate source<select value={settings.referenceRateSourceId ?? ""}
        onChange={(event) => setSettings({ ...settings, referenceRateSourceId: Number(event.target.value) || null })}>
        <option value="">Choose a source for currency exchanges</option>
        {sources.map((source) => <option value={source.id} key={source.id}>{source.name}</option>)}
      </select></label>
      {settings.referenceRateSourceId != null && <label>Maximum time between a trade and its quote (minutes)
        <input type="number" min={1} value={settings.maximumQuoteAgeMinutes}
          onChange={(event) => setSettings({ ...settings, maximumQuoteAgeMinutes: Number(event.target.value) })} /></label>}
    </fieldset>
    {editable && <button type="button" className="secondary" disabled={busy || saved || settings.accounts.length === 0}
      onClick={() => void save()}>Save account rules</button>}
    {job.anchoredCopiedPrompt && ["ready", "processing"].includes(job.status) && <button type="button" className="primary"
      disabled={busy || !saved} onClick={() => void copy()}>Copy related-accounts handoff</button>}
    {review && <>
      <h3>Import preview</h3>
      <ul>{review.accountChanges.map((change) => {
        const account = accounts.find((candidate) => candidate.id === change.accountId);
        const normalAmount = account && ["liability", "income", "equity"].includes(account.type)
          ? (-BigInt(change.amountUnits)).toString() : change.amountUnits;
        return <li key={change.accountId}>
          {paths.get(change.accountId)} · net change {renderAmount(change.accountId, normalAmount)}
        </li>;
      })}</ul>
      {review.transactions.map((transaction) => <details className="statement-file" key={transaction.externalId}>
        <summary>{transaction.transactionDate} · {transaction.description || transaction.externalId} · {
          transaction.completion ? "Replace suspense split" : transaction.status === "existing" ? "Already posted" : "Create transaction"
        }</summary>
        {transaction.completion && <p>Transaction #{transaction.completion.transactionId} · preserve split #{transaction.completion.preservedLineItemId} · clear suspense split #{transaction.completion.suspenseLineItemId}</p>}
        <ul>{transaction.lines.map((line, index) => <li key={index}>
          {paths.get(line.accountId)} · {renderAmount(line.accountId, line.amountUnits)}
          {line.preserved && " · existing posting"}{line.memo && ` · ${line.memo}`}
          {line.externalId && ` · source row ${line.externalId}`}
          {line.sourceAt && ` · ${line.sourceAt}`}
          {line.quote && (() => {
            const account = accounts.find((candidate) => candidate.currencyCode === transaction.valuationCurrencyCode);
            const quote = line.quote;
            const source = sources.find((candidate) => candidate.id === quote.sourceId)?.name ?? quote.sourceId;
            const rate = account ? ` ${renderAmount(account.id, quote.toUnits)} per ${renderAmount(line.accountId, quote.fromUnits)}` : "";
            return ` · ${source} quote${rate} at ${quote.validAt} (${quote.distanceMs / 1000} s from source time)`;
          })()}
        </li>)}</ul>
      </details>)}
      <button type="button" className="primary" disabled={busy || preview?.status !== "ready"}
        onClick={() => void commit()}>Approve and post</button>
    </>}
    {notice && <p className="statement-success" role="status">{notice}</p>}
    {error && <p className="error" role="alert">{error}</p>}
  </>;
}
