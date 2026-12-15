export function pricedInvoiceAmount(quantityMillionths, unitPriceMinor) {
  const product = BigInt(quantityMillionths) * BigInt(unitPriceMinor);
  const magnitude = product < 0n ? -product : product;
  const rounded = (magnitude + 500000n) / 1000000n;
  return product < 0n ? -rounded : rounded;
}
