export function valueExchangePostings(
  given: bigint, received: bigint, fee: bigint, feeInGivenCurrency: boolean, fromUnits: bigint, toUnits: bigint,
): { givenValue: bigint; feeValue: bigint; spread: bigint };
