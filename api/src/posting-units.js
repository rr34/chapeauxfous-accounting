// The HTTP, MCP, and saved import-plan contracts still use signed posting units.
export function postingStorageUnits(amountUnits, valueUnits) {
  const amount = BigInt(amountUnits);
  const value = valueUnits == null ? null : BigInt(valueUnits);
  if (amount !== 0n && value != null && value !== 0n && (amount < 0n) !== (value < 0n)) {
    throw Object.assign(new Error("A line's amount and valuation value must have the same sign."),
      { status: 400, code: "INVALID_EXCHANGE_RATE_SIGN" });
  }
  const minimum = -(2n ** 63n);
  const maximum = (2n ** 63n) - 1n;
  if (amount < minimum || amount > maximum || (value != null && (value < minimum || value > maximum))) {
    throw Object.assign(new Error("Posting units are outside the supported signed 64-bit range."),
      { status: 400, code: "POSTING_UNITS_OUT_OF_RANGE" });
  }
  const side = amount < 0n || (amount === 0n && value != null && value < 0n) ? "credit" : "debit";
  return [side, String(amount < 0n ? -amount : amount),
    value == null ? null : String(value < 0n ? -value : value)];
}

// Used by signed account totals, filters, and compatibility projections.
// DECIMAL preserves the exact signed result even for the largest legacy credit.
export function signedPostingAmount(table) {
  return signedPostingUnits(table, "amount_magnitude_units");
}

export function signedPostingValue(table) {
  return signedPostingUnits(table, "value_magnitude_units");
}

function signedPostingUnits(table, field) {
  const magnitude = `CAST(${table}.${field} AS DECIMAL(20,0))`;
  return `(CASE ${table}.side WHEN 'credit' THEN -${magnitude} ELSE ${magnitude} END)`;
}
