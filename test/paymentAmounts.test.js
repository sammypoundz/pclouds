import test from "node:test";
import assert from "node:assert/strict";
import { getPaystackNgnCharge, toPaystackKobo } from "../server/paymentAmounts.js";

test("annual NGN invoice is charged once as its exact NGN total", () => {
  const charge = getPaystackNgnCharge({
    currency: "NGN",
    total: 1_054_012.83,
    equivalentAmount: 765.23,
    equivalentCurrency: "USD",
    annualPeriodTotal: true,
  }, "annual");

  assert.equal(charge, 1_054_012.83);
  assert.equal(toPaystackKobo(charge), 105_401_283);
});

test("annual USD invoice uses its stored NGN equivalent", () => {
  assert.equal(getPaystackNgnCharge({
    currency: "USD",
    total: 100,
    equivalentAmount: 137_738,
    equivalentCurrency: "NGN",
    annualPeriodTotal: true,
  }, "annual"), 137_738);
});

test("non-annual invoice totals are scaled by the selected billing plan", () => {
  assert.equal(getPaystackNgnCharge({
    currency: "NGN",
    total: 1_000.01,
  }, "quarterly"), 3_000.03);
});

test("invalid or unsupported invoice amounts cannot be sent to Paystack", () => {
  assert.equal(getPaystackNgnCharge({ currency: "NGN", total: 0 }, "annual"), null);
  assert.equal(getPaystackNgnCharge({ currency: "USD", total: 100 }, "annual"), null);
  assert.equal(getPaystackNgnCharge({ currency: "NGN", total: 100 }, "unknown"), null);
  assert.equal(toPaystackKobo(Number.MAX_SAFE_INTEGER), null);
});
