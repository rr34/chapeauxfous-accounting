import assert from "node:assert/strict";
import test from "node:test";
import { decimalToUnits, referenceAmount } from "../src/money.ts";

test("amount inputs accept grouped thousands and leading currency symbols", () => {
  assert.equal(decimalToUnits("4,734.38", 2), "473438");
  assert.equal(decimalToUnits("$4,734.38", 2), "473438");
  assert.equal(decimalToUnits("€ 4,734.38", 2), "473438");
  assert.equal(decimalToUnits("£-4,734.38", 2), "-473438");
});

test("amount inputs reject malformed grouping and repeated symbols", () => {
  assert.throws(() => decimalToUnits("47,34.38", 2), /Invalid amount/);
  assert.throws(() => decimalToUnits("$$4.00", 2), /Invalid amount/);
});

test("values the 441-sat suspense fee with the exact reference ratio and rounds to cents", () => {
  const rate = { fromUnits: "100000000", toUnits: "6483241" };
  assert.equal(referenceAmount("0.00000441", 8, 2, rate), "0.29");
  assert.equal(referenceAmount("-0.00000441", 8, 2, rate), "-0.29");
  assert.equal(referenceAmount("0.00000001", 8, 2, rate), "");
});
