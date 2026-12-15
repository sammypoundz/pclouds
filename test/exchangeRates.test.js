import assert from "node:assert/strict";
import test from "node:test";
import { convertUsdToNgn, getUsdNgnRate } from "../server/exchangeRates.js";

test("USD/NGN rate uses the customer dashboard provider and caches for five minutes", async () => {
  let now = Date.parse("2026-12-15T08:00:00Z");
  let calls = 0;
  const cache = { rate: null, asOf: null, expiresAt: 0, pending: null };
  const fetchImpl = async (url) => {
    calls += 1;
    assert.equal(url, "https://api.exchangerate-api.com/v4/latest/USD");
    return { ok: true, json: async () => ({ rates: { NGN: 1540.25 } }) };
  };
  const options = { fetchImpl, now: () => now, cache };
  const first = await getUsdNgnRate(options);
  now += 60_000;
  const second = await getUsdNgnRate(options);
  assert.equal(first.rate, 1540.25);
  assert.equal(first.source, "https://api.exchangerate-api.com/v4/latest/USD");
  assert.equal(second.asOf, first.asOf);
  assert.equal(calls, 1);
  now += 5 * 60_000;
  await getUsdNgnRate(options);
  assert.equal(calls, 2);
});

test("USD to NGN conversion rounds to kobo and rejects invalid values", () => {
  assert.equal(convertUsdToNgn(19.95, 1540.25), 30_727.99);
  assert.throws(() => convertUsdToNgn(-1, 1500), /non-negative USD amount/);
  assert.throws(() => convertUsdToNgn(10, 0), /valid exchange rate/);
});

test("invalid exchange-rate provider responses are rejected", async () => {
  const cache = { rate: null, asOf: null, expiresAt: 0, pending: null };
  await assert.rejects(
    getUsdNgnRate({
      fetchImpl: async () => ({ ok: true, json: async () => ({ rates: { NGN: "not-a-number" } }) }),
      cache,
    }),
    /invalid USD\/NGN rate/,
  );
});
