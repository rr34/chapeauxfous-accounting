import type { Account } from "./types";

const currencySymbol = "[$¢£¤¥֏؋৲৳৻૱௹฿៛₠-₿꠸﷼﹩＄￠￡￥￦]";
const decimalWhole = String.raw`(?:\d+|\d{1,3}(?:,\d{3})+)`;
const amountPattern = new RegExp(
  String.raw`^(?:([+-]?)${currencySymbol}\s*|${currencySymbol}\s*([+-]?)|([+-]?))(${decimalWhole})(?:\.(\d+))?$`,
  "u",
);

export function debitIncreasesAccount(type: Account["type"]) {
  return type === "asset" || type === "expense";
}

export function normalizeDecimalInput(value: string): string {
  const match = value.trim().match(amountPattern);
  if (!match) throw new Error(`Invalid amount: ${value || "empty"}`);
  const sign = match[1] || match[2] || match[3] || "";
  return `${sign}${match[4].replaceAll(",", "")}${match[5] == null ? "" : `.${match[5]}`}`;
}

export function decimalToUnits(value: string, scale: number): string {
  const normalized = normalizeDecimalInput(value);
  const match = normalized.match(/^([+-]?)(\d+)(?:\.(\d+))?$/)!;
  const fractional = match[3] || "";
  if (fractional.length > scale) throw new Error(`Amount exceeds ${scale} decimal places`);
  const magnitude = BigInt(`${match[2]}${fractional.padEnd(scale, "0")}`);
  return String(match[1] === "-" ? -magnitude : magnitude);
}

export function unitsToDecimal(value: string, scale: number): string {
  const units = BigInt(value);
  const sign = units < 0n ? "-" : "";
  const digits = (units < 0n ? -units : units).toString().padStart(scale + 1, "0");
  if (scale === 0) return `${sign}${digits}`;
  const whole = digits.slice(0, -scale);
  const decimals = digits.slice(-scale);
  return `${sign}${whole}.${decimals}`;
}

export function unitsToGroupedDecimal(value: string, scale: number): string {
  const decimal = unitsToDecimal(value, scale);
  const [whole, fractional] = decimal.split(".");
  const groupedWhole = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return fractional === undefined ? groupedWhole : `${groupedWhole}.${fractional}`;
}

export function roundedQuotient(numerator: bigint, denominator: bigint) {
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  return remainder * 2n >= denominator ? quotient + 1n : quotient;
}

export function signedRoundedQuotient(numerator: bigint, denominator: bigint) {
  const negative = numerator < 0n !== denominator < 0n;
  const magnitude = roundedQuotient(numerator < 0n ? -numerator : numerator,
    denominator < 0n ? -denominator : denominator);
  return negative ? -magnitude : magnitude;
}

export function referenceAmount(amount: string, fromScale: number, toScale: number,
  rate: { fromUnits: string; toUnits: string }) {
  const from = BigInt(rate.fromUnits);
  const to = BigInt(rate.toUnits);
  if (from <= 0n || to <= 0n) return "";
  let sourceUnits: bigint;
  try { sourceUnits = BigInt(decimalToUnits(amount, fromScale)); } catch { return ""; }
  const units = signedRoundedQuotient(sourceUnits * to, from);
  // A zero native amount cannot carry a nonzero value on a foreign split.
  return units === 0n ? "" : unitsToDecimal(String(units), toScale);
}

export function formatExchangeRate(fromUnits: string, fromScale: number, toUnits: string, toScale: number) {
  const quoteUnits = BigInt(toUnits) * 10n ** BigInt(fromScale);
  const baseUnits = BigInt(fromUnits);
  if (quoteUnits <= 0n || baseUnits <= 0n) return null;
  const rounded = (quoteUnits + baseUnits / 2n) / baseUnits;
  if (rounded === 0n) return { amount: unitsToGroupedDecimal("1", toScale), relation: "<" };
  return {
    amount: unitsToGroupedDecimal(rounded.toString(), toScale),
    relation: rounded * baseUnits === quoteUnits ? "=" : "≈",
  };
}

export function parseTags(value: string): Array<{ key: string; value: string }> {
  if (!value.trim()) return [];
  return value.split(",").map((part) => {
    const separator = part.indexOf(":");
    if (separator <= 0 || separator === part.length - 1) throw new Error(`Invalid tag: ${part.trim()}`);
    return { key: part.slice(0, separator).trim(), value: part.slice(separator + 1).trim() };
  });
}
