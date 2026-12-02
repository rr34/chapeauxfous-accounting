import { descriptionFamily } from "../../shared/description-family.mjs";
import { suggestRecurrenceCadence } from "../../shared/recurrence-calendar.mjs";

const bankPrefix = /^\s*(?:(?:pre[-\s]+authorization|check\s*card|recurring|purchase|debit|credit|card|ach|pos|online|payment|transfer|to\s+pay|at|from|to)\b[\s:.-]*)+/iu;
const paymentProcessor = /^(?:paypal|sq|sp|tst)\s*\*\s*/iu;

function describeMerchant(description) {
  const original = description ?? "";
  const stripped = original.normalize("NFKC").replace(bankPrefix, "").replace(paymentProcessor, "").trim();
  const originalFamily = descriptionFamily(original).key;
  const key = (stripped === original ? originalFamily : descriptionFamily(stripped).key)
    .replace(/\b([a-z0-9-]+)\s+com\s+bill\b/gu, "$1.com/bill")
    .replace(/\b([a-z0-9-]+)\.(?:com|net|org|co|io)\b/gu, "$1");
  const words = key.split(" ").filter(Boolean);
  const first = words[0] ?? "";
  const merchant = /^[\p{L}][\p{L}\p{N}-]{3,}(?:\/[\p{L}\p{N}-]+)?$/u.test(first) ? first : "";
  return { originalFamily, key, words: new Set(words), merchant };
}

export function recurrenceMerchantSearchTerm(description) {
  return describeMerchant(description).merchant.split("/")[0];
}

const position = (posting) => `${posting.accountId}:${BigInt(posting.amountUnits) < 0n ? "-" : "+"}`;

function positiveValue(postings) {
  return postings.reduce((total, line) => {
    const value = BigInt(line.valueUnits ?? 0);
    return total + (value > 0n ? value : 0n);
  }, 0n);
}

export function rankRecurrenceCandidates(source, candidates) {
  const merchant = describeMerchant(source.description);
  const sourcePositions = new Set(source.lineItems.map(position));
  const sourceAmount = positiveValue(source.lineItems.map((line) => ({ ...line,
    valueUnits: line.valueUnits ?? (line.currencyId === source.valuationCurrencyId ? line.amountUnits : null) })));
  return candidates.flatMap((candidate) => {
    const match = describeMerchant(candidate.description);
    const exact = Boolean(merchant.key) && merchant.key === match.key;
    const sameFamily = Boolean(merchant.originalFamily) && merchant.originalFamily === match.originalFamily;
    // A bare merchant name can match a longer version with a location or bank annotation.
    const alias = Boolean(merchant.merchant) && merchant.merchant === match.merchant
      && (merchant.words.size === 1 || match.words.size === 1);
    const shared = [...match.words].filter((word) => merchant.words.has(word)).length;
    const similarity = shared / Math.max(merchant.words.size, match.words.size, 1);
    const positions = new Set(candidate.postings.map(position));
    const sharedAccounts = [...positions].filter((account) => sourcePositions.has(account)).length;
    const sameAmount = source.valuationCurrencyId === candidate.valuationCurrencyId && sourceAmount > 0n
      && positiveValue(candidate.postings) === sourceAmount;
    const similar = similarity >= 0.5 && (sharedAccounts > 0 || sameAmount);
    const samePostings = sameAmount && sharedAccounts > 0
      && sharedAccounts === sourcePositions.size && sharedAccounts === positions.size;
    const descriptionMatch = exact || sameFamily || alias || similar;
    if (!descriptionMatch && !(samePostings && (!merchant.merchant || !match.merchant))) return [];
    const interval = Boolean(suggestRecurrenceCadence([source.date, candidate.date]));
    if (!descriptionMatch && !interval) return [];
    const descriptionScore = exact || sameFamily ? 24 : alias ? 20 : similarity * 7;
    const score = descriptionScore + Math.min(sharedAccounts, 4) * 2 + (sameAmount ? 2 : 0) + Number(interval);
    return [{ candidate, score }];
  }).sort((left, right) => right.score - left.score || right.candidate.date.localeCompare(left.candidate.date)
    || right.candidate.id - left.candidate.id)
    .slice(0, 500)
    .map(({ candidate: { id, date, description, postings } }) => ({ id, date, description, postings, state: "posted" }));
}
