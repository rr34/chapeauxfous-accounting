import assert from "node:assert/strict";

export function storedPosting({ amount_units, value_units, ...row }) {
  const amount = BigInt(amount_units);
  const value = value_units == null ? null : BigInt(value_units);
  return {
    ...row,
    side: amount < 0n || (amount === 0n && value != null && value < 0n) ? "credit" : "debit",
    amount_magnitude_units: String(amount < 0n ? -amount : amount),
    value_magnitude_units: value === null ? null : String(value < 0n ? -value : value),
  };
}

export function signedFixtureUnits(side, magnitude) {
  assert.ok(side === "debit" || side === "credit", `Invalid posting side: ${side}`);
  if (magnitude == null) return null;
  const units = BigInt(magnitude);
  assert.ok(units >= 0n, `Invalid posting magnitude: ${magnitude}`);
  return String(side === "credit" ? -units : units);
}
