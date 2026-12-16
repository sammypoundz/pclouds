import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDb } from "../db.js";
import { authenticateUser } from "./auth.js";
import { requireAdminApiKey } from "../middleware/adminAuth.js";

const router = Router();

const SERVICE_TYPES = new Set(["domain", "hosting", "ssl", "external"]);
const SERVICE_STATUSES = new Set([
  "active",
  "pending",
  "suspended",
  "expired",
]);
const PRICE_CURRENCIES = new Set(["USD", "NGN"]);
const BILLING_CYCLES = new Set([
  "monthly",
  "quarterly",
  "biannual",
  "annual",
  "one-time",
]);
const PRICE_FIELDS = new Set([
  "amount",
  "currency",
  "billingCycle",
  "equivalentAmount",
  "equivalentCurrency",
  "exchangeRate",
  "exchangeRateSource",
  "exchangeRateAsOf",
]);

const isRecord = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function isValidPrice(price) {
  if (!isRecord(price)) return false;
  if (Object.keys(price).some((key) => !PRICE_FIELDS.has(key))) return false;
  if (
    typeof price.amount !== "number" ||
    !Number.isFinite(price.amount) ||
    price.amount < 0 ||
    !PRICE_CURRENCIES.has(price.currency)
  ) {
    return false;
  }
  if (
    price.billingCycle !== undefined &&
    !BILLING_CYCLES.has(price.billingCycle)
  ) {
    return false;
  }
  if (
    price.equivalentAmount !== undefined &&
    (typeof price.equivalentAmount !== "number" ||
      !Number.isFinite(price.equivalentAmount) ||
      price.equivalentAmount < 0)
  ) {
    return false;
  }
  if (
    price.equivalentCurrency !== undefined &&
    !PRICE_CURRENCIES.has(price.equivalentCurrency)
  ) {
    return false;
  }
  if (
    price.exchangeRate !== undefined &&
    (typeof price.exchangeRate !== "number" ||
      !Number.isFinite(price.exchangeRate) ||
      price.exchangeRate <= 0)
  ) {
    return false;
  }
  if (
    price.exchangeRateSource !== undefined &&
    typeof price.exchangeRateSource !== "string"
  ) {
    return false;
  }
  if (
    price.exchangeRateAsOf !== undefined &&
    !Number.isFinite(Date.parse(price.exchangeRateAsOf))
  ) {
    return false;
  }
  return true;
}

router.get("/services", authenticateUser, async (req, res) => {
  const filter = { userId: req.user._id };
  if (req.query.type !== undefined) {
    const type = String(req.query.type);
    if (!SERVICE_TYPES.has(type)) {
      return res.status(400).json({ error: "Invalid service type" });
    }
    filter.type = type;
  }

  const services = await getDb()
    .collection("services")
    .find(filter)
    .sort({ createdAt: -1 })
    .toArray();
  res.json({ services });
});

router.post("/services", requireAdminApiKey, async (req, res) => {
  const { userId, type, name, status, price, details } = req.body || {};
  if (!ObjectId.isValid(userId)) {
    return res.status(400).json({ error: "Valid userId required" });
  }
  if (!SERVICE_TYPES.has(type)) {
    return res.status(400).json({ error: "Invalid service type" });
  }
  if (typeof name !== "string" || !name.trim()) {
    return res.status(400).json({ error: "Service name required" });
  }
  if (!SERVICE_STATUSES.has(status)) {
    return res.status(400).json({ error: "Invalid service status" });
  }
  if (price !== undefined && !isValidPrice(price)) {
    return res.status(400).json({ error: "Invalid service price" });
  }
  if (details !== undefined && !isRecord(details)) {
    return res.status(400).json({ error: "Service details must be an object" });
  }

  const db = getDb();
  const ownerId = new ObjectId(userId);
  const ownerExists = await db
    .collection("users")
    .findOne({ _id: ownerId }, { projection: { _id: 1 } });
  if (!ownerExists) {
    return res.status(404).json({ error: "User not found" });
  }

  const now = new Date();
  const service = {
    userId: ownerId,
    type,
    name: name.trim(),
    status,
    ...(price === undefined
      ? {}
      : {
          price: {
            ...price,
            ...(price.exchangeRateAsOf
              ? { exchangeRateAsOf: new Date(price.exchangeRateAsOf) }
              : {}),
          },
        }),
    ...(details === undefined ? {} : { details }),
    createdAt: now,
    updatedAt: now,
  };
  // Initialize nextBillingDate for recurring services so the renewal
  // scheduler can pick them up 14 days before the next due date.
  if (price && price.billingCycle && price.billingCycle !== "one-time") {
    const base = new Date(now);
    switch (price.billingCycle) {
      case "monthly":
        base.setMonth(base.getMonth() + 1);
        break;
      case "quarterly":
        base.setMonth(base.getMonth() + 3);
        break;
      case "biannual":
        base.setMonth(base.getMonth() + 6);
        break;
      case "annual":
        base.setFullYear(base.getFullYear() + 1);
        break;
    }
    service.nextBillingDate = base;
  }

  const result = await db.collection("services").insertOne(service);
  res.status(201).json({
    service: { ...service, _id: result.insertedId },
  });
});

// PATCH /api/services/:id — update an existing service (admin only)
// Body: any of { name, status, price, details }
router.patch("/services/:id", requireAdminApiKey, async (req, res) => {
  const { id } = req.params;
  if (!ObjectId.isValid(id)) {
    return res.status(400).json({ error: "Valid service id required" });
  }
  const { name, status, price, details } = req.body || {};

  const update = {};
  const db = getDb();
  if (name !== undefined) {
    if (typeof name !== "string" || !name.trim()) {
      return res.status(400).json({ error: "Service name required" });
    }
    update.name = name.trim();
  }
  if (status !== undefined) {
    if (!SERVICE_STATUSES.has(status)) {
      return res.status(400).json({ error: "Invalid service status" });
    }
    update.status = status;
  }
  if (price !== undefined) {
    if (!isValidPrice(price)) {
      return res.status(400).json({ error: "Invalid service price" });
    }
    update.price = {
      ...price,
      ...(price.exchangeRateAsOf
        ? { exchangeRateAsOf: new Date(price.exchangeRateAsOf) }
        : {}),
    };
    // Recalculate nextBillingDate when the billing cycle changes.
    const current = await db
      .collection("services")
      .findOne({ _id: new ObjectId(id) }, { projection: { nextBillingDate: 1, price: 1 } });
    if (current && current.price?.billingCycle !== price.billingCycle) {
      const base = new Date();
      switch (price.billingCycle) {
        case "monthly":
          base.setMonth(base.getMonth() + 1);
          break;
        case "quarterly":
          base.setMonth(base.getMonth() + 3);
          break;
        case "biannual":
          base.setMonth(base.getMonth() + 6);
          break;
        case "annual":
          base.setFullYear(base.getFullYear() + 1);
          break;
        default:
          update.nextBillingDate = null;
      }
      if (price.billingCycle !== "one-time") {
        update.nextBillingDate = base;
      }
    }
  }
  if (details !== undefined) {
    if (!isRecord(details)) {
      return res.status(400).json({ error: "Service details must be an object" });
    }
    update.details = details;
  }
  if (Object.keys(update).length === 0) {
    return res.status(400).json({ error: "Nothing to update" });
  }

  update.updatedAt = new Date();
  const result = await db
    .collection("services")
    .findOneAndUpdate(
      { _id: new ObjectId(id) },
      { $set: update },
      { returnDocument: "after" },
    );
  if (!result) return res.status(404).json({ error: "Service not found" });
  res.json({ service: result });
});

export { router as servicesRouter };
