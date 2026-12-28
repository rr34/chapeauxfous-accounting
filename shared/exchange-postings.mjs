// Amounts and ratios are in integer native units. Both foreign postings round
// independently, leaving any rounding difference in the spread.
export function valueExchangePostings(given, received, fee, feeInGivenCurrency, fromUnits, toUnits) {
  const convert = (units) => {
    const magnitude = units < 0n ? -units : units;
    const rounded = (magnitude * toUnits * 2n + fromUnits) / (fromUnits * 2n);
    return units < 0n ? -rounded : rounded;
  };
  const givenValue = convert(given);
  const feeValue = feeInGivenCurrency ? convert(fee) : fee;
  return { givenValue: -givenValue, feeValue, spread: givenValue - received - feeValue };
}
