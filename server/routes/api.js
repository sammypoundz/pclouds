import { Router } from "express";
import { getDb } from "../db.js";
import { getUsdNgnRate } from "../exchangeRates.js";

const router = Router();

router.get("/exchange-rate", async (_req, res) => {
  try {
    res.set("Cache-Control", "public, max-age=300");
    res.json(await getUsdNgnRate());
  } catch (error) {
    console.error("Exchange rate unavailable:", error.message);
    res.status(503).json({ error: "USD/NGN exchange rate is currently unavailable" });
  }
});

router.get("/health", async (_req, res) => {
  try {
    await getDb().command({ ping: 1 });
    res.json({ status: "ok", database: "connected" });
  } catch (err) {
    console.error("API health check failed:", err);
    res.status(503).json({ status: "error", database: "unavailable" });
  }
});

// ------------------------------------------------------------------
// Domain availability — server-side RDAP lookup via who-dat
// ------------------------------------------------------------------
const RDAP_API = process.env.RDAP_API || "https://who-dat.as93.net";

const TLDS = [
  { tld: ".com", price: 12.99, popular: true },
  { tld: ".net", price: 13.99 },
  { tld: ".org", price: 11.99 },
  { tld: ".io", price: 34.99, premium: true },
  { tld: ".ai", price: 59.99, premium: true },
  { tld: ".dev", price: 14.99 },
  { tld: ".app", price: 16.99 },
  { tld: ".ng", price: 8.99 },
  { tld: ".africa", price: 15.99 },
];

const DOMAIN_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

const checkDomain = async (name, meta) => {
  const fqdn = `${name}${meta.tld}`;
  const base = {
    name: fqdn,
    tld: meta.tld,
    available: null, // null = unknown (lookup failed / rate limited)
    registered: false,
    premium: !!meta.premium,
    popular: !!meta.popular,
    price: meta.price,
  };
  try {
    const res = await fetch(`${RDAP_API}/${fqdn}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(10000),
    });
    if (res.status === 429 || !res.ok) return base;
    const data = await res.json();
    if (typeof data.isRegistered !== "boolean") return base;
    return {
      ...base,
      registered: data.isRegistered,
      available: !data.isRegistered,
      registrar: data.registrar?.name ?? null,
      expires: data.dates?.expires ?? null,
    };
  } catch {
    return base;
  }
};

router.get("/domains/check", async (req, res) => {
  const name = String(req.query.name || "")
    .trim()
    .toLowerCase();
  if (!name || !DOMAIN_RE.test(name)) {
    return res
      .status(400)
      .json({
        error:
          "Use only letters, numbers, and hyphens (no leading/trailing hyphen).",
      });
  }

  // Look up each TLD in parallel; return as soon as all resolve.
  const results = await Promise.all(
    TLDS.map((meta) => checkDomain(name, meta)),
  );
  results.sort((a, b) => a.price - b.price);
  res.json({ query: name, results });
});

// ------------------------------------------------------------------
// Render hosting plans — server-side scrape of render.com/pricing
// ------------------------------------------------------------------
const parseDollar = (s) => {
  const m = s.match(/\$([0-9,]+(?:\.[0-9]+)?)\s*\/\s*month/i);
  return m ? Number(m[1].replace(/,/g, "")) : null;
};

const toFeatures = (ram, cpu, category) => [
  `${ram} RAM`,
  cpu,
  category === "static" ? "Static site / web service" : "Compute instance",
  "Free SSL certificates",
  "Automatic deploys from Git",
  "Global CDN & instant cache invalidation",
];

const buildFromRows = (groups, category) =>
  groups
    .map(([label, priceLine, specsLine]) => {
      const price = parseDollar(priceLine);
      if (price === null) return null;
      const ramMatch = specsLine.match(/([0-9.]+\s*(?:MB|GB))\s*RAM/i);
      const cpuSpecMatch = specsLine.match(/([0-9.]+)c-[0-9]+(?:mb|g)/i);
      const labelMatch = label.match(/(Less than\s*)?([0-9.]+)\s*CPU/i);
      const ram = ramMatch ? ramMatch[1] : "—";
      const cpuCores = cpuSpecMatch
        ? cpuSpecMatch[1]
        : labelMatch
          ? labelMatch[2]
          : null;
      const cpu = cpuCores
        ? labelMatch && /less than/i.test(labelMatch[1] || "")
          ? "< 1 CPU"
          : `${cpuCores} CPU`
        : label;
      return {
        name: label,
        price,
        ram,
        cpu,
        category,
        features: toFeatures(ram, cpu, category),
      };
    })
    .filter((p) => p !== null);

const fetchRenderPlans = async () => {
  const res = await fetch("https://r.jina.ai/https://render.com/pricing", {
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const text = await res.text();

  const startMatch =
    text.match(/\$0\/month\s+512\s*MB\s*RAM/i) ||
    text.match(/Free\([^)]*\)\$0\/month/i);
  const startIdx = startMatch?.index ?? text.search(/##\s*Compute/i);
  const endIdx =
    text.indexOf("[Postgres]") !== -1
      ? text.indexOf("[Postgres]")
      : text.search(/##\s*Postgres/i);
  if (startIdx === -1) throw new Error("Render pricing rows not found");

  const computeSection = text.slice(
    startIdx,
    endIdx > startIdx ? endIdx : undefined,
  );

  const rowRe = /^(.+?)\s*\$([0-9,]+(?:\.[0-9]+)?)\s*\/\s*month\s+(.+)$/gm;
  const groups = [];
  let m;
  while ((m = rowRe.exec(computeSection)) !== null) {
    if (/Free/i.test(m[1])) continue;
    if (/connections/i.test(m[3])) continue;
    if (!/[0-9]c-(?:[0-9]+(?:mb|g))/i.test(m[3])) continue;
    groups.push([m[1].trim(), `$${m[2]}/month`, m[3].trim()]);
  }

  const allPlans = buildFromRows(groups, "static");
  if (allPlans.length === 0)
    throw new Error("Could not parse any Render plans");

  const staticPlans = allPlans.filter((p) => p.price <= 25);
  const computePlans = allPlans
    .filter((p) => p.price > 25)
    .map((p) => ({ ...p, category: "compute" }));
  if (staticPlans.length)
    staticPlans[staticPlans.length - 1].highlighted = true;

  return [...staticPlans.reverse(), ...computePlans];
};

// In-memory cache so the page loads fast and we don't hammer render.com
let plansCache = { data: null, fetchedAt: 0 };
const PLANS_CACHE_MS = 5 * 60 * 1000;

router.get("/hosting/plans", async (_req, res) => {
  if (plansCache.data && Date.now() - plansCache.fetchedAt < PLANS_CACHE_MS) {
    return res.json({ source: "cache", plans: plansCache.data });
  }
  try {
    const plans = await fetchRenderPlans();
    plansCache = { data: plans, fetchedAt: Date.now() };
    res.json({ source: "live", plans });
  } catch (err) {
    res.status(502).json({
      error: "Could not fetch live Render pricing",
      detail: err.message,
      plans: null,
    });
  }
});

export { router as apiRouter };
