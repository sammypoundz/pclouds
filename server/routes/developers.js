import { Router } from "express";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { ObjectId } from "mongodb";
import { getDb, getMongoClient } from "../db.js";
import { authenticateUser } from "./auth.js";
import { isClusterAdmin } from "../clusterAccess.js";
import { VAT_RATE } from "./invoices.js";
import { getProductAdapter } from "../productIntegrations.js";
import { convertUsdToNgn, getUsdNgnRate } from "../exchangeRates.js";
import { catalogCsvValue, csvCell, normalizeCatalogPricingModel, normalizeCatalogSlug, parseCatalogCsv } from "../catalogCsv.js";

const router = Router();
const PERMISSIONS = [
  "viewResources",
  "manageResources",
  "viewBilling",
  "manageSubscriptions",
  "manageDeployments",
  "viewLogs",
  "manageIntegrations",
];
const APPLICATION_FIELDS = new Set([
  "name",
  "repository",
  "branch",
  "provider",
  "framework",
  "rootDirectory",
  "buildCommand",
  "startCommand",
  "region",
  "productionDomain",
  "previewEnvironments",
  "autoDeploy",
  "clusterId",
]);
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const API_KEY_SCOPES = new Set(["applications:read", "resources:read", "billing:read"]);
const CATALOG_PROVIDER_TYPES = new Set(["PClouds Native", "External Provider"]);
const CATALOG_STATUSES = new Set(["available", "unavailable", "not-configured", "connected"]);
const CATALOG_CURRENCIES = new Set(["USD", "NGN"]);
const CATALOG_BILLING_CYCLES = new Set(["monthly", "quarterly", "biannual", "annual", "one-time"]);
const CATALOG_PRICING_MODELS = new Set(["fixed", "subscription", "usage-based", "per-unit", "per-server", "quote-based"]);
const CATALOG_VERIFICATION_STATES = new Set(["verified", "needs-verification", "expired"]);
const CATALOG_INTEGRATION_MODES = new Set(["mock", "api", "oauth", "manual", "not-supported"]);

function applicationForResponse(application) {
  const { environmentVariables: _environmentVariables, ...safeApplication } = application;
  return safeApplication;
}

function encryptEnvironmentValue(value) {
  const configuredKey = process.env.DEVELOPER_SECRET_ENCRYPTION_KEY;
  if (!configuredKey || configuredKey.length < 32) return null;
  const key = Buffer.from(configuredKey, "base64");
  if (key.length !== 32) return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return {
    ciphertext: ciphertext.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
}

function decryptEnvironmentValue(encrypted) {
  const configuredKey = process.env.DEVELOPER_SECRET_ENCRYPTION_KEY;
  const key = configuredKey ? Buffer.from(configuredKey, "base64") : Buffer.alloc(0);
  if (key.length !== 32 || !encrypted?.ciphertext || !encrypted?.iv || !encrypted?.tag) return null;
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(encrypted.iv, "base64"));
  decipher.setAuthTag(Buffer.from(encrypted.tag, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(encrypted.ciphertext, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

const githubConfigured = () => Boolean(
  process.env.GITHUB_DEVELOPER_CLIENT_ID &&
  process.env.GITHUB_DEVELOPER_CLIENT_SECRET &&
  process.env.GITHUB_DEVELOPER_CALLBACK_URL &&
  process.env.DEVELOPER_SECRET_ENCRYPTION_KEY,
);
const githubStateHash = (state) => createHash("sha256").update(state).digest("hex");
const apiKeyHash = (key) => createHash("sha256").update(key).digest("hex");

const developerApiKeyAuth = async (req, res, next) => {
  const header = req.headers.authorization || "";
  const key = header.startsWith("Bearer pcl_dev_") ? header.slice(7) : "";
  if (!key) return res.status(401).json({ error: "Developer API key required" });
  const db = getDb();
  const apiKey = await db.collection("apiKeys").findOne({
    tokenHash: apiKeyHash(key),
    revokedAt: { $exists: false },
  });
  if (!apiKey) return res.status(401).json({ error: "Invalid or revoked developer API key" });
  const owner = await db.collection("users").findOne(
    { _id: apiKey.ownerId },
    { projection: { _id: 1, accountType: 1 } },
  );
  if (!owner || owner.accountType !== "developer") return res.status(403).json({ error: "Developer API account is unavailable" });
  await db.collection("apiKeys").updateOne({ _id: apiKey._id }, { $set: { lastUsedAt: new Date() } });
  req.apiKey = apiKey;
  req.apiOwnerId = owner._id;
  next();
};

const requireApiScope = (scope) => (req, res, next) => {
  if (!req.apiKey?.scopes?.includes(scope)) return res.status(403).json({ error: `API key requires ${scope} scope` });
  next();
};

const requireDeveloper = (req, res, next) => {
  if (req.user.accountType !== "developer") {
    return res.status(403).json({ error: "Developer account required" });
  }
  next();
};

const validPermissions = (permissions) =>
  permissions && typeof permissions === "object" && !Array.isArray(permissions) &&
  PERMISSIONS.every((permission) => permissions[permission] === undefined || typeof permissions[permission] === "boolean") &&
  Object.keys(permissions).every((permission) => PERMISSIONS.includes(permission));

const publicClient = (user) => ({
  id: String(user._id),
  name: user.name || "PClouds customer",
  email: user.email,
  accountType: user.accountType || "client",
});

router.get("/developer/access/pending", authenticateUser, async (req, res) => {
  const db = getDb();
  const relations = await db.collection("developerAccess").find({ clientId: req.user._id, status: "pending" }).sort({ createdAt: -1 }).toArray();
  const developerIds = relations.map((relation) => relation.developerId);
  const developers = developerIds.length
    ? await db.collection("users").find({ _id: { $in: developerIds } }, { projection: { passwordHash: 0 } }).toArray()
    : [];
  const byId = new Map(developers.map((developer) => [String(developer._id), publicClient(developer)]));
  res.json({ requests: relations.map((relation) => ({ accessId: String(relation._id), developer: byId.get(String(relation.developerId)), permissions: relation.permissions, createdAt: relation.createdAt })) });
});

router.get("/developer/access", authenticateUser, async (req, res) => {
  const db = getDb();
  const relations = await db.collection("developerAccess")
    .find({ clientId: req.user._id })
    .sort({ createdAt: -1 })
    .toArray();
  const developerIds = relations.map((relation) => relation.developerId);
  const developers = developerIds.length
    ? await db.collection("users").find({ _id: { $in: developerIds } }, { projection: { passwordHash: 0 } }).toArray()
    : [];
  const byId = new Map(developers.map((developer) => [String(developer._id), publicClient(developer)]));
  res.json({
    access: relations.map((relation) => ({
      accessId: String(relation._id),
      developer: byId.get(String(relation.developerId)),
      permissions: relation.permissions || {},
      status: relation.status,
      createdAt: relation.createdAt,
      approvedAt: relation.approvedAt,
    })),
  });
});

router.post("/developer/access/:accessId/approve", authenticateUser, async (req, res) => {
  if (!ObjectId.isValid(req.params.accessId)) return res.status(400).json({ error: "Invalid access ID" });
  const db = getDb();
  const relation = await db.collection("developerAccess").findOne({ _id: new ObjectId(req.params.accessId), clientId: req.user._id, status: "pending" });
  if (!relation) return res.status(404).json({ error: "Pending access request not found" });
  const requestedPermissions = relation.permissions || {};
  const permissions = req.body?.permissions;
  if (permissions !== undefined && !validPermissions(permissions)) {
    return res.status(400).json({ error: "Invalid permission selection" });
  }
  const approvedPermissions = Object.fromEntries(PERMISSIONS.map((permission) => [
    permission,
    requestedPermissions[permission] === true && (permissions === undefined || permissions[permission] === true),
  ]));
  await db.collection("developerAccess").updateOne({ _id: relation._id }, { $set: { status: "active", permissions: approvedPermissions, approvedAt: new Date(), updatedAt: new Date() } });
  res.json({ ok: true });
});

router.post("/developer/access/:accessId/revoke", authenticateUser, async (req, res) => {
  if (!ObjectId.isValid(req.params.accessId)) return res.status(400).json({ error: "Invalid access ID" });
  const db = getDb();
  const relation = await db.collection("developerAccess").findOne({ _id: new ObjectId(req.params.accessId), clientId: req.user._id });
  if (!relation) return res.status(404).json({ error: "Access relationship not found" });
  await db.collection("developerAccess").updateOne({ _id: relation._id }, { $set: { status: "revoked", revokedAt: new Date(), updatedAt: new Date() } });
  res.json({ ok: true });
});

router.get("/developer/github/callback", async (req, res) => {
  const frontendUrl = (process.env.FRONTEND_URL || "http://localhost:5173").split(",")[0].trim();
  const redirect = (result) => res.redirect(`${frontendUrl.replace(/\/+$/, "")}/developer-dashboard/github?github=${result}`);
  const state = typeof req.query.state === "string" ? req.query.state : "";
  const code = typeof req.query.code === "string" ? req.query.code : "";
  if (!state || state.length > 200) return redirect("failed");
  const db = getDb();
  const stateHash = githubStateHash(state);
  const oauthState = await db.collection("developerOAuthStates").findOne({ stateHash });
  if (!oauthState || oauthState.expiresAt <= new Date()) {
    if (oauthState) await db.collection("developerOAuthStates").deleteOne({ _id: oauthState._id });
    return redirect("expired");
  }
  const consumed = await db.collection("developerOAuthStates").deleteOne({ _id: oauthState._id, stateHash });
  if (!consumed.deletedCount) return redirect("expired");
  if (!githubConfigured()) return redirect("not-configured");
  if (typeof req.query.error === "string") return redirect("denied");
  if (!code || code.length > 500) return redirect("failed");

  try {
    const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        client_id: process.env.GITHUB_DEVELOPER_CLIENT_ID,
        client_secret: process.env.GITHUB_DEVELOPER_CLIENT_SECRET,
        code,
        redirect_uri: process.env.GITHUB_DEVELOPER_CALLBACK_URL,
      }),
      signal: AbortSignal.timeout(12_000),
    });
    const tokenData = await tokenResponse.json();
    if (!tokenResponse.ok || tokenData.error || typeof tokenData.access_token !== "string") {
      console.error("Developer GitHub token exchange failed:", tokenData.error || tokenResponse.status);
      return redirect("failed");
    }
    const profileResponse = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "PClouds-Developer-Workspace",
      },
      signal: AbortSignal.timeout(12_000),
    });
    if (!profileResponse.ok) {
      console.error("Developer GitHub profile request failed:", profileResponse.status);
      return redirect("failed");
    }
    const profile = await profileResponse.json();
    const tokenEncrypted = encryptEnvironmentValue(tokenData.access_token);
    if (!tokenEncrypted) return redirect("not-configured");
    const now = new Date();
    await db.collection("integrations").updateOne(
      { ownerId: oauthState.userId, provider: "github", kind: "github-oauth" },
      {
        $set: {
          provider: "github",
          kind: "github-oauth",
          name: "GitHub",
          status: "connected",
          accountId: String(profile.id),
          accountLogin: typeof profile.login === "string" ? profile.login : "GitHub account",
          tokenEncrypted,
          connectedAt: now,
          updatedAt: now,
        },
        $setOnInsert: { ownerId: oauthState.userId, createdAt: now },
      },
      { upsert: true },
    );
    return redirect("connected");
  } catch (error) {
    console.error("Developer GitHub OAuth callback failed:", error.message);
    return redirect("failed");
  }
});

router.get("/developer/api/v1/applications", developerApiKeyAuth, requireApiScope("applications:read"), async (req, res) => {
  const applications = await getDb().collection("applications")
    .find({ ownerId: req.apiOwnerId })
    .sort({ updatedAt: -1 })
    .toArray();
  res.json({ applications: applications.map(applicationForResponse) });
});

router.get("/developer/api/v1/resources", developerApiKeyAuth, requireApiScope("resources:read"), async (req, res) => {
  const db = getDb();
  const clusters = await db.collection("clusters").find({
    ownerId: req.apiOwnerId,
    deletedAt: { $exists: false },
  }, { projection: { _id: 1, name: 1, status: 1, region: 1 } }).sort({ updatedAt: -1 }).toArray();
  const clusterIds = clusters.map((cluster) => cluster._id);
  const [resources, services] = await Promise.all([
    clusterIds.length
      ? db.collection("clusterResources").find({ clusterId: { $in: clusterIds }, deletedAt: { $exists: false } }).sort({ updatedAt: -1 }).toArray()
      : [],
    db.collection("services").find({ userId: req.apiOwnerId }).sort({ updatedAt: -1 }).toArray(),
  ]);
  res.json({ clusters, resources, services });
});

router.get("/developer/api/v1/billing/invoices", developerApiKeyAuth, requireApiScope("billing:read"), async (req, res) => {
  const invoices = await getDb().collection("invoices")
    .find({ userId: req.apiOwnerId, supersededByInvoiceId: { $exists: false } })
    .sort({ invoiceDate: -1 })
    .limit(100)
    .toArray();
  res.json({ invoices });
});

router.get("/developer/client/resource-orders", authenticateUser, async (req, res) => {
  const orders = await getDb().collection("productOrders")
    .find({ clientId: req.user._id })
    .sort({ createdAt: -1 })
    .limit(100)
    .toArray();
  res.json({ orders: orders.map((order) => {
    const { credentialRef: _credentialRef, ...safeOrder } = order;
    return safeOrder;
  }) });
});

router.use(authenticateUser, (req, res, next) => {
  const isCatalogAdminRoute =
    req.path.startsWith("/developer/admin/") ||
    (["POST", "PUT", "DELETE"].includes(req.method) && /^\/developer\/catalog(?:\/|$)/.test(req.path));
  if (isCatalogAdminRoute && isClusterAdmin(req.user)) return next();
  if (/^\/developer\/client\/resource-orders\/[a-f\d]{24}\/connect$/.test(req.path)) return next();
  return requireDeveloper(req, res, next);
});

router.get("/developer/overview", async (req, res) => {
  const db = getDb();
  const ownedClusters = await db.collection("clusters").find({ ownerId: req.user._id, deletedAt: { $exists: false } }, { projection: { _id: 1 } }).toArray();
  const ownedClusterIds = ownedClusters.map((cluster) => cluster._id);
  const [clusters, services, resources, access, applications, deployments, invoices] = await Promise.all([
    db.collection("clusters").countDocuments({ ownerId: req.user._id, deletedAt: { $exists: false } }),
    db.collection("services").countDocuments({ userId: req.user._id }),
    ownedClusterIds.length ? db.collection("clusterResources").countDocuments({ clusterId: { $in: ownedClusterIds }, deletedAt: { $exists: false } }) : 0,
    db.collection("developerAccess").countDocuments({ developerId: req.user._id, status: "active" }),
    db.collection("applications").countDocuments({ ownerId: req.user._id }),
    db.collection("deployments").countDocuments({ ownerId: req.user._id, status: { $in: ["queued", "building", "deploying"] } }),
    db.collection("invoices").find({ userId: req.user._id }).sort({ invoiceDate: -1 }).limit(5).toArray(),
  ]);
  const [servicePrices, resourcePrices] = await Promise.all([
    db.collection("services").find({ userId: req.user._id, "price.amount": { $gte: 0 } }, { projection: { price: 1 } }).toArray(),
    ownedClusterIds.length
      ? db.collection("clusterResources").find({ clusterId: { $in: ownedClusterIds }, deletedAt: { $exists: false }, "price.amount": { $gte: 0 } }, { projection: { price: 1 } }).toArray()
      : [],
  ]);
  const monthlySpendByCurrency = {};
  for (const { price } of [...servicePrices, ...resourcePrices]) {
    if (!price || !Number.isFinite(price.amount) || !["USD", "NGN"].includes(price.currency)) continue;
    const divisor = { monthly: 1, quarterly: 3, biannual: 6, annual: 12 }[price.billingCycle] || null;
    if (divisor) monthlySpendByCurrency[price.currency] =
      (monthlySpendByCurrency[price.currency] || 0) + price.amount / divisor;
  }
  res.json({
    summary: {
      clusters,
      services,
      resources: services + resources,
      managedClients: access,
      applications,
      activeDeployments: deployments,
      invoices: invoices.length,
      monthlySpendByCurrency,
      serviceHealth: "No telemetry provider connected",
    },
    recentInvoices: invoices,
    deployments: await db.collection("deployments").find({ ownerId: req.user._id }).sort({ createdAt: -1 }).limit(5).toArray(),
  });
});

router.get("/developer/monitoring", async (req, res) => {
  const db = getDb();
  const clusters = await db.collection("clusters").find({
    ownerId: req.user._id,
    deletedAt: { $exists: false },
  }, {
    projection: { name: 1, status: 1, health: 1, region: 1, updatedAt: 1 },
  }).sort({ updatedAt: -1 }).toArray();
  res.json({
    telemetryConfigured: clusters.some((cluster) => cluster.health?.telemetryAvailable === true),
    clusters: clusters.map((cluster) => ({
      id: String(cluster._id),
      name: cluster.name,
      region: cluster.region || null,
      status: cluster.status || "unknown",
      health: cluster.health || {
        status: "unavailable",
        telemetryAvailable: false,
        message: "No infrastructure telemetry provider is connected to this cluster.",
        lastChecked: null,
      },
      updatedAt: cluster.updatedAt,
    })),
  });
});

router.get("/developer/activity", async (req, res) => {
  const db = getDb();
  const ownedClusters = await db.collection("clusters").find({
    ownerId: req.user._id,
    deletedAt: { $exists: false },
  }, { projection: { _id: 1, name: 1 } }).toArray();
  const clusterIds = ownedClusters.map((cluster) => cluster._id);
  const [clusterEvents, securityEvents, deployments] = await Promise.all([
    clusterIds.length
      ? db.collection("clusterAuditLogs").find(
          { clusterId: { $in: clusterIds } },
          { projection: { action: 1, event: 1, severity: 1, message: 1, createdAt: 1, clusterId: 1, actorName: 1, resourceName: 1 } },
        ).sort({ createdAt: -1 }).limit(50).toArray()
      : [],
    db.collection("securityEvents").find(
      { userId: req.user._id },
      { projection: { type: 1, action: 1, severity: 1, message: 1, createdAt: 1 } },
    ).sort({ createdAt: -1 }).limit(25).toArray(),
    db.collection("deployments").find(
      { ownerId: req.user._id },
      { projection: { status: 1, createdAt: 1, applicationId: 1, branch: 1, commit: 1 } },
    ).sort({ createdAt: -1 }).limit(25).toArray(),
  ]);
  const clusterNameById = new Map(ownedClusters.map((cluster) => [String(cluster._id), cluster.name]));
  const events = [
    ...clusterEvents.map((event) => ({ ...event, source: "infrastructure", clusterName: clusterNameById.get(String(event.clusterId)) || null })),
    ...securityEvents.map((event) => ({ ...event, source: "security" })),
    ...deployments.map((event) => ({ ...event, source: "deployment" })),
  ].sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()).slice(0, 100);
  res.json({ events });
});

router.get("/developer/clients", async (req, res) => {
  const db = getDb();
  const relations = await db.collection("developerAccess").find({ developerId: req.user._id }).sort({ createdAt: -1 }).toArray();
  const clientIds = relations.map((relation) => relation.clientId).filter(ObjectId.isValid);
  const clients = clientIds.length
    ? await db.collection("users").find({ _id: { $in: clientIds } }, { projection: { passwordHash: 0 } }).toArray()
    : [];
  const byId = new Map(clients.map((client) => [String(client._id), publicClient(client)]));
  res.json({
    clients: relations.map((relation) => ({
      ...byId.get(String(relation.clientId)),
      accessId: String(relation._id),
      status: relation.status,
      permissions: relation.permissions || {},
      createdAt: relation.createdAt,
    })).filter((client) => client.id),
  });
});

router.post("/developer/clients/invite", async (req, res) => {
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  const permissions = req.body?.permissions;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "A valid customer email is required" });
  if (!validPermissions(permissions || {})) return res.status(400).json({ error: "Invalid permission" });
  const db = getDb();
  const client = await db.collection("users").findOne({ email: { $regex: `^${email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" } });
  if (!client) return res.status(404).json({ error: "No PClouds customer account exists for that email" });
  if (String(client._id) === String(req.user._id)) return res.status(400).json({ error: "Cannot request access to your own account" });
  const existing = await db.collection("developerAccess").findOne({ developerId: req.user._id, clientId: client._id });
  if (existing && existing.status !== "revoked") return res.status(409).json({ error: "An access relationship already exists" });
  const now = new Date();
  const result = await db.collection("developerAccess").insertOne({
    developerId: req.user._id,
    clientId: client._id,
    status: "pending",
    permissions: Object.fromEntries(PERMISSIONS.map((permission) => [permission, permissions?.[permission] === true])),
    createdAt: now,
    updatedAt: now,
  });
  res.status(201).json({ accessId: String(result.insertedId), status: "pending", client: publicClient(client) });
});

router.post("/developer/clients/:accessId/revoke", async (req, res) => {
  const db = getDb();
  if (!ObjectId.isValid(req.params.accessId)) return res.status(400).json({ error: "Invalid access ID" });
  const relation = await db.collection("developerAccess").findOne({ _id: new ObjectId(req.params.accessId), developerId: req.user._id });
  if (!relation) return res.status(404).json({ error: "Access relationship not found" });
  await db.collection("developerAccess").updateOne({ _id: relation._id }, { $set: { status: "revoked", revokedAt: new Date(), updatedAt: new Date() } });
  res.json({ ok: true });
});

async function getActiveAccess(req, clientId, permission) {
  if (!ObjectId.isValid(clientId)) return null;
  const db = getDb();
  const relation = await db.collection("developerAccess").findOne({
    developerId: req.user._id,
    clientId: new ObjectId(clientId),
    status: "active",
  });
  if (!relation || (permission && relation.permissions?.[permission] !== true)) return null;
  return relation;
}

router.get("/developer/clients/:clientId/resources", async (req, res) => {
  const relation = await getActiveAccess(req, req.params.clientId, "viewResources");
  if (!relation) return res.status(403).json({ error: "Approved view resources permission is required" });
  const db = getDb();
  const clientObjectId = new ObjectId(req.params.clientId);
  const [clusters, services, applications] = await Promise.all([
    db.collection("clusters").find({ ownerId: clientObjectId, deletedAt: { $exists: false } }).sort({ updatedAt: -1 }).toArray(),
    db.collection("services").find({ userId: clientObjectId }).sort({ updatedAt: -1 }).toArray(),
    db.collection("applications").find({ ownerId: clientObjectId }, {
      projection: { _id: 1, name: 1, repository: 1, status: 1, clusterId: 1, updatedAt: 1 },
    }).sort({ updatedAt: -1 }).toArray(),
  ]);
  const clusterIds = clusters.map((cluster) => cluster._id);
  const resources = clusterIds.length
    ? await db.collection("clusterResources")
      .find({ clusterId: { $in: clusterIds }, deletedAt: { $exists: false } })
      .sort({ updatedAt: -1, createdAt: -1 })
      .toArray()
    : [];
  res.json({ clusters, resources, services, applications: applications.map(applicationForResponse) });
});

router.get("/developer/clients/:clientId/clusters/:clusterId", async (req, res) => {
  const relation = await getActiveAccess(req, req.params.clientId, "viewResources");
  if (!relation) return res.status(403).json({ error: "Approved view resources permission is required" });
  if (!ObjectId.isValid(req.params.clusterId)) return res.status(400).json({ error: "Invalid cluster ID" });
  const db = getDb();
  const cluster = await db.collection("clusters").findOne({
    _id: new ObjectId(req.params.clusterId),
    ownerId: new ObjectId(req.params.clientId),
    deletedAt: { $exists: false },
  });
  if (!cluster) return res.status(404).json({ error: "Cluster not found" });
  const resources = await db.collection("clusterResources")
    .find({ clusterId: cluster._id, deletedAt: { $exists: false } })
    .sort({ createdAt: -1 })
    .toArray();
  res.json({ cluster, resources, canManage: relation.permissions?.manageResources === true });
});

router.get("/developer/clients/:clientId/clusters/:clusterId/health", async (req, res) => {
  const relation = await getActiveAccess(req, req.params.clientId, "viewResources");
  if (!relation) return res.status(403).json({ error: "Approved view resources permission is required" });
  if (!ObjectId.isValid(req.params.clusterId)) return res.status(400).json({ error: "Invalid cluster ID" });
  const cluster = await getDb().collection("clusters").findOne({
    _id: new ObjectId(req.params.clusterId),
    ownerId: new ObjectId(req.params.clientId),
    deletedAt: { $exists: false },
  });
  if (!cluster) return res.status(404).json({ error: "Cluster not found" });
  res.json({
    health: cluster.health || {
      status: "pending",
      telemetryAvailable: false,
      message: "No infrastructure telemetry provider is connected to this cluster.",
      lastChecked: null,
    },
  });
});

router.get("/developer/clients/:clientId/clusters/:clusterId/activity", async (req, res) => {
  const relation = await getActiveAccess(req, req.params.clientId, "viewLogs");
  if (!relation) return res.status(403).json({ error: "Approved view logs permission is required" });
  if (!ObjectId.isValid(req.params.clusterId)) return res.status(400).json({ error: "Invalid cluster ID" });
  const cluster = await getDb().collection("clusters").findOne({
    _id: new ObjectId(req.params.clusterId),
    ownerId: new ObjectId(req.params.clientId),
    deletedAt: { $exists: false },
  }, { projection: { _id: 1 } });
  if (!cluster) return res.status(404).json({ error: "Cluster not found" });
  const events = await getDb().collection("clusterAuditLogs")
    .find({ clusterId: cluster._id })
    .sort({ createdAt: -1 })
    .limit(50)
    .toArray();
  res.json({ events });
});

router.get("/developer/clients/:clientId/clusters/:clusterId/billing", async (req, res) => {
  const relation = await getActiveAccess(req, req.params.clientId, "viewBilling");
  if (!relation) return res.status(403).json({ error: "Approved view billing permission is required" });
  if (!ObjectId.isValid(req.params.clusterId)) return res.status(400).json({ error: "Invalid cluster ID" });
  const db = getDb();
  const cluster = await db.collection("clusters").findOne({
    _id: new ObjectId(req.params.clusterId),
    ownerId: new ObjectId(req.params.clientId),
    deletedAt: { $exists: false },
  }, { projection: { _id: 1, billing: 1 } });
  if (!cluster) return res.status(404).json({ error: "Cluster not found" });
  const [invoices, subscriptions] = await Promise.all([
    db.collection("invoices").find({
      clusterId: cluster._id,
      userId: new ObjectId(req.params.clientId),
      supersededByInvoiceId: { $exists: false },
    }).sort({ invoiceDate: -1 }).toArray(),
    db.collection("clusterResources").find({
      clusterId: cluster._id,
      deletedAt: { $exists: false },
      price: { $exists: true },
    }).sort({ createdAt: 1 }).toArray(),
  ]);
  res.json({ billing: cluster.billing || { status: "none", plan: null }, invoices, subscriptions });
});

router.get("/developer/clients/:clientId/billing", async (req, res) => {
  const relation = await getActiveAccess(req, req.params.clientId, "viewBilling");
  if (!relation) return res.status(403).json({ error: "Approved view billing permission is required" });
  const db = getDb();
  const clientObjectId = new ObjectId(req.params.clientId);
  const clientClusters = await db.collection("clusters").find({ ownerId: clientObjectId, deletedAt: { $exists: false } }, { projection: { _id: 1 } }).toArray();
  const clientClusterIds = clientClusters.map((cluster) => cluster._id);
  const [invoices, subscriptions] = await Promise.all([
    db.collection("invoices").find({ userId: clientObjectId }).sort({ invoiceDate: -1 }).limit(50).toArray(),
    clientClusterIds.length ? db.collection("clusterResources").find({ clusterId: { $in: clientClusterIds }, deletedAt: { $exists: false } }).limit(100).toArray() : [],
  ]);
  res.json({ invoices, subscriptions });
});

function catalogResourceFromBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "Resource details are required" };
  const allowedFields = [
    "id", "slug", "name", "provider", "providerType", "category", "subcategory", "productType",
    "logoUrl", "description", "shortDescription", "detailedDescription", "status", "features",
    "specifications", "supportedTechnologies", "requirements", "limitations", "websiteUrl",
    "pricingUrl", "docsUrl", "apiDocsUrl", "pricingModel", "pricingPlans", "price", "billingCycle",
    "indicativePricing", "currency", "pricingVerificationStatus", "pricingVerifiedAt",
    "commercialStatus", "monetizationStatus", "integrationMode", "commerciallyEligible", "adminNotes",
    "published", "featured", "sortOrder",
  ];
  const resource = Object.fromEntries(
    allowedFields.filter((field) => Object.hasOwn(body, field)).map((field) => [field, body[field]]),
  );
  resource.id = resource.id || resource.slug;
  resource.slug = resource.slug || resource.id;
  resource.description = resource.shortDescription || resource.description;
  resource.shortDescription = resource.shortDescription || resource.description;
  resource.features = resource.features || [];
  resource.specifications = resource.specifications || {};
  resource.pricingPlans = resource.pricingPlans || (resource.price ? [{
    name: "Standard",
    amount: resource.price.amount,
    currency: resource.price.currency,
    billingCycle: resource.billingCycle || "monthly",
  }] : []);
  resource.pricingModel = resource.pricingModel || (resource.price ? "fixed" : "quote-based");
  resource.pricingVerificationStatus = resource.pricingVerificationStatus || "needs-verification";
  resource.integrationMode = resource.integrationMode || "not-supported";
  resource.commercialStatus = resource.commercialStatus || "unspecified";
  resource.monetizationStatus = resource.monetizationStatus ||
    (["free", "paid", "freemium"].includes(resource.commercialStatus) ? resource.commercialStatus : "unspecified");
  resource.category = resource.category;
  if (typeof resource.id !== "string" || !/^[a-z0-9][a-z0-9-]{1,79}$/.test(resource.id) ||
      typeof resource.slug !== "string" || !/^[a-z0-9][a-z0-9-]{1,79}$/.test(resource.slug)) return { error: "Resource ID and slug must be lowercase slugs" };
  if (typeof resource.name !== "string" || !resource.name.trim() || resource.name.length > 120) return { error: "Resource name is required and must be under 120 characters" };
  if (typeof resource.provider !== "string" || !resource.provider.trim() || resource.provider.length > 120) return { error: "Provider name is required and must be under 120 characters" };
  if (!CATALOG_PROVIDER_TYPES.has(resource.providerType)) return { error: "Invalid provider type" };
  if (typeof resource.category !== "string" || !resource.category.trim() || resource.category.length > 80) return { error: "Resource category is required" };
  if (typeof resource.description !== "string" || !resource.description.trim() || resource.description.length > 2000) return { error: "Resource description is required and must be under 2000 characters" };
  if (!CATALOG_STATUSES.has(resource.status)) return { error: "Invalid resource availability status" };
  if (!Array.isArray(resource.features) || resource.features.length > 30 || resource.features.some((feature) => typeof feature !== "string" || feature.length > 250)) return { error: "Features must be a list of up to 30 short strings" };
  if (!Array.isArray(resource.pricingPlans) || resource.pricingPlans.length > 30) return { error: "Pricing plans must be a list of up to 30 plans" };
  if (resource.pricingPlans.some((plan) => !plan || typeof plan.name !== "string" || !plan.name.trim() ||
      typeof plan.amount !== "number" || !Number.isFinite(plan.amount) || plan.amount < 0 ||
      !CATALOG_CURRENCIES.has(plan.currency) || !CATALOG_BILLING_CYCLES.has(plan.billingCycle) ||
      (plan.active !== undefined && typeof plan.active !== "boolean"))) {
    return { error: "Each pricing plan needs a name, non-negative amount, supported currency, and billing cycle" };
  }
  if (new Set(resource.pricingPlans.map((plan) => plan.name.trim().toLocaleLowerCase("en"))).size !== resource.pricingPlans.length) return { error: "Pricing plan names must be unique within a product" };
  if (resource.price !== undefined &&
      (!resource.price || typeof resource.price !== "object" || !Number.isFinite(resource.price.amount) ||
       resource.price.amount < 0 || !CATALOG_CURRENCIES.has(resource.price.currency) ||
       (resource.billingCycle && !CATALOG_BILLING_CYCLES.has(resource.billingCycle)))) {
    return { error: "Invalid legacy price or billing cycle" };
  }
  if (!CATALOG_PRICING_MODELS.has(resource.pricingModel)) return { error: "Invalid pricing model" };
  if (!CATALOG_VERIFICATION_STATES.has(resource.pricingVerificationStatus)) return { error: "Invalid pricing verification status" };
  if (!CATALOG_INTEGRATION_MODES.has(resource.integrationMode)) return { error: "Invalid integration mode" };
  if (typeof resource.commercialStatus !== "string" || resource.commercialStatus.length > 120 ||
      !["free", "paid", "freemium", "unspecified"].includes(resource.monetizationStatus)) return { error: "Invalid commercial or monetization status" };
  if (resource.adminNotes !== undefined && (typeof resource.adminNotes !== "string" || resource.adminNotes.length > 2000)) return { error: "Admin notes must be under 2000 characters" };
  if (resource.specifications !== undefined && (!resource.specifications || typeof resource.specifications !== "object" || Array.isArray(resource.specifications) ||
      Object.keys(resource.specifications).length > 30 || Object.values(resource.specifications).some((value) =>
        !["string", "number", "boolean"].includes(typeof value) || (typeof value === "number" && !Number.isFinite(value))))) {
    return { error: "Invalid resource specifications" };
  }
  const urls = ["websiteUrl", "pricingUrl", "docsUrl", "apiDocsUrl"];
  for (const field of urls) {
    if (resource[field] !== undefined && resource[field] !== "") {
      try {
        if (new URL(resource[field]).protocol !== "https:") return { error: `${field} must use HTTPS` };
      } catch {
        return { error: `${field} must be a valid HTTPS URL` };
      }
    }
    if (resource.logoUrl !== undefined && resource.logoUrl !== "") {
      try { if (new URL(resource.logoUrl).protocol !== "https:") return { error: "logoUrl must use HTTPS" }; }
      catch { return { error: "logoUrl must be a valid HTTPS URL" }; }
    }
  }
  for (const field of ["supportedTechnologies", "requirements", "limitations"]) {
    if (resource[field] !== undefined && (!Array.isArray(resource[field]) || resource[field].length > 50 ||
        resource[field].some((value) => typeof value !== "string" || value.length > 250))) {
      return { error: `${field} must be a list of up to 50 short strings` };
    }
  }
  if (["published", "featured", "commerciallyEligible"].some((field) => resource[field] !== undefined && typeof resource[field] !== "boolean")) return { error: "Invalid product publication, featured, or commercial eligibility value" };
  if (!Number.isInteger(resource.sortOrder ?? 0) || (resource.sortOrder ?? 0) < 0 || (resource.sortOrder ?? 0) > 100_000) return { error: "Invalid sort order" };
  const now = new Date();
  const pricingVerifiedAt = resource.pricingVerifiedAt === undefined || resource.pricingVerifiedAt === ""
    ? undefined
    : new Date(resource.pricingVerifiedAt);
  if (resource.pricingVerificationStatus === "verified" &&
      (!pricingVerifiedAt || Number.isNaN(pricingVerifiedAt.getTime()))) {
    return { error: "Verified pricing requires a valid pricingVerifiedAt date" };
  }
  if (pricingVerifiedAt && pricingVerifiedAt.getTime() > Date.now()) return { error: "pricingVerifiedAt cannot be in the future" };
  if (pricingVerifiedAt && Number.isNaN(pricingVerifiedAt.getTime())) return { error: "Invalid pricingVerifiedAt date" };
  return {
    resource: {
      ...resource,
      id: resource.id,
      slug: resource.slug,
      name: resource.name.trim(),
      nameLower: resource.name.trim().toLocaleLowerCase("en"),
      provider: resource.provider.trim(),
      category: resource.category.trim(),
      description: resource.description.trim(),
      shortDescription: resource.shortDescription.trim(),
      pricingPlans: resource.pricingPlans.map((plan) => ({ ...plan, name: plan.name.trim() })),
      pricingModel: resource.pricingModel,
      pricingVerificationStatus: resource.pricingVerificationStatus,
      ...(pricingVerifiedAt ? { pricingVerifiedAt } : {}),
      commercialStatus: resource.commercialStatus,
      monetizationStatus: resource.monetizationStatus,
      integrationMode: resource.integrationMode,
      featured: resource.featured === true,
      published: resource.published === true,
      commerciallyEligible: resource.commerciallyEligible === true,
      sortOrder: resource.sortOrder ?? 0,
      updatedAt: now,
    },
  };
}

const requireCatalogAdmin = (req, res, next) => {
  if (!isClusterAdmin(req.user)) return res.status(403).json({ error: "Catalog management is restricted to the configured verified administrator" });
  next();
};

function catalogPublicProduct(product) {
  const { adminNotes: _adminNotes, ...publicProduct } = product;
  const verifiedAt = product.pricingVerifiedAt ? new Date(product.pricingVerifiedAt).getTime() : 0;
  if (product.pricingVerificationStatus === "verified" &&
      (!Number.isFinite(verifiedAt) || verifiedAt <= 0 || verifiedAt > Date.now() || Date.now() - verifiedAt > 180 * 24 * 60 * 60 * 1000)) {
    return { ...publicProduct, pricingVerificationStatus: "expired" };
  }
  return publicProduct;
}

router.post("/developer/admin/catalog/import", requireCatalogAdmin, async (req, res) => {
  const csv = req.body?.csv;
  if (typeof csv !== "string" || !csv.trim() || csv.length > 5_000_000) return res.status(400).json({ error: "CSV text is required and must be under 5 MB" });
  const parsedCsv = parseCatalogCsv(csv);
  if (parsedCsv.error) return res.status(400).json({ error: parsedCsv.error });
  const { headers, rows } = parsedCsv;
  const valueAt = (values, aliases) => catalogCsvValue(headers, values, aliases);
  const prepared = [];
  const errors = [];
  for (const [index, values] of rows.entries()) {
    const name = valueAt(values, ["productname", "name"]);
    const sourceSlug = valueAt(values, ["slug", "productslug"]);
    const slug = normalizeCatalogSlug(sourceSlug);
    const provider = valueAt(values, ["provider", "providername"]);
    const category = valueAt(values, ["category"]);
    const description = valueAt(values, ["shortdescription", "description"]);
    const rawProviderType = valueAt(values, ["providertype"]);
    const integrationModeRaw = valueAt(values, ["integrationmode"]).toLowerCase();
    const verificationRaw = valueAt(values, ["pricingverificationstatus", "pricingverification"]).toLowerCase().replace(/\s+/g, "-");
    const commercialRaw = valueAt(values, ["commercialstatus"]).trim();
    const monetizationRaw = valueAt(values, ["monetizationstatus", "commercialtype"]).toLowerCase();
    const sourcePricingModel = valueAt(values, ["pricingmodel"]);
    const sourceBillingCycle = valueAt(values, ["billingcycle"]);
    const sourceIntegrationMode = valueAt(values, ["integrationmode"]);
    const sourceVerificationStatus = valueAt(values, ["pricingverificationstatus", "pricingverification"]);
    const integrationMode = CATALOG_INTEGRATION_MODES.has(integrationModeRaw) ? integrationModeRaw : "not-supported";
    let pricingVerificationStatus = verificationRaw.startsWith("expired") ? "expired" :
      CATALOG_VERIFICATION_STATES.has(verificationRaw) ? verificationRaw : "needs-verification";
    const pricingVerifiedAt = valueAt(values, ["pricingverifiedat", "pricingverifiedon"]);
    if (pricingVerificationStatus === "verified" && !pricingVerifiedAt) pricingVerificationStatus = "needs-verification";
    const adminNotes = [
      valueAt(values, ["adminnotes"]),
      sourceSlug && sourceSlug !== slug ? `Source slug: ${sourceSlug}` : "",
      sourcePricingModel ? `Source pricing model: ${sourcePricingModel}` : "",
      sourceBillingCycle ? `Source billing cycle: ${sourceBillingCycle}` : "",
      sourceVerificationStatus && !CATALOG_VERIFICATION_STATES.has(verificationRaw)
        ? `Source pricing verification status: ${sourceVerificationStatus}`
        : "",
      sourceIntegrationMode && !CATALOG_INTEGRATION_MODES.has(integrationModeRaw)
        ? `Source integration mode: ${sourceIntegrationMode}`
        : "",
    ].filter(Boolean).join("\n");
    const jsonValue = (aliases, fallback) => {
      const raw = valueAt(values, aliases);
      if (!raw) return fallback;
      try { return JSON.parse(raw); }
      catch { throw new Error(`Invalid JSON in CSV column '${aliases[0]}'`); }
    };
    const listValue = (aliases) => {
      const raw = valueAt(values, aliases);
      if (!raw) return [];
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed;
      } catch {
        return raw.split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
      }
      return raw.split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
    };
    let pricingPlans;
    let features;
    let specifications;
    let supportedTechnologies;
    let requirements;
    let limitations;
    try {
      pricingPlans = jsonValue(["pricingplans", "plans"], []);
      features = listValue(["features"]);
      specifications = jsonValue(["specifications"], {});
      supportedTechnologies = listValue(["supportedtechnologies", "technologies"]);
      requirements = listValue(["requirements"]);
      limitations = listValue(["limitations"]);
    } catch (cause) {
      errors.push({ row: index + 2, error: cause.message });
      continue;
    }
    const providerType = rawProviderType.toLowerCase() === "pclouds native"
      ? "PClouds Native"
      : rawProviderType.toLowerCase() === "external provider" || !rawProviderType
        ? "External Provider"
        : rawProviderType;
    const published = ["true", "yes", "1"].includes(valueAt(values, ["published"]).toLowerCase());
    const featured = ["true", "yes", "1"].includes(valueAt(values, ["featured"]).toLowerCase());
    const commerciallyEligible = ["true", "yes", "1"].includes(valueAt(values, ["commerciallyeligible"]).toLowerCase());
    const product = {
      id: slug,
      slug,
      name,
      provider,
      providerType,
      category,
      description,
      shortDescription: description,
      detailedDescription: valueAt(values, ["detaileddescription"]),
      subcategory: valueAt(values, ["subcategory"]),
      logoUrl: valueAt(values, ["logourl", "productlogo"]),
      productType: valueAt(values, ["producttype", "type"]) || undefined,
      pricingModel: normalizeCatalogPricingModel(sourcePricingModel),
      indicativePricing: valueAt(values, ["indicativepricing", "pricing"]),
      currency: valueAt(values, ["currency"]).toUpperCase() || undefined,
      websiteUrl: valueAt(values, ["officialwebsite", "website", "websiteurl"]),
      pricingUrl: valueAt(values, ["officialpricingurl", "pricingurl"]),
      docsUrl: valueAt(values, ["documentationurl", "documentation", "docsurl"]),
      apiDocsUrl: valueAt(values, ["apidocsurl", "apidocumentationurl"]),
      integrationMode,
      pricingVerificationStatus,
      pricingVerifiedAt: pricingVerifiedAt || undefined,
      commercialStatus: commercialRaw || "unspecified",
      adminNotes: adminNotes || undefined,
      monetizationStatus: ["free", "paid", "freemium"].includes(monetizationRaw) ? monetizationRaw : "unspecified",
      commerciallyEligible,
      status: CATALOG_STATUSES.has(valueAt(values, ["availability", "status"]).toLowerCase())
        ? valueAt(values, ["availability", "status"]).toLowerCase()
        : "not-configured",
      pricingPlans,
      features,
      specifications,
      supportedTechnologies,
      requirements,
      limitations,
      published,
      featured,
      sortOrder: Number(valueAt(values, ["sortorder"]) || 0),
    };
    if (!name || !slug || !provider || !category || !description ||
        !/^[a-z0-9][a-z0-9-]{1,79}$/.test(slug)) {
      errors.push({ row: index + 2, error: "Requires product name, a valid slug, provider, category, and short description" });
      continue;
    }
    const sanitized = catalogResourceFromBody(product);
    if (sanitized.error) errors.push({ row: index + 2, error: sanitized.error });
    else prepared.push(sanitized.resource);
  }
  if (errors.length) return res.status(400).json({ error: "CSV has invalid product rows", rows: errors.slice(0, 50) });
  if (!prepared.length) return res.status(400).json({ error: "CSV contains no importable products" });

  const db = getDb();
  const slugs = prepared.map((product) => product.slug);
  const names = prepared.map((product) => product.nameLower);
  if (new Set(slugs).size !== slugs.length || new Set(names).size !== names.length) return res.status(409).json({ error: "CSV contains duplicate product slugs or names" });
  const existing = await db.collection("developerCatalog").find({
    $or: [
      { id: { $in: slugs } },
      { slug: { $in: slugs } },
      { nameLower: { $in: names } },
      { name: { $in: prepared.map((product) => product.name) } },
    ],
  }, { projection: { id: 1, slug: 1, name: 1 }, collation: { locale: "en", strength: 2 } }).toArray();
  if (existing.length) return res.status(409).json({ error: "Products with matching slugs or names already exist", conflicts: existing.map(({ id, slug, name }) => ({ id, slug, name })) });
  const now = new Date();
  await db.collection("developerCatalog").insertMany(prepared.map((product) => ({ ...product, createdAt: now })), { ordered: true });
  res.status(201).json({
    imported: prepared.length,
    published: prepared.filter((product) => product.published).length,
    message: "CSV publication states were honored when explicitly supplied; products without a publication value remain unpublished.",
  });
});

router.get("/developer/admin/catalog/export", requireCatalogAdmin, async (req, res) => {
  const resources = await getDb().collection("developerCatalog").find({ archivedAt: { $exists: false } }).sort({ name: 1 }).toArray();
  if (req.query.format !== "csv") return res.json({ resources });
  const columns = ["name", "slug", "provider", "providerType", "category", "subcategory", "productType", "logoUrl", "shortDescription", "detailedDescription", "pricingModel", "pricingPlans", "indicativePricing", "currency", "websiteUrl", "pricingUrl", "docsUrl", "apiDocsUrl", "pricingVerificationStatus", "pricingVerifiedAt", "commercialStatus", "adminNotes", "monetizationStatus", "integrationMode", "status", "features", "specifications", "supportedTechnologies", "requirements", "limitations", "published", "featured", "commerciallyEligible", "sortOrder"];
  const lines = [columns.join(",")];
  for (const resource of resources) {
    lines.push(columns.map((column) => {
      const value = column === "slug" ? resource.slug || resource.id
        : column === "shortDescription" ? resource.shortDescription || resource.description
          : ["pricingPlans", "features", "specifications", "supportedTechnologies", "requirements", "limitations"].includes(column)
            ? JSON.stringify(resource[column] || (column === "specifications" ? {} : []))
            : resource[column];
      return csvCell(value);
    }).join(","));
  }
  res.type("text/csv").attachment("pclouds-resource-catalog.csv").send(lines.join("\r\n"));
});

const catalogFilter = (query) => {
  const filter = { published: true, archivedAt: { $exists: false } };
  if (query.category) filter.category = query.category;
  if (query.provider) filter.provider = query.provider;
  if (query.pricingModel) filter.pricingModel = query.pricingModel;
  if (query.currency) filter["pricingPlans.currency"] = query.currency;
  if (query.availability) filter.status = query.availability;
  if (query.featured === "true") filter.featured = true;
  if (["free", "paid", "freemium"].includes(query.commercialStatus)) filter.monetizationStatus = query.commercialStatus;
  if (query.q) {
    const search = new RegExp(String(query.q).slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    filter.$or = ["name", "provider", "category", "description", "shortDescription"]
      .map((field) => ({ [field]: search }));
  }
  return filter;
};

router.get("/developer/catalog/categories", async (_req, res) => {
  const categories = await getDb().collection("developerCatalog").distinct("category", { published: true, archivedAt: { $exists: false } });
  res.json({ categories: categories.filter(Boolean).sort() });
});

router.get("/developer/catalog/providers", async (_req, res) => {
  const providers = await getDb().collection("developerCatalog").distinct("provider", { published: true, archivedAt: { $exists: false } });
  res.json({ providers: providers.filter(Boolean).sort() });
});

router.get("/developer/catalog/featured", async (req, res) => {
  const limit = Math.min(20, Math.max(1, Number.parseInt(req.query.limit, 10) || 8));
  const resources = await getDb().collection("developerCatalog").find(catalogFilter({ ...req.query, featured: "true" }))
    .sort({ sortOrder: 1, name: 1 }).limit(limit).toArray();
  res.json({ resources: resources.map(catalogPublicProduct) });
});

router.get("/developer/catalog", async (req, res) => {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(100, Math.max(1, Number.parseInt(req.query.pageSize, 10) || 24));
  const sortFields = { name: "name", provider: "provider", category: "category", updated: "updatedAt" };
  const sortField = sortFields[req.query.sort] || "sortOrder";
  const direction = req.query.direction === "desc" ? -1 : 1;
  const filter = catalogFilter(req.query);
  const collection = getDb().collection("developerCatalog");
  const [resources, total] = await Promise.all([
    collection.find(filter).sort({ [sortField]: direction, name: 1 }).skip((page - 1) * pageSize).limit(pageSize).toArray(),
    collection.countDocuments(filter),
  ]);
  res.json({ resources: resources.map(catalogPublicProduct), pagination: { page, pageSize, total, pages: Math.ceil(total / pageSize) } });
});

router.get("/developer/catalog/:resourceId", async (req, res, next) => {
  if (["bookmarks", "collections"].includes(req.params.resourceId)) return next();
  const resource = await getDb().collection("developerCatalog").findOne({
    $or: [{ id: req.params.resourceId }, { slug: req.params.resourceId }],
    published: true,
    archivedAt: { $exists: false },
  });
  if (!resource) return res.status(404).json({ error: "Published resource not found" });
  res.json({ resource: catalogPublicProduct(resource) });
});

router.get("/developer/admin/catalog", requireCatalogAdmin, async (req, res) => {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(100, Math.max(1, Number.parseInt(req.query.pageSize, 10) || 50));
  const resources = await getDb().collection("developerCatalog").find({ archivedAt: { $exists: false } })
    .sort({ updatedAt: -1 }).skip((page - 1) * pageSize).limit(pageSize).toArray();
  res.json({ resources, page, pageSize });
});

router.post("/developer/catalog", requireCatalogAdmin, async (req, res) => {
  const parsed = catalogResourceFromBody(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const db = getDb();
  const existing = await db.collection("developerCatalog").findOne({
    $or: [{ id: parsed.resource.id }, { slug: parsed.resource.slug }, { name: parsed.resource.name }],
  }, { projection: { _id: 1 }, collation: { locale: "en", strength: 2 } });
  if (existing) return res.status(409).json({ error: "Product slug already exists" });
  const resource = { ...parsed.resource, createdAt: new Date() };
  const result = await db.collection("developerCatalog").insertOne(resource);
  res.status(201).json({ resource: { ...resource, _id: result.insertedId } });
});

router.put("/developer/catalog/:resourceId", requireCatalogAdmin, async (req, res) => {
  const parsed = catalogResourceFromBody({ ...req.body, id: req.params.resourceId, slug: req.params.resourceId });
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const duplicateName = await getDb().collection("developerCatalog").findOne(
    { name: parsed.resource.name, id: { $ne: req.params.resourceId } },
    { projection: { _id: 1 }, collation: { locale: "en", strength: 2 } },
  );
  if (duplicateName) return res.status(409).json({ error: "Another product already uses this name" });
  const resource = await getDb().collection("developerCatalog").findOneAndUpdate(
    { $or: [{ id: req.params.resourceId }, { slug: req.params.resourceId }] },
    { $set: parsed.resource },
    { returnDocument: "after" },
  );
  if (!resource) return res.status(404).json({ error: "Product not found" });
  res.json({ resource });
});

router.delete("/developer/catalog/:resourceId", requireCatalogAdmin, async (req, res) => {
  const result = await getDb().collection("developerCatalog").updateOne(
    { $or: [{ id: req.params.resourceId }, { slug: req.params.resourceId }] },
    { $set: { published: false, archivedAt: new Date(), updatedAt: new Date() } },
  );
  if (!result.matchedCount) return res.status(404).json({ error: "Product not found" });
  res.json({ ok: true, archived: true });
});

router.post("/developer/catalog/:resourceId/bookmark", async (req, res) => {
  const db = getDb();
  const product = await db.collection("developerCatalog").findOne({ id: req.params.resourceId, published: true, archivedAt: { $exists: false } }, { projection: { _id: 1 } });
  if (!product) return res.status(404).json({ error: "Published product not found" });
  await db.collection("developerCatalogBookmarks").updateOne(
    { ownerId: req.user._id, resourceId: product._id },
    { $setOnInsert: { ownerId: req.user._id, resourceId: product._id, createdAt: new Date() } },
    { upsert: true },
  );
  res.status(201).json({ ok: true });
});

router.delete("/developer/catalog/:resourceId/bookmark", async (req, res) => {
  const product = await getDb().collection("developerCatalog").findOne({ id: req.params.resourceId }, { projection: { _id: 1 } });
  if (!product) return res.status(404).json({ error: "Product not found" });
  await getDb().collection("developerCatalogBookmarks").deleteOne({ ownerId: req.user._id, resourceId: product._id });
  res.json({ ok: true });
});

router.get("/developer/catalog/bookmarks", async (req, res) => {
  const bookmarks = await getDb().collection("developerCatalogBookmarks").aggregate([
    { $match: { ownerId: req.user._id } },
    { $lookup: { from: "developerCatalog", localField: "resourceId", foreignField: "_id", as: "resource" } },
    { $unwind: "$resource" },
    { $match: { "resource.published": true, "resource.archivedAt": { $exists: false } } },
    { $sort: { createdAt: -1 } },
    { $project: { _id: 0, createdAt: 1, resource: 1 } },
  ]).toArray();
  res.json({ resources: bookmarks.map((bookmark) => catalogPublicProduct(bookmark.resource)) });
});

router.get("/developer/catalog/collections", async (req, res) => {
  const collections = await getDb().collection("developerCollections").find({ ownerId: req.user._id }).sort({ updatedAt: -1 }).toArray();
  res.json({ collections });
});

router.get("/developer/catalog/collections/:collectionId", async (req, res) => {
  if (!ObjectId.isValid(req.params.collectionId)) return res.status(400).json({ error: "Invalid collection ID" });
  const collection = await getDb().collection("developerCollections").findOne({
    _id: new ObjectId(req.params.collectionId),
    ownerId: req.user._id,
  });
  if (!collection) return res.status(404).json({ error: "Collection not found" });
  const resources = await getDb().collection("developerCatalog").find({
    id: { $in: collection.resourceIds || [] },
    published: true,
    archivedAt: { $exists: false },
  }).toArray();
  res.json({ collection, resources: resources.map(catalogPublicProduct) });
});

router.post("/developer/catalog/collections", async (req, res) => {
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  if (!name || name.length > 80) return res.status(400).json({ error: "Collection name is required and must be under 80 characters" });
  try {
    const result = await getDb().collection("developerCollections").insertOne({ ownerId: req.user._id, name, resourceIds: [], createdAt: new Date(), updatedAt: new Date() });
    return res.status(201).json({ collection: { _id: result.insertedId, ownerId: req.user._id, name, resourceIds: [] } });
  } catch (error) {
    if (error?.code === 11000) return res.status(409).json({ error: "A collection with this name already exists" });
    throw error;
  }
});

router.put("/developer/catalog/collections/:collectionId", async (req, res) => {
  if (!ObjectId.isValid(req.params.collectionId)) return res.status(400).json({ error: "Invalid collection ID" });
  const resourceIds = req.body?.resourceIds;
  if (!Array.isArray(resourceIds) || resourceIds.length > 500 || resourceIds.some((id) => typeof id !== "string" || !/^[a-z0-9][a-z0-9-]{1,79}$/.test(id))) {
    return res.status(400).json({ error: "resourceIds must be a list of up to 500 product slugs" });
  }
  const existing = await getDb().collection("developerCatalog").find({ id: { $in: resourceIds }, published: true, archivedAt: { $exists: false } }, { projection: { id: 1 } }).toArray();
  if (existing.length !== new Set(resourceIds).size) return res.status(400).json({ error: "One or more products are unavailable" });
  const result = await getDb().collection("developerCollections").updateOne(
    { _id: new ObjectId(req.params.collectionId), ownerId: req.user._id },
    { $set: { resourceIds: [...new Set(resourceIds)], updatedAt: new Date() } },
  );
  if (!result.matchedCount) return res.status(404).json({ error: "Collection not found" });
  res.json({ ok: true });
});

router.delete("/developer/catalog/collections/:collectionId", async (req, res) => {
  if (!ObjectId.isValid(req.params.collectionId)) return res.status(400).json({ error: "Invalid collection ID" });
  const result = await getDb().collection("developerCollections").deleteOne({
    _id: new ObjectId(req.params.collectionId),
    ownerId: req.user._id,
  });
  if (!result.deletedCount) return res.status(404).json({ error: "Collection not found" });
  res.json({ ok: true });
});

router.post("/developer/catalog/recommendations", async (req, res) => {
  const { name, provider, websiteUrl, reason } = req.body || {};
  if (typeof name !== "string" || !name.trim() || name.length > 120 || typeof provider !== "string" || !provider.trim() || provider.length > 120) return res.status(400).json({ error: "Product name and provider are required" });
  if (websiteUrl !== undefined) {
    try { if (new URL(websiteUrl).protocol !== "https:") return res.status(400).json({ error: "websiteUrl must use HTTPS" }); }
    catch { return res.status(400).json({ error: "websiteUrl must be a valid HTTPS URL" }); }
  }
  if (reason !== undefined && (typeof reason !== "string" || reason.length > 1000)) return res.status(400).json({ error: "Reason must be under 1000 characters" });
  const result = await getDb().collection("developerResourceRecommendations").insertOne({
    ownerId: req.user._id,
    name: name.trim(),
    provider: provider.trim(),
    ...(websiteUrl ? { websiteUrl } : {}),
    ...(reason ? { reason: reason.trim() } : {}),
    status: "pending",
    createdAt: new Date(),
  });
  res.status(201).json({ recommendationId: String(result.insertedId), status: "pending" });
});

router.post("/developer/catalog/:resourceId/quote-requests", async (req, res) => {
  const { message } = req.body || {};
  if (message !== undefined && (typeof message !== "string" || message.trim().length > 1000)) {
    return res.status(400).json({ error: "Quote request message must be under 1000 characters" });
  }
  const db = getDb();
  const product = await db.collection("developerCatalog").findOne({
    $or: [{ id: req.params.resourceId }, { slug: req.params.resourceId }],
    published: true,
    archivedAt: { $exists: false },
  }, { projection: { id: 1, name: 1, provider: 1 } });
  if (!product) return res.status(404).json({ error: "Published product not found" });
  const now = new Date();
  const result = await db.collection("productQuoteRequests").insertOne({
    developerId: req.user._id,
    productId: product.id,
    productName: product.name,
    provider: product.provider,
    message: message?.trim() || "",
    status: "pending",
    createdAt: now,
    updatedAt: now,
  });
  res.status(201).json({ quoteRequestId: String(result.insertedId), status: "pending" });
});

router.get("/developer/admin/product-quote-requests", requireCatalogAdmin, async (req, res) => {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(100, Math.max(1, Number.parseInt(req.query.pageSize, 10) || 50));
  const requests = await getDb().collection("productQuoteRequests").aggregate([
    { $sort: { createdAt: -1 } },
    { $skip: (page - 1) * pageSize },
    { $limit: pageSize },
    { $lookup: { from: "users", localField: "developerId", foreignField: "_id", as: "requester" } },
    { $unwind: { path: "$requester", preserveNullAndEmptyArrays: true } },
    { $addFields: { developerName: "$requester.name", developerEmail: "$requester.email" } },
    { $project: { requester: 0 } },
  ]).toArray();
  res.json({ requests, page, pageSize });
});

const PLAN_MONTHS = { monthly: 1, quarterly: 3, biannual: 6, annual: 12, "one-time": 0 };
const TERMINAL_ORDER_STATUSES = new Set(["cancelled", "refunded", "expired"]);

function publicProductOrder(order, includeBilling) {
  const { credentialRef: _credentialRef, ...safeOrder } = order;
  if (!includeBilling) {
    delete safeOrder.amount;
    delete safeOrder.currency;
    delete safeOrder.pricingPlan;
    delete safeOrder.invoiceId;
  }
  return safeOrder;
}

router.post("/developer/resource-orders", async (req, res) => {
  const { productId, pricingPlanId, clientId, clusterId, serviceId, applicationId } = req.body || {};
  if (typeof productId !== "string" || !productId || !ObjectId.isValid(clientId) || !ObjectId.isValid(clusterId)) {
    return res.status(400).json({ error: "Product, authorized client, and client cluster are required" });
  }
  if (serviceId !== undefined && !ObjectId.isValid(serviceId)) return res.status(400).json({ error: "Invalid service ID" });
  if (applicationId !== undefined && !ObjectId.isValid(applicationId)) return res.status(400).json({ error: "Invalid application ID" });
  if (serviceId && applicationId) return res.status(400).json({ error: "Choose a service or application, not both" });

  const db = getDb();
  const clientObjectId = new ObjectId(clientId);
  const clusterObjectId = new ObjectId(clusterId);
  const relation = await getActiveAccess(req, clientId);
  if (!relation || relation.permissions?.viewResources !== true ||
      relation.permissions?.manageResources !== true ||
      relation.permissions?.manageSubscriptions !== true || relation.permissions?.viewBilling !== true) {
    return res.status(403).json({ error: "Approved resource management, subscription management, and billing access are required to order for a client" });
  }

  const product = await db.collection("developerCatalog").findOne({
    $or: [{ id: productId }, { slug: productId }],
    published: true,
    archivedAt: { $exists: false },
  });
  if (!product) return res.status(404).json({ error: "Published product not found" });
  if (product.status !== "available" || product.commerciallyEligible !== true) {
    return res.status(409).json({ error: "This product is not currently available for commercial ordering" });
  }
  if (product.integrationMode === "not-supported") {
    return res.status(409).json({ error: "This product does not support a configured integration mode" });
  }
  const pricingVerifiedAt = product.pricingVerifiedAt ? new Date(product.pricingVerifiedAt).getTime() : 0;
  if (product.pricingVerificationStatus !== "verified" ||
      !Number.isFinite(pricingVerifiedAt) || pricingVerifiedAt <= 0 || pricingVerifiedAt > Date.now() ||
      Date.now() - pricingVerifiedAt > 180 * 24 * 60 * 60 * 1000) {
    return res.status(409).json({ error: "Product pricing must be recently verified by an administrator before ordering" });
  }
  const plan = product.pricingPlans?.find((candidate) =>
    candidate.id === pricingPlanId || candidate.name === pricingPlanId,
  );
  if (!plan || plan.active === false) return res.status(400).json({ error: "Select an active pricing plan" });
  if (typeof plan.amount !== "number" || !Number.isFinite(plan.amount) || plan.amount < 0 ||
      !CATALOG_CURRENCIES.has(plan.currency) || !CATALOG_BILLING_CYCLES.has(plan.billingCycle)) {
    return res.status(409).json({ error: "Selected pricing plan is incomplete or invalid" });
  }
  if (plan.currency !== "NGN" && plan.amount > 0) {
    if (plan.currency !== "USD") return res.status(409).json({ error: "Selected pricing currency is not supported" });
  }

  const [client, cluster] = await Promise.all([
    db.collection("users").findOne({ _id: clientObjectId }, { projection: { _id: 1, name: 1, email: 1 } }),
    db.collection("clusters").findOne({ _id: clusterObjectId, ownerId: clientObjectId, deletedAt: { $exists: false } }, { projection: { _id: 1, name: 1, ownerId: 1 } }),
  ]);
  if (!client || !cluster) return res.status(404).json({ error: "Authorized client or their cluster was not found" });
  if (serviceId) {
    const service = await db.collection("services").findOne({ _id: new ObjectId(serviceId), userId: clientObjectId }, { projection: { _id: 1 } });
    if (!service) return res.status(404).json({ error: "Service does not belong to this client" });
  }
  if (applicationId) {
    const application = await db.collection("applications").findOne({ _id: new ObjectId(applicationId), ownerId: clientObjectId }, { projection: { _id: 1, clusterId: 1 } });
    if (!application) return res.status(404).json({ error: "Application does not belong to this client" });
    if (application.clusterId && String(application.clusterId) !== String(clusterObjectId)) return res.status(409).json({ error: "Application is assigned to a different cluster" });
  }

  const duplicate = await db.collection("productOrders").findOne({
    clientId: clientObjectId,
    productId: product.id,
    clusterId: clusterObjectId,
    ...(serviceId ? { serviceId: new ObjectId(serviceId) } : {}),
    ...(applicationId ? { applicationId: new ObjectId(applicationId) } : {}),
    status: { $nin: [...TERMINAL_ORDER_STATUSES] },
  });
  if (duplicate) return res.status(409).json({ error: "An active order for this product and target already exists", orderReference: duplicate.reference });

  const now = new Date();
  const reference = `PROD-${now.getTime().toString(36).toUpperCase()}-${randomBytes(5).toString("hex").toUpperCase()}`;
  const activeKey = createHash("sha256").update([
    String(clientObjectId),
    product.id,
    String(clusterObjectId),
    serviceId ? String(serviceId) : "",
    applicationId ? String(applicationId) : "",
  ].join(":")).digest("hex");
  const months = PLAN_MONTHS[plan.billingCycle];
  if (months === undefined) return res.status(400).json({ error: "Unsupported billing cycle" });
  let chargeAmount = plan.amount;
  let chargeCurrency = plan.currency;
  let exchangeRateSnapshot;
  if (plan.currency === "USD" && plan.amount > 0) {
    try {
      exchangeRateSnapshot = await getUsdNgnRate();
      chargeAmount = convertUsdToNgn(plan.amount, exchangeRateSnapshot.rate);
      chargeCurrency = "NGN";
    } catch (error) {
      console.error("Product order FX conversion unavailable:", error.message);
      return res.status(503).json({ error: "Live USD/NGN conversion is unavailable. No order or invoice was created." });
    }
  }
  const orderId = new ObjectId();
  let invoice = null;
  const orderStatus = plan.amount === 0 ? "awaiting-integration" : "pending-payment";
  if (plan.amount > 0) {
    const subTotal = Math.round(chargeAmount * 100) / 100;
    const vat = Math.round(subTotal * VAT_RATE) / 100;
    const invoiceId = new ObjectId();
    const invoiceNumber = `INV-${reference}`;
    invoice = {
      _id: invoiceId,
      userId: clientObjectId,
      clusterId: clusterObjectId,
      number: invoiceNumber,
      status: "unpaid",
      currency: chargeCurrency,
      items: [{ description: `${product.name} - ${plan.name}`, amount: subTotal, currency: chargeCurrency }],
      subTotal,
      vatRate: VAT_RATE,
      vat,
      total: Math.round((subTotal + vat) * 100) / 100,
      ...(exchangeRateSnapshot ? {
        sourceAmount: plan.amount,
        sourceCurrency: plan.currency,
        equivalentAmount: Math.round(((subTotal + vat) / exchangeRateSnapshot.rate) * 100) / 100,
        equivalentCurrency: "USD",
        exchangeRate: exchangeRateSnapshot.rate,
        exchangeRateSource: exchangeRateSnapshot.source,
        exchangeRateAsOf: new Date(exchangeRateSnapshot.asOf),
      } : {}),
      billingPlan: plan.billingCycle === "one-time" ? undefined : plan.billingCycle,
      billingMonths: months || 1,
      annualPeriodTotal: months > 1,
      nonRecurring: plan.billingCycle === "one-time",
      productOrderId: orderId,
      invoiceDate: now,
      dueDate: new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000),
      createdAt: now,
      updatedAt: now,
    };
  }
  const order = {
    _id: orderId,
    reference,
    activeKey,
    developerId: req.user._id,
    clientId: clientObjectId,
    clientName: client.name || "PClouds customer",
    productId: product.id,
    productSnapshot: { name: product.name, provider: product.provider, integrationMode: product.integrationMode },
    pricingPlan: {
      id: plan.id || plan.name,
      name: plan.name,
      amount: chargeAmount,
      currency: chargeCurrency,
      billingCycle: plan.billingCycle,
      ...(exchangeRateSnapshot ? {
        sourceAmount: plan.amount,
        sourceCurrency: plan.currency,
        exchangeRate: exchangeRateSnapshot.rate,
        exchangeRateSource: exchangeRateSnapshot.source,
        exchangeRateAsOf: exchangeRateSnapshot.asOf,
      } : {}),
    },
    amount: chargeAmount,
    currency: chargeCurrency,
    ...(exchangeRateSnapshot ? {
      sourceAmount: plan.amount,
      sourceCurrency: plan.currency,
      exchangeRate: exchangeRateSnapshot.rate,
      exchangeRateSource: exchangeRateSnapshot.source,
      exchangeRateAsOf: exchangeRateSnapshot.asOf,
    } : {}),
    ...(invoice ? { invoiceId: invoice._id } : {}),
    ...(serviceId ? { serviceId: new ObjectId(serviceId) } : {}),
    ...(applicationId ? { applicationId: new ObjectId(applicationId) } : {}),
    clusterId: clusterObjectId,
    clusterName: cluster.name,
    paymentStatus: plan.amount === 0 ? "not-required" : "pending",
    connectionStatus: product.integrationMode === "manual" ? "manual-fulfillment-pending" : "not-connected",
    status: orderStatus,
    createdAt: now,
    updatedAt: now,
  };
  const session = getMongoClient().startSession();
  try {
    await session.withTransaction(async () => {
      await db.collection("productOrders").insertOne(order, { session });
      if (invoice) await db.collection("invoices").insertOne(invoice, { session });
      await db.collection("clusterAuditLogs").insertOne({
        clusterId: clusterObjectId,
        actorId: req.user._id,
        action: "product.order_created",
        changes: { orderId, productId: product.id, reference },
        createdAt: now,
      }, { session });
    });
  } catch (cause) {
    if (cause?.code === 11000) return res.status(409).json({ error: "An active order for this product and target already exists" });
    throw cause;
  } finally {
    await session.endSession();
  }
  res.status(201).json({ order: publicProductOrder(order, true), invoice: invoice ? { _id: invoice._id, number: invoice.number, total: invoice.total, currency: invoice.currency, status: invoice.status } : null });
});

router.post("/developer/resource-orders/:orderId/cancel", async (req, res) => {
  if (!ObjectId.isValid(req.params.orderId)) return res.status(400).json({ error: "Invalid order ID" });
  const db = getDb();
  const order = await db.collection("productOrders").findOne({ _id: new ObjectId(req.params.orderId), developerId: req.user._id });
  if (!order) return res.status(404).json({ error: "Order not found" });
  const relation = await getActiveAccess(req, String(order.clientId));
  if (!relation || relation.permissions?.manageSubscriptions !== true || relation.permissions?.viewBilling !== true) {
    return res.status(403).json({ error: "Approved subscription management and billing permissions are required" });
  }
  const cancellableStatuses = order.paymentStatus === "not-required"
    ? ["awaiting-integration", "connection-failed"]
    : ["pending-payment"];
  if (!cancellableStatuses.includes(order.status)) {
    return res.status(409).json({ error: "Only unpaid orders can be cancelled; paid orders require the refund process" });
  }
  const now = new Date();
  const session = getMongoClient().startSession();
  let cancelled = false;
  try {
    await session.withTransaction(async () => {
      const updated = await db.collection("productOrders").updateOne(
        { _id: order._id, status: { $in: cancellableStatuses } },
        { $set: { status: "cancelled", paymentStatus: "cancelled", updatedAt: now }, $unset: { activeKey: "" } },
        { session },
      );
      if (updated.modifiedCount !== 1) return;
      cancelled = true;
      if (order.invoiceId) {
        await db.collection("invoices").updateOne(
          { _id: order.invoiceId, status: { $ne: "paid" } },
          { $set: { status: "cancelled", updatedAt: now } },
          { session },
        );
      }
      await db.collection("clusterAuditLogs").insertOne({
        clusterId: order.clusterId,
        actorId: req.user._id,
        action: "product.order_cancelled",
        changes: { orderId: order._id, reference: order.reference },
        createdAt: now,
      }, { session });
    });
  } finally {
    await session.endSession();
  }
  if (!cancelled) return res.status(409).json({ error: "Order status changed while cancelling" });
  res.json({ ok: true, invoiceHistoryPreserved: true });
});

router.get("/developer/resource-orders", async (req, res) => {
  const orders = await getDb().collection("productOrders")
    .find({ developerId: req.user._id })
    .sort({ createdAt: -1 })
    .limit(100)
    .toArray();
  res.json({ orders: orders.map((order) => publicProductOrder(order, true)) });
});

router.get("/developer/connected-resources", async (req, res) => {
  const orders = await getDb().collection("productOrders")
    .find({ developerId: req.user._id, connectionStatus: { $in: ["mock-connected", "connected"] } })
    .sort({ connectedAt: -1 })
    .limit(100)
    .toArray();
  res.json({ resources: orders.map((order) => publicProductOrder(order, true)) });
});

router.get("/developer/clients/:clientId/resource-orders", async (req, res) => {
  const relation = await getActiveAccess(req, req.params.clientId, "viewResources");
  if (!relation) return res.status(403).json({ error: "Approved view resources permission is required" });
  const orders = await getDb().collection("productOrders")
    .find({ clientId: new ObjectId(req.params.clientId) })
    .sort({ createdAt: -1 })
    .limit(100)
    .toArray();
  res.json({ orders: orders.map((order) => publicProductOrder(order, relation.permissions?.viewBilling === true)) });
});

router.get("/developer/admin/product-orders", requireCatalogAdmin, async (req, res) => {
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(100, Math.max(1, Number.parseInt(req.query.pageSize, 10) || 50));
  const orders = await getDb().collection("productOrders")
    .find({})
    .sort({ createdAt: -1 })
    .skip((page - 1) * pageSize)
    .limit(pageSize)
    .toArray();
  res.json({ orders: orders.map((order) => publicProductOrder(order, true)), page, pageSize });
});

router.post("/developer/admin/product-orders/:orderId/fulfill", requireCatalogAdmin, async (req, res) => {
  if (!ObjectId.isValid(req.params.orderId)) return res.status(400).json({ error: "Invalid order ID" });
  const { note } = req.body || {};
  if (note !== undefined && (typeof note !== "string" || note.trim().length > 1000)) {
    return res.status(400).json({ error: "Fulfillment note must be under 1000 characters" });
  }
  const db = getDb();
  const orderId = new ObjectId(req.params.orderId);
  const order = await db.collection("productOrders").findOne({
    _id: orderId,
    status: "awaiting-integration",
    paymentStatus: "paid",
    "productSnapshot.integrationMode": "manual",
  });
  if (!order) return res.status(409).json({ error: "Only paid manual-fulfillment orders can be marked fulfilled" });
  const now = new Date();
  const session = getMongoClient().startSession();
  let fulfilled = false;
  try {
    await session.withTransaction(async () => {
      const updated = await db.collection("productOrders").updateOne(
        { _id: orderId, status: "awaiting-integration", paymentStatus: "paid", "productSnapshot.integrationMode": "manual" },
        { $set: { status: "manual-fulfilled", connectionStatus: "manual-fulfilled", fulfilledAt: now, fulfilledBy: req.user._id, ...(note?.trim() ? { fulfillmentNote: note.trim() } : {}), updatedAt: now } },
        { session },
      );
      if (updated.modifiedCount !== 1) return;
      fulfilled = true;
      await db.collection("clusterAuditLogs").insertOne({
        clusterId: order.clusterId,
        actorId: req.user._id,
        action: "product.manual_fulfilled",
        changes: { orderId, reference: order.reference },
        createdAt: now,
      }, { session });
    });
  } finally {
    await session.endSession();
  }
  if (!fulfilled) return res.status(409).json({ error: "Order status changed while recording manual fulfillment" });
  res.json({ ok: true, status: "manual-fulfilled" });
});

const connectProductOrderHandler = async (req, res) => {
  if (!ObjectId.isValid(req.params.orderId)) return res.status(400).json({ error: "Invalid order ID" });
  const intToken = req.body?.intToken;
  if (typeof intToken !== "string" || intToken.length > 200) return res.status(400).json({ error: "An integration token is required" });
  const db = getDb();
  const isClientOwner = req.user.accountType !== "developer";
  const order = await db.collection("productOrders").findOne({
    _id: new ObjectId(req.params.orderId),
    ...(isClientOwner ? { clientId: req.user._id } : { developerId: req.user._id }),
  });
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (!["awaiting-integration", "connection-failed"].includes(order.status)) return res.status(409).json({ error: "Order must be paid or free and awaiting integration before connecting" });
  const product = await db.collection("developerCatalog").findOne({ id: order.productId, published: true });
  if (!product) return res.status(404).json({ error: "Published product configuration is unavailable" });
  if (!isClientOwner) {
    const relation = await getActiveAccess(req, String(order.clientId));
    if (!relation || relation.permissions?.manageResources !== true || relation.permissions?.manageIntegrations !== true) {
      return res.status(403).json({ error: "Approved resource and integration management permissions are required" });
    }
  }
  if (product.integrationMode !== "mock") return res.status(501).json({ error: "This product integration adapter is not configured. Only the explicitly labelled mock adapter is available." });
  const adapter = getProductAdapter(product.integrationMode);
  if (!adapter) return res.status(501).json({ error: "No integration adapter is registered for this product mode" });
  const validation = await adapter.validate({ token: intToken, product });
  const now = new Date();
  if (!validation.valid) {
    const failed = await db.collection("productOrders").updateOne(
      { _id: order._id, status: { $in: ["awaiting-integration", "connection-failed"] } },
      { $set: { status: "connection-failed", connectionStatus: "failed", updatedAt: now } },
    );
    if (failed.modifiedCount !== 1) return res.status(409).json({ error: "Order status changed while validating the mock token" });
    await db.collection("productConnectionEvents").insertOne({
      orderId: order._id,
      actorId: req.user._id,
      clientId: order.clientId,
      event: "mock.connection_failed",
      createdAt: now,
    });
    return res.status(400).json({ error: "Mock adapter rejected the sandbox token. No credential was stored." });
  }

  const cluster = await db.collection("clusters").findOne({
    _id: order.clusterId,
    ownerId: order.clientId,
    deletedAt: { $exists: false },
  }, { projection: { _id: 1, region: 1 } });
  if (!cluster) return res.status(404).json({ error: "Client cluster is no longer available" });
  const resourceKey = `product-order-${String(order._id)}`;
  const resource = {
    clusterId: order.clusterId,
    ownerId: order.clientId,
    type: "external",
    name: order.productSnapshot.name,
    provider: order.productSnapshot.provider,
    status: "mock-connected",
    connectionStatus: "mock-connected",
    integrationMode: "mock",
    productId: order.productId,
    productNameSnapshot: order.productSnapshot.name,
    clientId: order.clientId,
    orderId: order._id,
    ...(order.invoiceId ? { invoiceId: order.invoiceId } : {}),
    ...(order.serviceId ? { serviceId: order.serviceId } : {}),
    ...(order.applicationId ? { applicationId: order.applicationId } : {}),
    pricingPlan: order.pricingPlan,
    price: {
      amount: order.amount,
      currency: order.currency,
      billingCycle: order.pricingPlan.billingCycle,
      ...(order.sourceAmount !== undefined ? {
        sourceAmount: order.sourceAmount,
        sourceCurrency: order.sourceCurrency,
        exchangeRate: order.exchangeRate,
        exchangeRateSource: order.exchangeRateSource,
        exchangeRateAsOf: new Date(order.exchangeRateAsOf),
      } : {}),
    },
    monthlyCostUSD: order.sourceCurrency === "USD" && PLAN_MONTHS[order.pricingPlan.billingCycle] > 0
      ? order.sourceAmount / PLAN_MONTHS[order.pricingPlan.billingCycle]
      : order.currency === "USD" && PLAN_MONTHS[order.pricingPlan.billingCycle] > 0
        ? order.amount / PLAN_MONTHS[order.pricingPlan.billingCycle]
      : 0,
    connectedAt: now,
    assignedBy: req.user._id,
    externalKey: resourceKey,
    createdAt: now,
    updatedAt: now,
    region: cluster.region,
  };
  const session = getMongoClient().startSession();
  let duplicateConnection = false;
  try {
    await session.withTransaction(async () => {
      const claim = await db.collection("productOrders").updateOne(
        { _id: order._id, status: { $in: ["awaiting-integration", "connection-failed"] } },
        { $set: { status: "connecting", updatedAt: now } },
        { session },
      );
      if (claim.modifiedCount !== 1) {
        duplicateConnection = true;
        return;
      }
      const { createdAt: resourceCreatedAt, ...resourceUpdates } = resource;
      const resourceUpsert = await db.collection("clusterResources").updateOne(
        { clusterId: order.clusterId, externalKey: resourceKey },
        { $set: resourceUpdates, $setOnInsert: { createdAt: resourceCreatedAt } },
        { upsert: true, session },
      );
      await db.collection("productConnections").updateOne(
        { orderId: order._id },
        { $set: { orderId: order._id, productId: order.productId, clientId: order.clientId, clusterId: order.clusterId, status: "mock-connected", integrationMode: "mock", connectedAt: now, updatedAt: now }, $setOnInsert: { createdAt: now } },
        { upsert: true, session },
      );
      await db.collection("productOrders").updateOne(
        { _id: order._id, status: "connecting" },
        { $set: { status: "mock-connected", connectionStatus: "mock-connected", connectedAt: now, updatedAt: now } },
        { session },
      );
      await db.collection("productConnectionEvents").insertOne({
        orderId: order._id,
        actorId: req.user._id,
        clientId: order.clientId,
        event: "mock.connection_succeeded",
        createdAt: now,
      }, { session });
      await db.collection("clusterAuditLogs").insertOne({
        clusterId: order.clusterId,
        actorId: req.user._id,
        action: "product.mock_connected",
        changes: { orderId: order._id, resourceKey },
        createdAt: now,
      }, { session });
      if (resourceUpsert.upsertedCount === 1) {
        await db.collection("clusters").updateOne(
          { _id: order.clusterId, ownerId: order.clientId },
          { $inc: { resourceCount: 1 }, $set: { updatedAt: now } },
          { session },
        );
      }
    });
  } finally {
    await session.endSession();
  }
  if (duplicateConnection) return res.status(409).json({ error: "Order is already connecting or connected" });
  res.json({ status: "mock-connected", message: "Mock connection created. No third-party provider service was provisioned." });
};

router.post("/developer/resource-orders/:orderId/connect", connectProductOrderHandler);
router.post("/developer/client/resource-orders/:orderId/connect", connectProductOrderHandler);

router.post("/developer/resource-orders/:orderId/disconnect", async (req, res) => {
  if (!ObjectId.isValid(req.params.orderId)) return res.status(400).json({ error: "Invalid order ID" });
  const order = await getDb().collection("productOrders").findOne({ _id: new ObjectId(req.params.orderId), developerId: req.user._id });
  if (!order) return res.status(404).json({ error: "Order not found" });
  if (!["mock-connected", "connected"].includes(order.connectionStatus)) return res.status(409).json({ error: "Only an active product connection can be disconnected" });
  const relation = await getActiveAccess(req, String(order.clientId));
  if (!relation || relation.permissions?.manageResources !== true || relation.permissions?.manageIntegrations !== true) {
    return res.status(403).json({ error: "Approved resource and integration management permissions are required" });
  }
  const now = new Date();
  const resourceKey = `product-order-${String(order._id)}`;
  const db = getDb();
  const session = getMongoClient().startSession();
  let disconnected = false;
  try {
    await session.withTransaction(async () => {
      const updated = await db.collection("productOrders").updateOne(
        { _id: order._id, connectionStatus: { $in: ["mock-connected", "connected"] } },
        { $set: { status: "awaiting-integration", connectionStatus: "disconnected", updatedAt: now } },
        { session },
      );
      if (updated.modifiedCount !== 1) return;
      disconnected = true;
      await db.collection("clusterResources").updateOne(
        { clusterId: order.clusterId, externalKey: resourceKey },
        { $set: { status: "disconnected", connectionStatus: "disconnected", updatedAt: now } },
        { session },
      );
      await db.collection("productConnections").updateOne(
        { orderId: order._id },
        { $set: { status: "disconnected", disconnectedAt: now, updatedAt: now } },
        { session },
      );
      await db.collection("productConnectionEvents").insertOne({ orderId: order._id, actorId: req.user._id, clientId: order.clientId, event: "connection.disconnected", createdAt: now }, { session });
      await db.collection("clusterAuditLogs").insertOne({ clusterId: order.clusterId, actorId: req.user._id, action: "product.disconnected", changes: { orderId: order._id }, createdAt: now }, { session });
    });
  } finally {
    await session.endSession();
  }
  if (!disconnected) return res.status(409).json({ error: "Connection status changed while disconnecting" });
  res.json({ ok: true, invoiceHistoryPreserved: true });
});

router.get("/developer/resource-orders/:orderId", async (req, res) => {
  if (!ObjectId.isValid(req.params.orderId)) return res.status(400).json({ error: "Invalid order ID" });
  const order = await getDb().collection("productOrders").findOne({ _id: new ObjectId(req.params.orderId), developerId: req.user._id });
  if (!order) return res.status(404).json({ error: "Order not found" });
  const [invoice, events] = await Promise.all([
    order.invoiceId ? getDb().collection("invoices").findOne({ _id: order.invoiceId }, { projection: { status: 1, number: 1, total: 1, currency: 1, invoiceDate: 1, dueDate: 1, paidAt: 1 } }) : null,
    getDb().collection("productConnectionEvents").find({ orderId: order._id }).sort({ createdAt: -1 }).limit(50).toArray(),
  ]);
  res.json({ order: publicProductOrder(order, true), invoice, events });
});

router.get("/developer/applications", async (req, res) => {
  const applications = await getDb().collection("applications").find({ ownerId: req.user._id }).sort({ updatedAt: -1 }).toArray();
  res.json({ applications: applications.map(applicationForResponse) });
});

router.get("/developer/applications/:applicationId", async (req, res) => {
  if (!ObjectId.isValid(req.params.applicationId)) return res.status(400).json({ error: "Invalid application ID" });
  const application = await getDb().collection("applications").findOne({
    _id: new ObjectId(req.params.applicationId),
    ownerId: req.user._id,
  });
  if (!application) return res.status(404).json({ error: "Application not found" });
  res.json({ application: applicationForResponse(application) });
});

router.post("/developer/applications", async (req, res) => {
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  if (!name) return res.status(400).json({ error: "Application name is required" });
  const now = new Date();
  const application = {
    ownerId: req.user._id,
    name,
    repository: typeof req.body.repository === "string" ? req.body.repository.trim() : "",
    branch: typeof req.body.branch === "string" ? req.body.branch : "main",
    provider: typeof req.body.provider === "string" ? req.body.provider : "pclouds",
    autoDeploy: false,
    status: "not-deployed",
    createdAt: now,
    updatedAt: now,
  };
  const result = await getDb().collection("applications").insertOne(application);
  res.status(201).json({ application: { ...application, _id: result.insertedId } });
});

router.patch("/developer/applications/:applicationId", async (req, res) => {
  if (!ObjectId.isValid(req.params.applicationId)) return res.status(400).json({ error: "Invalid application ID" });
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some((key) => !APPLICATION_FIELDS.has(key))) {
    return res.status(400).json({ error: "Application update contains unsupported fields" });
  }
  const updates = {};
  for (const field of ["name", "repository", "branch", "provider", "framework", "rootDirectory", "buildCommand", "startCommand", "region", "productionDomain"]) {
    if (body[field] === undefined) continue;
    if (typeof body[field] !== "string" || body[field].length > 500) return res.status(400).json({ error: `Invalid ${field}` });
    updates[field] = body[field].trim();
  }
  if (updates.name !== undefined && !updates.name) return res.status(400).json({ error: "Application name is required" });
  if (body.autoDeploy !== undefined) {
    if (typeof body.autoDeploy !== "boolean") return res.status(400).json({ error: "autoDeploy must be a boolean" });
    if (body.autoDeploy) return res.status(409).json({ error: "Automatic deployments require a connected deployment provider" });
    updates.autoDeploy = false;
  }
  if (body.previewEnvironments !== undefined) {
    if (!Array.isArray(body.previewEnvironments) || body.previewEnvironments.length > 10 ||
        body.previewEnvironments.some((value) => typeof value !== "string" || value.length > 64)) {
      return res.status(400).json({ error: "previewEnvironments must be a list of at most 10 short names" });
    }
    updates.previewEnvironments = body.previewEnvironments.map((value) => value.trim());
  }
  if (body.clusterId !== undefined) {
    if (body.clusterId === null || body.clusterId === "") {
      updates.clusterId = null;
    } else {
      if (!ObjectId.isValid(body.clusterId)) return res.status(400).json({ error: "Invalid cluster ID" });
      const cluster = await getDb().collection("clusters").findOne({
        _id: new ObjectId(body.clusterId),
        ownerId: req.user._id,
        deletedAt: { $exists: false },
      }, { projection: { _id: 1 } });
      if (!cluster) return res.status(404).json({ error: "Owned cluster not found" });
      updates.clusterId = cluster._id;
    }
  }
  if (!Object.keys(updates).length) return res.status(400).json({ error: "No supported application fields provided" });
  updates.updatedAt = new Date();
  const result = await getDb().collection("applications").findOneAndUpdate(
    { _id: new ObjectId(req.params.applicationId), ownerId: req.user._id },
    { $set: updates },
    { returnDocument: "after" },
  );
  if (!result) return res.status(404).json({ error: "Application not found" });
  res.json({ application: applicationForResponse(result) });
});

router.get("/developer/applications/:applicationId/environment-variables", async (req, res) => {
  if (!ObjectId.isValid(req.params.applicationId)) return res.status(400).json({ error: "Invalid application ID" });
  const db = getDb();
  const application = await db.collection("applications").findOne({
    _id: new ObjectId(req.params.applicationId),
    ownerId: req.user._id,
  }, { projection: { _id: 1 } });
  if (!application) return res.status(404).json({ error: "Application not found" });
  const variables = await db.collection("applicationEnvironmentVariables").find({
    ownerId: req.user._id,
    applicationId: application._id,
  }, { projection: { name: 1, isSecret: 1, value: 1, updatedAt: 1 } }).sort({ name: 1 }).toArray();
  res.json({
    encryptionConfigured: Boolean(encryptEnvironmentValue("probe")),
    variables: variables.map((variable) => ({
      name: variable.name,
      isSecret: variable.isSecret,
      value: variable.isSecret ? null : variable.value,
      masked: variable.isSecret ? "••••••••" : undefined,
      updatedAt: variable.updatedAt,
    })),
  });
});

router.put("/developer/applications/:applicationId/environment-variables", async (req, res) => {
  if (!ObjectId.isValid(req.params.applicationId)) return res.status(400).json({ error: "Invalid application ID" });
  const { name, value, isSecret = true } = req.body || {};
  if (typeof name !== "string" || !ENV_NAME_RE.test(name)) return res.status(400).json({ error: "Use a valid environment variable name" });
  if (typeof value !== "string" || value.length > 20_000) return res.status(400).json({ error: "Environment value must be a string under 20KB" });
  if (typeof isSecret !== "boolean") return res.status(400).json({ error: "isSecret must be a boolean" });
  const db = getDb();
  const application = await db.collection("applications").findOne({
    _id: new ObjectId(req.params.applicationId),
    ownerId: req.user._id,
  }, { projection: { _id: 1 } });
  if (!application) return res.status(404).json({ error: "Application not found" });
  const encrypted = isSecret ? encryptEnvironmentValue(value) : null;
  if (isSecret && !encrypted) {
    return res.status(503).json({ error: "Secret storage is unavailable. Configure DEVELOPER_SECRET_ENCRYPTION_KEY as a base64-encoded 32-byte key." });
  }
  const now = new Date();
  const setFields = {
    isSecret,
    updatedAt: now,
    ...(isSecret ? { encryptedValue: encrypted } : { value }),
  };
  const unsetFields = isSecret ? { value: "" } : { encryptedValue: "" };
  await db.collection("applicationEnvironmentVariables").updateOne(
    { ownerId: req.user._id, applicationId: application._id, name },
    {
      $set: setFields,
      $unset: unsetFields,
      $setOnInsert: { createdAt: now },
    },
    { upsert: true },
  );
  res.status(201).json({ variable: { name, isSecret, value: isSecret ? undefined : value, masked: isSecret ? "••••••••" : undefined, updatedAt: now } });
});

router.delete("/developer/applications/:applicationId/environment-variables/:name", async (req, res) => {
  if (!ObjectId.isValid(req.params.applicationId)) return res.status(400).json({ error: "Invalid application ID" });
  if (!ENV_NAME_RE.test(req.params.name)) return res.status(400).json({ error: "Invalid environment variable name" });
  const db = getDb();
  const application = await db.collection("applications").findOne({
    _id: new ObjectId(req.params.applicationId),
    ownerId: req.user._id,
  }, { projection: { _id: 1 } });
  if (!application) return res.status(404).json({ error: "Application not found" });
  const result = await db.collection("applicationEnvironmentVariables").deleteOne({
    ownerId: req.user._id,
    applicationId: application._id,
    name: req.params.name,
  });
  if (!result.deletedCount) return res.status(404).json({ error: "Environment variable not found" });
  res.json({ ok: true });
});

router.get("/developer/deployments", async (req, res) => {
  const deployments = await getDb().collection("deployments").find({ ownerId: req.user._id }).sort({ createdAt: -1 }).limit(100).toArray();
  res.json({ deployments });
});

router.post("/developer/deployments", async (req, res) => {
  return res.status(503).json({
    error: "No deployment provider adapter is installed. Deployments cannot be queued until a provider is connected.",
  });
});

router.post("/developer/github/connect", async (req, res) => {
  if (!githubConfigured()) {
    return res.status(503).json({
      error: "GitHub connection requires GITHUB_DEVELOPER_CLIENT_ID, GITHUB_DEVELOPER_CLIENT_SECRET, GITHUB_DEVELOPER_CALLBACK_URL, and DEVELOPER_SECRET_ENCRYPTION_KEY.",
    });
  }
  let callbackUrl;
  try {
    callbackUrl = new URL(process.env.GITHUB_DEVELOPER_CALLBACK_URL);
  } catch {
    return res.status(503).json({ error: "GITHUB_DEVELOPER_CALLBACK_URL must be an absolute URL" });
  }
  if (callbackUrl.protocol !== "https:" &&
      !(callbackUrl.protocol === "http:" && ["localhost", "127.0.0.1"].includes(callbackUrl.hostname))) {
    return res.status(503).json({ error: "GitHub developer callback must use HTTPS outside localhost" });
  }
  const state = randomBytes(32).toString("base64url");
  await getDb().collection("developerOAuthStates").insertOne({
    stateHash: githubStateHash(state),
    userId: req.user._id,
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
  });
  const authorizationUrl = new URL("https://github.com/login/oauth/authorize");
  authorizationUrl.searchParams.set("client_id", process.env.GITHUB_DEVELOPER_CLIENT_ID);
  authorizationUrl.searchParams.set("redirect_uri", process.env.GITHUB_DEVELOPER_CALLBACK_URL);
  authorizationUrl.searchParams.set("scope", "read:user repo");
  authorizationUrl.searchParams.set("state", state);
  res.json({ authorizationUrl: authorizationUrl.toString() });
});

async function getGithubToken(ownerId) {
  const integration = await getDb().collection("integrations").findOne({
    ownerId,
    provider: "github",
    kind: "github-oauth",
    status: "connected",
  });
  if (!integration) return { error: "GitHub account is not connected", status: 409 };
  const token = decryptEnvironmentValue(integration.tokenEncrypted);
  if (!token) return { error: "GitHub credential decryption is unavailable. Check DEVELOPER_SECRET_ENCRYPTION_KEY.", status: 503 };
  return { token, integration };
}

async function githubApiRequest(token, path) {
  const response = await fetch(`https://api.github.com${path}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "PClouds-Developer-Workspace",
    },
    signal: AbortSignal.timeout(12_000),
  });
  if (response.status === 401) return { error: "GitHub authorization has expired. Reconnect your account.", status: 409 };
  if (response.status === 403 || response.status === 429) return { error: "GitHub API rate limit or permission restriction reached", status: 429 };
  if (!response.ok) return { error: `GitHub API request failed (${response.status})`, status: 502 };
  return { data: await response.json() };
}

router.get("/developer/github/repositories", async (req, res) => {
  const page = Number(req.query.page || 1);
  if (!Number.isInteger(page) || page < 1 || page > 10) return res.status(400).json({ error: "Page must be between 1 and 10" });
  const connection = await getGithubToken(req.user._id);
  if (connection.error) return res.status(connection.status).json({ error: connection.error });
  const result = await githubApiRequest(connection.token, `/user/repos?sort=updated&per_page=100&page=${page}&affiliation=owner,collaborator,organization_member`);
  if (result.error) return res.status(result.status).json({ error: result.error });
  const repositories = Array.isArray(result.data) ? result.data.map((repository) => ({
    id: repository.id,
    name: repository.name,
    fullName: repository.full_name,
    private: repository.private,
    description: repository.description,
    defaultBranch: repository.default_branch,
    url: repository.html_url,
    updatedAt: repository.updated_at,
    permissions: repository.permissions ? {
      admin: repository.permissions.admin === true,
      push: repository.permissions.push === true,
      pull: repository.permissions.pull === true,
    } : undefined,
  })) : [];
  res.json({ repositories, page, hasMore: repositories.length === 100 });
});

router.get("/developer/github/repositories/:repositoryId/branches", async (req, res) => {
  if (!/^\d{1,20}$/.test(req.params.repositoryId)) return res.status(400).json({ error: "Invalid repository ID" });
  const connection = await getGithubToken(req.user._id);
  if (connection.error) return res.status(connection.status).json({ error: connection.error });
  const result = await githubApiRequest(connection.token, `/repositories/${req.params.repositoryId}/branches?per_page=100`);
  if (result.error) return res.status(result.status).json({ error: result.error });
  res.json({ branches: Array.isArray(result.data) ? result.data.map((branch) => ({ name: branch.name, protected: branch.protected === true, commitSha: branch.commit?.sha })) : [] });
});

router.get("/developer/github/repositories/:repositoryId/commits", async (req, res) => {
  if (!/^\d{1,20}$/.test(req.params.repositoryId)) return res.status(400).json({ error: "Invalid repository ID" });
  const connection = await getGithubToken(req.user._id);
  if (connection.error) return res.status(connection.status).json({ error: connection.error });
  const result = await githubApiRequest(connection.token, `/repositories/${req.params.repositoryId}/commits?per_page=20`);
  if (result.error) return res.status(result.status).json({ error: result.error });
  res.json({ commits: Array.isArray(result.data) ? result.data.map((commit) => ({ sha: commit.sha, message: commit.commit?.message, author: commit.commit?.author?.name, date: commit.commit?.author?.date, url: commit.html_url })) : [] });
});

router.post("/developer/github/disconnect", async (req, res) => {
  const db = getDb();
  const integration = await db.collection("integrations").findOne({
    ownerId: req.user._id,
    provider: "github",
    kind: "github-oauth",
    status: "connected",
  });
  if (!integration) return res.status(404).json({ error: "GitHub account is not connected" });
  const token = decryptEnvironmentValue(integration.tokenEncrypted);
  if (token && process.env.GITHUB_CLIENT_ID && process.env.GITHUB_CLIENT_SECRET) {
    const credentials = Buffer.from(`${process.env.GITHUB_DEVELOPER_CLIENT_ID}:${process.env.GITHUB_DEVELOPER_CLIENT_SECRET}`).toString("base64");
    const response = await fetch(`https://api.github.com/applications/${encodeURIComponent(process.env.GITHUB_DEVELOPER_CLIENT_ID)}/grant`, {
      method: "DELETE",
      headers: {
        Authorization: `Basic ${credentials}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
        "User-Agent": "PClouds-Developer-Workspace",
      },
      body: JSON.stringify({ access_token: token }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok && response.status !== 404) {
      return res.status(502).json({ error: `GitHub token revocation failed (${response.status}); connection was not removed` });
    }
  }
  await db.collection("integrations").updateOne(
    { _id: integration._id, ownerId: req.user._id },
    { $set: { status: "disconnected", updatedAt: new Date() }, $unset: { tokenEncrypted: "" } },
  );
  res.json({ ok: true });
});

router.get("/developer/integrations", async (req, res) => {
  const db = getDb();
  const [integrations, apiKeys] = await Promise.all([
    db.collection("integrations").find({ ownerId: req.user._id }, {
      projection: { provider: 1, kind: 1, name: 1, status: 1, accountLogin: 1, connectedAt: 1, updatedAt: 1 },
    }).sort({ updatedAt: -1 }).toArray(),
    db.collection("apiKeys").find({ ownerId: req.user._id }, { projection: { keyHash: 0, secretHash: 0 } }).sort({ createdAt: -1 }).toArray(),
  ]);
  const github = integrations.find((integration) => integration.provider === "github" && integration.kind === "github-oauth");
  res.json({
    integrations,
    apiKeys: apiKeys.map((key) => ({
      _id: String(key._id),
      name: key.name,
      prefix: key.prefix,
      lastFour: key.lastFour,
      scopes: key.scopes,
      createdAt: key.createdAt,
      lastUsedAt: key.lastUsedAt,
      revokedAt: key.revokedAt,
    })),
    github: {
      configured: githubConfigured(),
      connected: github?.status === "connected",
      accountLogin: github?.accountLogin || null,
      connectedAt: github?.connectedAt || null,
    },
  });
});

async function createDeveloperApiKey(ownerId, name, scopes) {
  const secret = `pcl_dev_${randomBytes(32).toString("base64url")}`;
  const now = new Date();
  const keyRecord = {
    ownerId,
    name,
    tokenHash: apiKeyHash(secret),
    prefix: secret.slice(0, 15),
    lastFour: secret.slice(-4),
    scopes,
    createdAt: now,
  };
  const result = await getDb().collection("apiKeys").insertOne(keyRecord);
  return {
    id: String(result.insertedId),
    key: secret,
    name,
    prefix: keyRecord.prefix,
    lastFour: keyRecord.lastFour,
    scopes,
    createdAt: now,
  };
}

router.post("/developer/api-keys", async (req, res) => {
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  const scopes = req.body?.scopes;
  if (!name || name.length > 64) return res.status(400).json({ error: "API key name must be between 1 and 64 characters" });
  if (!Array.isArray(scopes) || scopes.length < 1 || scopes.length > API_KEY_SCOPES.size ||
      scopes.some((scope) => typeof scope !== "string" || !API_KEY_SCOPES.has(scope)) ||
      new Set(scopes).size !== scopes.length) {
    return res.status(400).json({ error: "Select one or more valid API key scopes" });
  }
  const apiKey = await createDeveloperApiKey(req.user._id, name, scopes);
  res.status(201).json({ apiKey, warning: "This key is shown once. Copy it now; PClouds cannot recover it later." });
});

router.post("/developer/api-keys/:keyId/rotate", async (req, res) => {
  if (!ObjectId.isValid(req.params.keyId)) return res.status(400).json({ error: "Invalid API key ID" });
  const db = getDb();
  const oldKey = await db.collection("apiKeys").findOne({
    _id: new ObjectId(req.params.keyId),
    ownerId: req.user._id,
    revokedAt: { $exists: false },
  });
  if (!oldKey) return res.status(404).json({ error: "Active API key not found" });
  const replacement = await createDeveloperApiKey(req.user._id, oldKey.name, oldKey.scopes);
  try {
    const revoked = await db.collection("apiKeys").updateOne(
      { _id: oldKey._id, ownerId: req.user._id, revokedAt: { $exists: false } },
      { $set: { revokedAt: new Date(), rotatedTo: new ObjectId(replacement.id) } },
    );
    if (!revoked.modifiedCount) {
      await db.collection("apiKeys").deleteOne({ _id: new ObjectId(replacement.id), ownerId: req.user._id });
      return res.status(409).json({ error: "API key was changed concurrently. Refresh and retry." });
    }
  } catch (error) {
    await db.collection("apiKeys").deleteOne({ _id: new ObjectId(replacement.id), ownerId: req.user._id });
    throw error;
  }
  res.json({ apiKey: replacement, warning: "This replacement key is shown once. Copy it now." });
});

router.delete("/developer/api-keys/:keyId", async (req, res) => {
  if (!ObjectId.isValid(req.params.keyId)) return res.status(400).json({ error: "Invalid API key ID" });
  const result = await getDb().collection("apiKeys").updateOne(
    { _id: new ObjectId(req.params.keyId), ownerId: req.user._id, revokedAt: { $exists: false } },
    { $set: { revokedAt: new Date() } },
  );
  if (!result.modifiedCount) return res.status(404).json({ error: "Active API key not found" });
  res.json({ ok: true });
});

router.get("/developer/clients/:clientId/activity", async (req, res) => {
  const relation = await getActiveAccess(req, req.params.clientId, "viewLogs");
  if (!relation) return res.status(403).json({ error: "Approved view logs permission is required" });
  const db = getDb();
  const clientClusters = await db.collection("clusters").find({ ownerId: new ObjectId(req.params.clientId), deletedAt: { $exists: false } }, { projection: { _id: 1 } }).toArray();
  const clusterIds = clientClusters.map((cluster) => cluster._id);
  const events = clusterIds.length ? await db.collection("clusterAuditLogs").find({ clusterId: { $in: clusterIds } }).sort({ createdAt: -1 }).limit(50).toArray() : [];
  res.json({ events });
});

router.get("/developer/clients/:clientId/monitoring", async (req, res) => {
  const relation = await getActiveAccess(req, req.params.clientId, "viewResources");
  if (!relation) return res.status(403).json({ error: "Approved view resources permission is required" });
  const clusters = await getDb().collection("clusters").find({
    ownerId: new ObjectId(req.params.clientId),
    deletedAt: { $exists: false },
  }, { projection: { name: 1, status: 1, health: 1, region: 1, updatedAt: 1 } }).sort({ updatedAt: -1 }).toArray();
  res.json({
    telemetryConfigured: clusters.some((cluster) => cluster.health?.telemetryAvailable === true),
    clusters: clusters.map((cluster) => ({
      id: String(cluster._id),
      name: cluster.name,
      region: cluster.region || null,
      status: cluster.status || "unknown",
      health: cluster.health || {
        status: "unavailable",
        telemetryAvailable: false,
        message: "No infrastructure telemetry provider is connected to this cluster.",
        lastChecked: null,
      },
      updatedAt: cluster.updatedAt,
    })),
  });
});

export default router;
