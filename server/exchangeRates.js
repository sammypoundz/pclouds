const RATE_SOURCE = "https://api.exchangerate-api.com/v4/latest/USD";
const CACHE_DURATION_MS = 5 * 60 * 1000;
const DEFAULT_CACHE = { rate: null, asOf: null, expiresAt: 0, pending: null };

export async function getUsdNgnRate({
  fetchImpl = fetch,
  now = () => Date.now(),
  cache = DEFAULT_CACHE,
} = {}) {
  const timestamp = now();
  if (cache.rate && cache.asOf && cache.expiresAt > timestamp) {
    return { rate: cache.rate, source: RATE_SOURCE, asOf: cache.asOf };
  }
  if (cache.pending) return cache.pending;

  cache.pending = (async () => {
    const response = await fetchImpl(RATE_SOURCE, { signal: AbortSignal.timeout(10_000) });
    if (!response.ok) throw new Error(`Exchange-rate provider returned HTTP ${response.status}`);
    const data = await response.json();
    const rate = data?.rates?.NGN;
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0 || rate > 100_000) {
      throw new Error("Exchange-rate provider returned an invalid USD/NGN rate");
    }
    const asOf = new Date(now()).toISOString();
    cache.rate = rate;
    cache.asOf = asOf;
    cache.expiresAt = now() + CACHE_DURATION_MS;
    return { rate, source: RATE_SOURCE, asOf };
  })();

  try {
    return await cache.pending;
  } finally {
    cache.pending = null;
  }
}

export function convertUsdToNgn(amountUsd, rate) {
  if (!Number.isFinite(amountUsd) || amountUsd < 0 ||
      !Number.isFinite(rate) || rate <= 0) {
    throw new Error("A non-negative USD amount and valid exchange rate are required");
  }
  const amountNgn = Math.round(amountUsd * rate * 100) / 100;
  if (!Number.isFinite(amountNgn) || amountNgn > 100_000_000_000) {
    throw new Error("Converted NGN amount is outside the supported range");
  }
  return amountNgn;
}
