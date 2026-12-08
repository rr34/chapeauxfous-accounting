import { useEffect, useId, useState } from "react";
import { api } from "./api";

type Payer = { name: string; email: string };
const fields = [["name", "Payer name", "text", 500], ["email", "Payer email", "email", 320]] as const;

export default function InvoicePayerFields({ payer, token, invoiceId, readOnly, disabled, onChange }: {
  payer: Payer; token: string; invoiceId?: string; readOnly: boolean; disabled: boolean;
  onChange: (payer: Payer) => void;
}) {
  const listId = useId();
  const [activeField, setActiveField] = useState<keyof Payer | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [results, setResults] = useState<{ query: string; payers: Payer[]; failed?: boolean }>();
  const query = activeField && !readOnly && !disabled ? payer[activeField].trim() : null;
  const matches = results?.query === query ? results.payers : [];

  useEffect(() => {
    if (query == null) return;
    const controller = new AbortController();
    const params = new URLSearchParams();
    if (query) params.set("text", query);
    if (invoiceId) params.set("excludeInvoiceId", invoiceId);
    const timer = window.setTimeout(() => {
      const suffix = params.size ? `?${params}` : "";
      void api<{ payers: Payer[] }>(`/invoices/past-payers${suffix}`, { signal: controller.signal }, token)
        .then(({ payers }) => {
          if (!controller.signal.aborted) setResults({ query, payers });
        })
        .catch(() => {
          if (!controller.signal.aborted) setResults({ query, payers: [], failed: true });
        });
    }, query ? 180 : 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [invoiceId, query, token]);

  useEffect(() => {
    if (activeIndex >= 0) document.getElementById(`${listId}-${activeIndex}`)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex, listId]);

  function close() {
    setActiveField(null);
    setActiveIndex(-1);
  }

  function choose(value: Payer) {
    onChange(value);
    close();
  }

  return <div className="invoice-header-row invoice-header-payer" onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) close();
  }}>
    {fields.map(([field, label, type, maxLength]) => {
      const inputId = `${listId}-${field}`;
      const expanded = activeField === field && matches.length > 0;
      const showError = activeField === field && query != null && results?.query === query && results.failed;
      return <div key={field} className="account-combobox">
        <label htmlFor={inputId}>{label}</label>
        <input id={inputId} type={type} value={payer[field]} maxLength={maxLength} readOnly={readOnly}
          disabled={disabled} autoComplete="off" role={readOnly ? undefined : "combobox"}
          aria-autocomplete={readOnly ? undefined : "list"} aria-expanded={readOnly ? undefined : expanded}
          aria-controls={expanded ? listId : undefined}
          aria-activedescendant={expanded && matches[activeIndex] ? `${listId}-${activeIndex}` : undefined}
          onFocus={() => { setActiveField(field); setActiveIndex(-1); }}
          onChange={(event) => {
            onChange({ ...payer, [field]: event.target.value });
            setActiveField(field);
            setActiveIndex(-1);
          }}
          onKeyDown={(event) => {
            if (readOnly || event.nativeEvent.isComposing) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              setActiveField(field);
              if (expanded) setActiveIndex(event.key === "ArrowDown"
                ? (activeIndex + 1) % matches.length
                : (activeIndex <= 0 ? matches.length : activeIndex) - 1);
            } else if (event.key === "Enter" && expanded && matches[activeIndex]) {
              event.preventDefault();
              choose(matches[activeIndex]);
            } else if (event.key === "Escape" && expanded) {
              event.preventDefault();
              event.stopPropagation();
              close();
            }
          }} />
        {expanded && <div id={listId} role="listbox" aria-label="Past invoice payers" className="account-combobox-list">
          {matches.map((value, index) => <button key={JSON.stringify([value.name, value.email])}
            id={`${listId}-${index}`} type="button" role="option" aria-selected={index === activeIndex} tabIndex={-1}
            className={index === activeIndex ? "active" : undefined} onMouseDown={(event) => event.preventDefault()}
            onClick={() => choose(value)}>
            <strong>{value.name || value.email}</strong>
            {value.name && value.email && <small>{value.email}</small>}
          </button>)}
        </div>}
        {showError && <small role="status">Could not load past payers.</small>}
      </div>;
    })}
  </div>;
}
