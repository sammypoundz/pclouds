import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDb, getMongoClient } from "../db.js";
import { authenticateUser } from "./auth.js";
import { isClusterAdmin } from "../clusterAccess.js";

const router = Router();
const REGIONS = new Set([
  "lagos",
  "nairobi",
  "accra",
  "london",
  "new-york",
  "sao-paulo",
  "singapore",
]);
const RESOURCE_TYPES = new Set([
  "server",
  "domain",
  "ssl",
  "scanner",
  "relay",
  "database",
  "external_service",
]);
const RESOURCE_STATUSES = new Set(["active", "pending", "suspended", "error"]);
const CLUSTER_STATUSES = new Set(["active", "healthy", "degraded", "critical", "pending"]);
const BILLING_STATUSES = new Set(["active", "past_due", "cancelled", "none"]);
const BILLING_PLANS = new Set(["monthly", "quarterly", "biannual", "annual"]);
const PRICE_CURRENCIES = new Set(["USD", "NGN"]);
const PRICE_BILLING_CYCLES = new Set(["monthly", "quarterly", "biannual", "annual", "one-time"]);

const clusterIdFrom = (value) => ObjectId.isValid(value) ? new ObjectId(value) : null;
const adminOnly = (req, res) =>
  isClusterAdmin(req.user)
    ? true
    : (res.status(403).json({ error: "Cluster management is restricted to the configured administrator." }), false);

function validBilling(billing) {
  if (!billing || typeof billing !== "object" || Array.isArray(billing)) return false;
  const keys = new Set(["status", "plan", "billingPeriodStart", "nextBillingDate"]);
  if (Object.keys(billing).some((key) => !keys.has(key))) return false;
  if (billing.status !== undefined && !BILLING_STATUSES.has(billing.status)) return false;
  if (billing.plan !== undefined && !BILLING_PLANS.has(billing.plan)) return false;
  for (const field of ["billingPeriodStart", "nextBillingDate"]) {
    if (billing[field] !== undefined && billing[field] !== null &&
      !Number.isFinite(Date.parse(billing[field]))) return false;
  }
  return true;
}

function normalizeBilling(billing) {
  return {
    ...billing,
    ...(billing.billingPeriodStart
      ? { billingPeriodStart: new Date(billing.billingPeriodStart) }
      : {}),
    ...(billing.nextBillingDate
      ? { nextBillingDate: new Date(billing.nextBillingDate) }
      : {}),
  };
}

function validPrice(price) {
  return Boolean(
    price &&
      typeof price === "object" &&
      !Array.isArray(price) &&
      typeof price.amount === "number" &&
      Number.isFinite(price.amount) &&
      price.amount >= 0 &&
      PRICE_CURRENCIES.has(price.currency) &&
      PRICE_BILLING_CYCLES.has(price.billingCycle),
  );
}

function validSpecifications(specifications) {
  return Boolean(
    specifications &&
      typeof specifications === "object" &&
      !Array.isArray(specifications) &&
      Object.keys(specifications).length <= 30 &&
      Object.values(specifications).every((value) =>
        ["string", "number", "boolean"].includes(typeof value) &&
        (typeof value !== "number" || Number.isFinite(value)),
      ),
  );
}

function resourceCosts(resources) {
  const annualCosts = {};
  let monthlyCostUSD = 0;
  for (const resource of resources) {
    if (validPrice(resource.price)) {
      if (resource.price.billingCycle === "annual") {
        const duration = resource.billingDurationYears || 1;
        annualCosts[resource.price.currency] =
          (annualCosts[resource.price.currency] || 0) + resource.price.amount / duration;
        if (resource.price.currency === "USD") {
          monthlyCostUSD += resource.price.amount / duration / 12;
        }
      } else if (resource.price.currency === "USD" && resource.price.billingCycle !== "one-time") {
        monthlyCostUSD += resource.monthlyCostUSD || 0;
      }
    } else {
      monthlyCostUSD += resource.monthlyCostUSD || 0;
    }
  }
  return { annualCosts, monthlyCostUSD };
}

async function updateClusterResourceSummary(db, clusterId, session, now = new Date()) {
  const resources = await db.collection("clusterResources")
    .find({ clusterId, deletedAt: { $exists: false } }, { session })
    .toArray();
  const costs = resourceCosts(resources);
  await db.collection("clusters").updateOne(
    { _id: clusterId, deletedAt: { $exists: false } },
    {
      $set: {
        resourceCount: resources.length,
        monthlyCostUSD: costs.monthlyCostUSD,
        annualCostByCurrency: costs.annualCosts,
        updatedAt: now,
      },
    },
    { session },
  );
}

async function writeClusterAudit(db, { actorId, clusterId, action, changes }, session) {
  await db.collection("clusterAuditLogs").insertOne({
    actorId,
    clusterId,
    action,
    changes,
    createdAt: new Date(),
  }, session ? { session } : undefined);
}

async function findAccessibleCluster(req, id) {
  const db = getDb();
  const clusterId = clusterIdFrom(id);
  if (!clusterId) return { error: "Invalid cluster id", status: 400 };
  const cluster = await db.collection("clusters").findOne({
    _id: clusterId,
    deletedAt: { $exists: false },
    ...(isClusterAdmin(req.user) ? {} : { ownerId: req.user._id }),
  });
  return cluster ? { cluster } : { error: "Cluster not found", status: 404 };
}

router.get("/clusters", authenticateUser, async (req, res) => {
  const admin = isClusterAdmin(req.user);
  const clusters = await getDb().collection("clusters")
    .find({
      deletedAt: { $exists: false },
      ...(admin ? {} : { ownerId: req.user._id }),
    })
    .sort({ updatedAt: -1 })
    .toArray();
  const clusterIds = clusters.map((cluster) => cluster._id);
  const resources = clusterIds.length
    ? await getDb().collection("clusterResources")
      .find({ clusterId: { $in: clusterIds }, deletedAt: { $exists: false } })
      .sort({ createdAt: -1 })
      .toArray()
    : [];
  res.json({ clusters, resources, canManage: admin });
});

router.get("/clusters/:id", authenticateUser, async (req, res) => {
  const result = await findAccessibleCluster(req, req.params.id);
  if (!result.cluster) return res.status(result.status).json({ error: result.error });
  const resources = await getDb().collection("clusterResources")
    .find({ clusterId: result.cluster._id, deletedAt: { $exists: false } })
    .sort({ createdAt: -1 })
    .toArray();
  res.json({ cluster: result.cluster, resources, canManage: isClusterAdmin(req.user) });
});

router.get("/clusters/:id/health", authenticateUser, async (req, res) => {
  const result = await findAccessibleCluster(req, req.params.id);
  if (!result.cluster) return res.status(result.status).json({ error: result.error });
  res.json({
    health: result.cluster.health || {
      status: "pending",
      telemetryAvailable: false,
      message: "No infrastructure telemetry provider is connected to this cluster.",
      lastChecked: null,
    },
  });
});

router.get("/clusters/:id/activity", authenticateUser, async (req, res) => {
  const result = await findAccessibleCluster(req, req.params.id);
  if (!result.cluster) return res.status(result.status).json({ error: result.error });
  const events = await getDb().collection("clusterAuditLogs")
    .find({ clusterId: result.cluster._id })
    .sort({ createdAt: -1 })
    .limit(50)
    .toArray();
  res.json({ events });
});

router.get("/clusters/:id/billing", authenticateUser, async (req, res) => {
  const result = await findAccessibleCluster(req, req.params.id);
  if (!result.cluster) return res.status(result.status).json({ error: result.error });
  const db = getDb();
  const [invoices, subscriptions] = await Promise.all([
    db.collection("invoices")
    .find({
      clusterId: result.cluster._id,
      userId: result.cluster.ownerId,
      supersededByInvoiceId: { $exists: false },
    })
    .sort({ invoiceDate: -1 })
    .toArray(),
    db.collection("clusterResources")
      .find({
        clusterId: result.cluster._id,
        deletedAt: { $exists: false },
        price: { $exists: true },
      })
      .sort({ createdAt: 1 })
      .toArray(),
  ]);
  const annualCosts = resourceCosts(subscriptions).annualCosts;
  const outstandingBalanceByCurrency = {};
  for (const invoice of invoices) {
    if (invoice.status === "paid" || invoice.status === "cancelled") continue;
    outstandingBalanceByCurrency[invoice.currency] =
      (outstandingBalanceByCurrency[invoice.currency] || 0) +
      Math.max(0, invoice.total - (invoice.paidAmount || 0));
  }
  const invoiceIds = invoices.map((invoice) => invoice._id);
  const transactions = invoiceIds.length
    ? await getDb().collection("transactions")
      .find({ invoiceId: { $in: invoiceIds }, userId: result.cluster.ownerId })
      .sort({ createdAt: -1 })
      .toArray()
    : [];
  res.json({
    billing: result.cluster.billing || { status: "none", plan: null },
    invoices,
    subscriptions,
    annualCosts,
    transactions,
    outstandingBalanceByCurrency,
  });
});

router.post("/clusters", authenticateUser, async (req, res) => {
  if (!adminOnly(req, res)) return;
  const {
    name,
    region,
    tags = [],
    billing,
    ownerId,
    category,
    description,
    environment,
    status = "pending",
    externalManaged = false,
  } = req.body || {};
  if (typeof name !== "string" || !name.trim() || name.trim().length > 100) {
    return res.status(400).json({ error: "Cluster name must be 1–100 characters." });
  }
  if (!REGIONS.has(region)) return res.status(400).json({ error: "Invalid cluster region." });
  if (!Array.isArray(tags) || tags.length > 20 ||
    tags.some((tag) => typeof tag !== "string" || tag.length > 40)) {
    return res.status(400).json({ error: "Invalid cluster tags." });
  }
  if (billing !== undefined && !validBilling(billing)) {
    return res.status(400).json({ error: "Invalid cluster billing configuration." });
  }
  if (ownerId !== undefined && !ObjectId.isValid(ownerId)) {
    return res.status(400).json({ error: "Invalid cluster owner id." });
  }
  if (category !== undefined && (typeof category !== "string" || category.trim().length > 120)) {
    return res.status(400).json({ error: "Invalid cluster category." });
  }
  if (description !== undefined && (typeof description !== "string" || description.length > 2000)) {
    return res.status(400).json({ error: "Invalid cluster description." });
  }
  if (environment !== undefined && (typeof environment !== "string" || environment.trim().length > 80)) {
    return res.status(400).json({ error: "Invalid cluster environment." });
  }
  if (!CLUSTER_STATUSES.has(status) || typeof externalManaged !== "boolean") {
    return res.status(400).json({ error: "Invalid cluster status or management mode." });
  }
  const db = getDb();
  const assignedOwnerId = ownerId ? new ObjectId(ownerId) : req.user._id;
  const assignedOwner = await db.collection("users").findOne(
    { _id: assignedOwnerId },
    { projection: { _id: 1 } },
  );
  if (!assignedOwner) return res.status(404).json({ error: "Cluster owner account not found." });
  const now = new Date();
  const cluster = {
    name: name.trim(),
    region,
    ownerId: assignedOwnerId,
    createdBy: req.user._id,
    status,
    resourceCount: 0,
    monthlyCostUSD: 0,
    tags: tags.map((tag) => tag.trim()).filter(Boolean),
    ...(category !== undefined ? { category: category.trim() } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(environment !== undefined ? { environment: environment.trim() } : {}),
    ...(externalManaged ? { externalManaged } : {}),
    ...(billing ? { billing: normalizeBilling(billing) } : {}),
    createdAt: now,
    updatedAt: now,
  };
  const result = await db.collection("clusters").insertOne(cluster);
  cluster._id = result.insertedId;
  await writeClusterAudit(db, {
    actorId: req.user._id,
    clusterId: result.insertedId,
    action: "cluster.created",
    changes: { name: cluster.name, region: cluster.region, ownerId: assignedOwnerId },
  });
  res.status(201).json({ cluster });
});

router.put("/clusters/:id", authenticateUser, async (req, res) => {
  if (!adminOnly(req, res)) return;
  const id = clusterIdFrom(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid cluster id." });
  const {
    name, region, tags, billing, status, category, description, environment, externalManaged,
  } = req.body || {};
  const update = {};
  if (name !== undefined) {
    if (typeof name !== "string" || !name.trim() || name.trim().length > 100) {
      return res.status(400).json({ error: "Cluster name must be 1–100 characters." });
    }
    update.name = name.trim();
  }
  if (region !== undefined) {
    if (!REGIONS.has(region)) return res.status(400).json({ error: "Invalid cluster region." });
    update.region = region;
  }
  if (tags !== undefined) {
    if (!Array.isArray(tags) || tags.length > 20 ||
      tags.some((tag) => typeof tag !== "string" || tag.length > 40)) {
      return res.status(400).json({ error: "Invalid cluster tags." });
    }
    update.tags = tags.map((tag) => tag.trim()).filter(Boolean);
  }
  if (billing !== undefined) {
    if (!validBilling(billing)) return res.status(400).json({ error: "Invalid cluster billing configuration." });
    update.billing = normalizeBilling(billing);
  }
  if (category !== undefined) {
    if (typeof category !== "string" || category.trim().length > 120) {
      return res.status(400).json({ error: "Invalid cluster category." });
    }
    update.category = category.trim();
  }
  if (description !== undefined) {
    if (typeof description !== "string" || description.length > 2000) {
      return res.status(400).json({ error: "Invalid cluster description." });
    }
    update.description = description;
  }
  if (environment !== undefined) {
    if (typeof environment !== "string" || environment.trim().length > 80) {
      return res.status(400).json({ error: "Invalid cluster environment." });
    }
    update.environment = environment.trim();
  }
  if (externalManaged !== undefined) {
    if (typeof externalManaged !== "boolean") {
      return res.status(400).json({ error: "Invalid cluster management mode." });
    }
    update.externalManaged = externalManaged;
  }
  if (status !== undefined) {
    if (!CLUSTER_STATUSES.has(status)) {
      return res.status(400).json({ error: "Invalid cluster status." });
    }
    update.status = status;
  }
  if (!Object.keys(update).length) return res.status(400).json({ error: "Nothing to update." });
  update.updatedAt = new Date();

  const db = getDb();
  const updated = await db.collection("clusters").findOneAndUpdate(
    { _id: id, deletedAt: { $exists: false } },
    { $set: update },
    { returnDocument: "after" },
  );
  if (!updated) return res.status(404).json({ error: "Cluster not found." });
  await writeClusterAudit(db, {
    actorId: req.user._id,
    clusterId: id,
    action: "cluster.updated",
    changes: update,
  });
  res.json({ cluster: updated });
});

router.delete("/clusters/:id", authenticateUser, async (req, res) => {
  if (!adminOnly(req, res)) return;
  const id = clusterIdFrom(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid cluster id." });
  const db = getDb();
  const now = new Date();
  const deleted = await db.collection("clusters").updateOne(
    { _id: id, deletedAt: { $exists: false } },
    { $set: { deletedAt: now, updatedAt: now, status: "deleted" } },
  );
  if (!deleted.matchedCount) return res.status(404).json({ error: "Cluster not found." });
  await db.collection("clusterResources").updateMany(
    { clusterId: id, deletedAt: { $exists: false } },
    { $set: { deletedAt: now, updatedAt: now } },
  );
  await writeClusterAudit(db, {
    actorId: req.user._id,
    clusterId: id,
    action: "cluster.deleted",
    changes: {},
  });
  res.json({ ok: true });
});

router.post("/clusters/:id/resources", authenticateUser, async (req, res) => {
  if (!adminOnly(req, res)) return;
  const id = clusterIdFrom(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid cluster id." });
  const {
    type,
    name,
    provider = "Custom",
    status = "active",
    monthlyCostUSD = 0,
    category,
    serviceType,
    price,
    billingDurationYears,
    specifications,
    externalManaged = false,
    externalKey,
  } = req.body || {};
  if (!RESOURCE_TYPES.has(type)) return res.status(400).json({ error: "Invalid resource type." });
  if (typeof name !== "string" || !name.trim() || name.trim().length > 160) {
    return res.status(400).json({ error: "Resource name must be 1–160 characters." });
  }
  if (typeof provider !== "string" || !provider.trim() || provider.length > 80) {
    return res.status(400).json({ error: "Invalid resource provider." });
  }
  if (!RESOURCE_STATUSES.has(status)) return res.status(400).json({ error: "Invalid resource status." });
  if (typeof monthlyCostUSD !== "number" || !Number.isFinite(monthlyCostUSD) || monthlyCostUSD < 0) {
    return res.status(400).json({ error: "Monthly cost must be a non-negative number." });
  }
  if (category !== undefined && (typeof category !== "string" || category.trim().length > 120)) {
    return res.status(400).json({ error: "Invalid resource category." });
  }
  if (serviceType !== undefined && (typeof serviceType !== "string" || serviceType.trim().length > 160)) {
    return res.status(400).json({ error: "Invalid resource service type." });
  }
  if (price !== undefined && !validPrice(price)) {
    return res.status(400).json({ error: "Invalid resource price." });
  }
  if (
    billingDurationYears !== undefined &&
    (!Number.isInteger(billingDurationYears) || billingDurationYears < 1 || billingDurationYears > 100)
  ) {
    return res.status(400).json({ error: "Invalid billing duration." });
  }
  if (specifications !== undefined && !validSpecifications(specifications)) {
    return res.status(400).json({ error: "Invalid resource specifications." });
  }
  if (typeof externalManaged !== "boolean") {
    return res.status(400).json({ error: "Invalid external management indicator." });
  }
  if (externalKey !== undefined && (
    typeof externalKey !== "string" || !/^[a-z0-9][a-z0-9-]{0,99}$/.test(externalKey)
  )) {
    return res.status(400).json({ error: "Invalid external resource key." });
  }
  const db = getDb();
  const cluster = await db.collection("clusters").findOne({ _id: id, deletedAt: { $exists: false } });
  if (!cluster) return res.status(404).json({ error: "Cluster not found." });
  const now = new Date();
  const normalizedPrice = price ? {
    amount: price.amount,
    currency: price.currency,
    billingCycle: price.billingCycle,
  } : undefined;
  const normalizedDuration = billingDurationYears ?? 1;
  const computedMonthlyCostUSD = normalizedPrice
    ? normalizedPrice.currency === "USD" && normalizedPrice.billingCycle === "annual"
      ? normalizedPrice.amount / normalizedDuration / 12
      : 0
    : monthlyCostUSD;
  const resource = {
    clusterId: id,
    ownerId: cluster.ownerId,
    type,
    name: name.trim(),
    provider: provider.trim(),
    status,
    region: cluster.region,
    monthlyCostUSD: computedMonthlyCostUSD,
    ...(category !== undefined ? { category: category.trim() } : {}),
    ...(serviceType !== undefined ? { serviceType: serviceType.trim() } : {}),
    ...(normalizedPrice ? { price: normalizedPrice, billingDurationYears: normalizedDuration } : {}),
    ...(specifications !== undefined ? { specifications } : {}),
    ...(externalManaged ? { externalManaged } : {}),
    ...(externalKey ? { externalKey } : {}),
    createdAt: now,
    updatedAt: now,
  };
  const session = getMongoClient().startSession();
  let inserted;
  try {
    await session.withTransaction(async () => {
      const created = await db.collection("clusterResources").insertOne(resource, { session });
      inserted = { ...resource, _id: created.insertedId };
      await updateClusterResourceSummary(db, id, session, now);
      await writeClusterAudit(db, {
        actorId: req.user._id,
        clusterId: id,
        action: "cluster.resource_added",
        changes: { resourceId: created.insertedId, type, name: resource.name },
      }, session);
    });
  } finally {
    await session.endSession();
  }
  res.status(201).json({ resource: inserted });
});

router.put("/clusters/:id/resources/:resourceId", authenticateUser, async (req, res) => {
  if (!adminOnly(req, res)) return;
  const id = clusterIdFrom(req.params.id);
  const resourceId = clusterIdFrom(req.params.resourceId);
  if (!id || !resourceId) return res.status(400).json({ error: "Invalid cluster or resource id." });
  const {
    type,
    name,
    provider,
    status,
    category,
    serviceType,
    price,
    billingDurationYears,
    specifications,
    externalManaged,
  } = req.body || {};
  const update = {};
  if (type !== undefined) {
    if (!RESOURCE_TYPES.has(type)) return res.status(400).json({ error: "Invalid resource type." });
    update.type = type;
  }
  if (name !== undefined) {
    if (typeof name !== "string" || !name.trim() || name.trim().length > 160) {
      return res.status(400).json({ error: "Resource name must be 1–160 characters." });
    }
    update.name = name.trim();
  }
  if (provider !== undefined) {
    if (typeof provider !== "string" || !provider.trim() || provider.length > 80) {
      return res.status(400).json({ error: "Invalid resource provider." });
    }
    update.provider = provider.trim();
  }
  if (status !== undefined) {
    if (!RESOURCE_STATUSES.has(status)) return res.status(400).json({ error: "Invalid resource status." });
    update.status = status;
  }
  if (category !== undefined) {
    if (typeof category !== "string" || category.trim().length > 120) {
      return res.status(400).json({ error: "Invalid resource category." });
    }
    update.category = category.trim();
  }
  if (serviceType !== undefined) {
    if (typeof serviceType !== "string" || serviceType.trim().length > 160) {
      return res.status(400).json({ error: "Invalid resource service type." });
    }
    update.serviceType = serviceType.trim();
  }
  if (price !== undefined) {
    if (!validPrice(price)) return res.status(400).json({ error: "Invalid resource price." });
    update.price = { amount: price.amount, currency: price.currency, billingCycle: price.billingCycle };
  }
  if (billingDurationYears !== undefined) {
    if (!Number.isInteger(billingDurationYears) || billingDurationYears < 1 || billingDurationYears > 100) {
      return res.status(400).json({ error: "Invalid billing duration." });
    }
    update.billingDurationYears = billingDurationYears;
  }
  if (specifications !== undefined) {
    if (!validSpecifications(specifications)) {
      return res.status(400).json({ error: "Invalid resource specifications." });
    }
    update.specifications = specifications;
  }
  if (externalManaged !== undefined) {
    if (typeof externalManaged !== "boolean") {
      return res.status(400).json({ error: "Invalid external management indicator." });
    }
    update.externalManaged = externalManaged;
  }
  if (!Object.keys(update).length) return res.status(400).json({ error: "Nothing to update." });
  const db = getDb();
  const session = getMongoClient().startSession();
  let updatedResource;
  try {
    await session.withTransaction(async () => {
      const current = await db.collection("clusterResources").findOne(
        { _id: resourceId, clusterId: id, deletedAt: { $exists: false } },
        { session },
      );
      if (!current) return;
      const next = { ...current, ...update };
      next.monthlyCostUSD = validPrice(next.price)
        ? next.price.currency === "USD" && next.price.billingCycle === "annual"
          ? next.price.amount / (next.billingDurationYears || 1) / 12
          : 0
        : current.monthlyCostUSD;
      next.updatedAt = new Date();
      const result = await db.collection("clusterResources").updateOne(
        { _id: resourceId, clusterId: id, deletedAt: { $exists: false } },
        { $set: {
          ...update,
          monthlyCostUSD: next.monthlyCostUSD,
          updatedAt: next.updatedAt,
        } },
        { session },
      );
      if (!result.modifiedCount) return;
      updatedResource = { ...next };
      await updateClusterResourceSummary(db, id, session, next.updatedAt);
      await writeClusterAudit(db, {
        actorId: req.user._id,
        clusterId: id,
        action: "cluster.resource_updated",
        changes: { resourceId, fields: Object.keys(update) },
      }, session);
    });
  } finally {
    await session.endSession();
  }
  if (!updatedResource) return res.status(404).json({ error: "Cluster resource not found." });
  res.json({ resource: updatedResource });
});

router.delete("/clusters/:id/resources/:resourceId", authenticateUser, async (req, res) => {
  if (!adminOnly(req, res)) return;
  const id = clusterIdFrom(req.params.id);
  const resourceId = clusterIdFrom(req.params.resourceId);
  if (!id || !resourceId) return res.status(400).json({ error: "Invalid cluster or resource id." });
  const db = getDb();
  const session = getMongoClient().startSession();
  let removed = false;
  try {
    await session.withTransaction(async () => {
      const resource = await db.collection("clusterResources").findOne(
        { _id: resourceId, clusterId: id, deletedAt: { $exists: false } },
        { session },
      );
      if (!resource) return;
      const result = await db.collection("clusterResources").updateOne(
        { _id: resourceId, clusterId: id, deletedAt: { $exists: false } },
        { $set: { deletedAt: new Date(), updatedAt: new Date() } },
        { session },
      );
      if (!result.modifiedCount) return;
      await updateClusterResourceSummary(db, id, session);
      await writeClusterAudit(db, {
        actorId: req.user._id,
        clusterId: id,
        action: "cluster.resource_removed",
        changes: { resourceId, type: resource.type, name: resource.name },
      }, session);
      removed = true;
    });
  } finally {
    await session.endSession();
  }
  if (!removed) return res.status(404).json({ error: "Cluster resource not found." });
  res.json({ ok: true });
});

export { router as clustersRouter };
