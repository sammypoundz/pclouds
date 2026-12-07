import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDb } from "../db.js";
import { authenticateUser } from "./auth.js";
import { requireAdminApiKey } from "../middleware/adminAuth.js";

const router = Router();

const INVOICE_STATUSES = new Set(["unpaid", "paid", "cancelled"]);
const CURRENCIES = new Set(["USD", "NGN"]);
const VAT_RATE = 7.5;

const isRecord = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// GET /api/invoices — list the authenticated user's invoices
router.get("/invoices", authenticateUser, async (req, res) => {
  const invoices = await getDb()
    .collection("invoices")
    .find({ userId: req.user._id })
    .sort({ invoiceDate: -1 })
    .toArray();
  res.json({ invoices });
});

// POST /api/invoices — create an invoice (admin only)
// Body: { userId, number, items:[{description, amount, currency?}], currency,
//         invoiceDate, dueDate, status? , exchangeRate? }
// VAT of VAT_RATE% is applied automatically to the sub total.
router.post("/invoices", requireAdminApiKey, async (req, res) => {
  const {
    userId,
    number,
    items,
    currency = "NGN",
    invoiceDate,
    dueDate,
    status = "unpaid",
    exchangeRate,
  } = req.body || {};

  if (!number || typeof number !== "string" || !number.trim()) {
    return res.status(400).json({ error: "Invoice number required" });
  }
  if (!Array.isArray(items) || items.length === 0) {
    return res
      .status(400)
      .json({ error: "At least one invoice item required" });
  }
  for (const item of items) {
    if (
      !isRecord(item) ||
      typeof item.description !== "string" ||
      !item.description.trim() ||
      typeof item.amount !== "number" ||
      !Number.isFinite(item.amount) ||
      item.amount < 0
    ) {
      return res.status(400).json({
        error: "Each item needs a description string and a non-negative amount",
      });
    }
    if (item.currency !== undefined && !CURRENCIES.has(item.currency)) {
      return res.status(400).json({ error: "Invalid item currency" });
    }
  }
  if (!CURRENCIES.has(currency)) {
    return res.status(400).json({ error: "Invalid currency" });
  }
  if (!INVOICE_STATUSES.has(status)) {
    return res.status(400).json({ error: "Invalid invoice status" });
  }
  if (!ObjectId.isValid(userId)) {
    return res.status(400).json({ error: "Valid userId required" });
  }

  const db = getDb();
  const ownerId = new ObjectId(userId);
  const ownerExists = await db
    .collection("users")
    .findOne({ _id: ownerId }, { projection: { _id: 1 } });
  if (!ownerExists) {
    return res.status(404).json({ error: "User not found" });
  }

  const duplicate = await db
    .collection("invoices")
    .findOne({ number: number.trim(), userId: ownerId });
  if (duplicate) {
    return res
      .status(409)
      .json({ error: "Invoice number already exists for this user" });
  }

  const invoiceDateValue = invoiceDate ? new Date(invoiceDate) : new Date();
  const dueDateValue = dueDate ? new Date(dueDate) : null;
  if (
    Number.isNaN(invoiceDateValue.getTime()) ||
    (dueDateValue && Number.isNaN(dueDateValue.getTime()))
  ) {
    return res.status(400).json({ error: "Invalid invoiceDate or dueDate" });
  }

  const subTotal = items.reduce((sum, item) => sum + item.amount, 0);
  const vat = (subTotal * VAT_RATE) / 100;
  const total = subTotal + vat;

  const invoice = {
    userId: ownerId,
    number: number.trim(),
    status,
    currency,
    items: items.map((item) => ({ ...item })),
    subTotal,
    vatRate: VAT_RATE,
    vat,
    total,
    ...(exchangeRate && typeof exchangeRate === "number" && exchangeRate > 0
      ? {
          equivalentAmount:
            currency === "USD" ? total * exchangeRate : total / exchangeRate,
          equivalentCurrency: currency === "USD" ? "NGN" : "USD",
          exchangeRate,
        }
      : {}),
    invoiceDate: invoiceDateValue,
    ...(dueDateValue ? { dueDate: dueDateValue } : {}),
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const result = await db.collection("invoices").insertOne(invoice);
  res.status(201).json({
    invoice: { ...invoice, _id: result.insertedId },
  });
});

export { router as invoicesRouter };
