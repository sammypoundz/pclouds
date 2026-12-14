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
]);
const RESOURCE_STATUSES = new Set(["active", "pending", "suspended", "error"]);
const BILLING_STATUSES = new Set(["active", "past_due", "cancelled", "none"]);
const BILLING_PLANS = new Set(["monthly", "quarterly", "biannual", "annual"]);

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
      status: result.cluster.status,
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
  const invoices = await getDb().collection("invoices")
    .find({ clusterId: result.cluster._id, userId: result.cluster.ownerId })
    .sort({ invoiceDate: -1 })
    .toArray();
  const outstandingBalance = invoices
    .filter((invoice) => invoice.status !== "paid" && invoice.status !== "cancelled")
    .reduce((sum, invoice) => sum + Math.max(0, invoice.total - (invoice.paidAmount || 0)), 0);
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
    transactions,
    outstandingBalance,
    currency: invoices[0]?.currency || "NGN",
  });
});

router.post("/clusters", authenticateUser, async (req, res) => {
  if (!adminOnly(req, res)) return;
  const { name, region, tags = [], billing } = req.body || {};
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
  const now = new Date();
  const cluster = {
    name: name.trim(),
    region,
    ownerId: req.user._id,
    createdBy: req.user._id,
    status: "pending",
    resourceCount: 0,
    monthlyCostUSD: 0,
    tags: tags.map((tag) => tag.trim()).filter(Boolean),
    ...(billing ? { billing: normalizeBilling(billing) } : {}),
    createdAt: now,
    updatedAt: now,
  };
  const db = getDb();
  const result = await db.collection("clusters").insertOne(cluster);
  cluster._id = result.insertedId;
  await writeClusterAudit(db, {
    actorId: req.user._id,
    clusterId: result.insertedId,
    action: "cluster.created",
    changes: { name: cluster.name, region: cluster.region },
  });
  res.status(201).json({ cluster });
});

router.put("/clusters/:id", authenticateUser, async (req, res) => {
  if (!adminOnly(req, res)) return;
  const id = clusterIdFrom(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid cluster id." });
  const { name, region, tags, billing, status } = req.body || {};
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
  if (status !== undefined) {
    if (!["healthy", "degraded", "critical", "pending"].includes(status)) {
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
  const { type, name, provider = "Custom", status = "active", monthlyCostUSD = 0 } = req.body || {};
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
  const db = getDb();
  const cluster = await db.collection("clusters").findOne({ _id: id, deletedAt: { $exists: false } });
  if (!cluster) return res.status(404).json({ error: "Cluster not found." });
  const now = new Date();
  const resource = {
    clusterId: id,
    type,
    name: name.trim(),
    provider: provider.trim(),
    status,
    region: cluster.region,
    monthlyCostUSD,
    createdAt: now,
    updatedAt: now,
  };
  const session = getMongoClient().startSession();
  let inserted;
  try {
    await session.withTransaction(async () => {
      const created = await db.collection("clusterResources").insertOne(resource, { session });
      inserted = { ...resource, _id: created.insertedId };
      await db.collection("clusters").updateOne(
        { _id: id, deletedAt: { $exists: false } },
        { $inc: { resourceCount: 1, monthlyCostUSD }, $set: { updatedAt: now } },
        { session },
      );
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
      await db.collection("clusters").updateOne(
        { _id: id },
        { $inc: { resourceCount: -1, monthlyCostUSD: -resource.monthlyCostUSD }, $set: { updatedAt: new Date() } },
        { session },
      );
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
