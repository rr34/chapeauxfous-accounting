// Amounts and ratios are in integer native units. Both foreign postings round
// independently, leaving any rounding difference in the spread.
export function valueExchangePostings(given, received, fee, feeInGivenCurrency, fromUnits, toUnits) {
  const convert = (units) => (units * toUnits * 2n + fromUnits) / (fromUnits * 2n);
  const givenValue = convert(given);
  const feeValue = feeInGivenCurrency ? convert(fee) : fee;
  return { givenValue: -givenValue, feeValue, spread: givenValue - received - feeValue };
}
