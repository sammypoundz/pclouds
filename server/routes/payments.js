// server/routes/payments.js — Paystack invoice payments + transaction records
import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDb, getMongoClient } from "../db.js";
import { authenticateUser } from "./auth.js";
import { getPaystackNgnCharge, toPaystackKobo } from "../paymentAmounts.js";

const router = Router();

const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY;
const PAYSTACK_API = "https://api.paystack.co";

// Paystack is temporarily unavailable — KoboPoint bank transfer is the main
// payment gateway for now. Flip to true to re-enable new Paystack checkouts.
// The verify endpoint and webhook stay live either way so payments already
// in flight can still complete and be recorded.
const PAYSTACK_AVAILABLE = false;

const PAYMENT_STATUSES = new Set(["pending", "success", "failed", "abandoned"]);

// Billing plans: how many months one payment covers
const BILLING_PLANS = {
  monthly: { label: "Monthly", months: 1 },
  quarterly: { label: "Quarterly", months: 3 },
  biannual: { label: "Twice Yearly", months: 6 },
  annual: { label: "Yearly", months: 12 },
};
const PLAN_NAMES = new Set(Object.keys(BILLING_PLANS));

// Next due date = last due date (or today) advanced by the plan length
function nextDueDate(currentDueDate, plan) {
  const months = BILLING_PLANS[plan].months;
  const base = currentDueDate && !Number.isNaN(new Date(currentDueDate).getTime())
    ? new Date(currentDueDate)
    : new Date();
  const next = new Date(base);
  next.setMonth(next.getMonth() + months);
  return next;
}

// Create the follow-up invoice for the next billing period
async function createNextInvoice(invoice, plan) {
  const db = getDb();
  const months = BILLING_PLANS[plan].months;
  const isPeriodTotal = invoice.annualPeriodTotal === true;
  const perMonth = Math.round((invoice.total / (invoice.billingMonths || 1)) * 100) / 100;
  const items = (invoice.items || []).map((item) => ({
    ...item,
    amount: isPeriodTotal
      ? item.amount
      : Math.round((item.amount / (invoice.billingMonths || 1)) * 100) / 100,
  }));
  const baseDate = invoice.dueDate || new Date();
  const invoiceDate = new Date(baseDate);
  const dueDate = nextDueDate(baseDate, plan);

  const nextInvoice = {
    userId: invoice.userId,
    ...(invoice.clusterId ? { clusterId: invoice.clusterId } : {}),
    ...(invoice.productOrderId ? { productOrderId: invoice.productOrderId } : {}),
    ...(invoice.nonRecurring ? { nonRecurring: true } : {}),
    number: `${invoice.number}-R${Date.now().toString(36).toUpperCase()}`,
    status: "unpaid",
    currency: invoice.currency,
    items,
    subTotal: isPeriodTotal
      ? invoice.subTotal
      : Math.round((invoice.subTotal / (invoice.billingMonths || 1)) * 100) / 100,
    vatRate: invoice.vatRate,
    vat: isPeriodTotal
      ? invoice.vat
      : Math.round((invoice.vat / (invoice.billingMonths || 1)) * 100) / 100,
    total: isPeriodTotal ? invoice.total : perMonth,
    equivalentAmount: invoice.equivalentAmount
      ? isPeriodTotal
        ? invoice.equivalentAmount
        : Math.round((invoice.equivalentAmount / (invoice.billingMonths || 1)) * 100) / 100
      : undefined,
    equivalentCurrency: invoice.equivalentCurrency,
    exchangeRate: invoice.exchangeRate,
    billingPlan: plan,
    billingMonths: months,
    ...(isPeriodTotal ? { annualPeriodTotal: true } : {}),
    invoiceDate,
    dueDate,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  if (invoice.clusterId) {
    const session = getMongoClient().startSession();
    try {
      await session.withTransaction(async () => {
        const cluster = await db.collection("clusters").findOne(
          { _id: invoice.clusterId },
          { session, projection: { ownerId: 1 } },
        );
        if (cluster) {
          const clusterLock = await db.collection("clusters").updateOne(
            { _id: invoice.clusterId, ownerId: cluster.ownerId },
            { $inc: { billingRevision: 1 } },
            { session },
          );
          if (clusterLock.modifiedCount !== 1) {
            throw new Error("Cluster ownership changed while scheduling recurring billing");
          }
          nextInvoice.userId = cluster.ownerId;
        }
        await db.collection("invoices").insertOne(nextInvoice, { session });
      });
    } finally {
      await session.endSession();
    }
  } else {
    await db.collection("invoices").insertOne(nextInvoice);
  }
  return nextInvoice;
}

// Helper — record (or update) a transaction document.
// `gateway` defaults to "paystack"; `gatewayData` is stored under a field named
// after the gateway (e.g. `paystack` or `kobopoint`).
async function recordTransaction({
  invoice,
  gateway = "paystack",
  gatewayData,
  status,
  reference,
}) {
  const db = getDb();
  const filter = { reference };
  const gatewayField = gateway === "paystack" ? "paystack" : gateway;
  const doc = {
    reference,
    status,
    amount: invoice.total,
    currency: invoice.currency,
    invoiceId: invoice._id,
    invoiceNumber: invoice.number,
    userId: invoice.userId,
    gateway,
    updatedAt: new Date(),
  };
  if (gatewayData) doc[gatewayField] = gatewayData;
  if (status === "success" && !doc.paidAt) doc.paidAt = new Date();
  await db
    .collection("transactions")
    .updateOne(
      filter,
      { $set: doc, $setOnInsert: { createdAt: new Date() } },
      { upsert: true },
    );
}

// Mark invoice paid once a payment succeeds and schedule the next one.
// Returns the newly created next invoice (if any).
async function markInvoicePaid(invoice, reference, paidVia = "paystack") {
  const db = getDb();
  const invoiceId = invoice._id;
  // Atomic claim: only the first successful payment (across gateways and
  // duplicate webhooks) transitions the invoice to paid. A concurrent or
  // repeat call matches nothing and must not spawn a second follow-up
  // invoice or re-fulfil a product order.
  const claimed = await db.collection("invoices").updateOne(
    { _id: invoiceId, status: { $ne: "paid" } },
    {
      $set: {
        status: "paid",
        paidAt: new Date(),
        paidVia,
        paymentReference: reference,
        updatedAt: new Date(),
      },
    },
  );
  if (claimed.matchedCount !== 1) return null;
  if (invoice.productOrderId) {
    const productOrder = await db.collection("productOrders").findOne(
      { _id: invoice.productOrderId },
      { projection: { productSnapshot: 1 } },
    );
    await db.collection("productOrders").updateOne(
      { _id: invoice.productOrderId, status: { $in: ["pending-payment", "payment-processing"] } },
      {
        $set: {
          status: "awaiting-integration",
          paymentStatus: "paid",
          connectionStatus: productOrder?.productSnapshot?.integrationMode === "manual"
            ? "manual-fulfillment-pending"
            : "not-connected",
          paidAt: new Date(),
          paymentReference: reference,
          updatedAt: new Date(),
        },
      },
    );
  }
  if (invoice.nonRecurring === true) return null;
  // Recurring billing: create the next invoice for the chosen plan
  const plan = invoice.billingPlan || "monthly";
  if (PLAN_NAMES.has(plan)) {
    return createNextInvoice(invoice, plan);
  }
  return null;
}

// ---------------------------------------------------------------------------
// POST /api/payments/initialize — start a Paystack checkout for an invoice
// Body: { invoiceId }
// ---------------------------------------------------------------------------
router.post("/payments/initialize", authenticateUser, async (req, res) => {
  let claimedProductOrderId = null;
  try {
    if (!PAYSTACK_AVAILABLE) {
      return res.status(503).json({
        error:
          "Paystack payments are temporarily unavailable. Please pay with KoboPoint bank transfer instead.",
      });
    }
    if (!PAYSTACK_SECRET) {
      return res
        .status(500)
        .json({ error: "PAYSTACK_SECRET_KEY is not configured on the server" });
    }
    const { invoiceId, billingPlan: requestedBillingPlan } = req.body || {};
    if (requestedBillingPlan !== undefined && !PLAN_NAMES.has(requestedBillingPlan)) {
      return res.status(400).json({
        error: `Invalid billingPlan. Use one of: ${Object.keys(BILLING_PLANS).join(", ")}`,
      });
    }
    if (!invoiceId || !ObjectId.isValid(invoiceId)) {
      return res.status(400).json({ error: "Valid invoiceId required" });
    }

    const invoice = await getDb()
      .collection("invoices")
      .findOne({ _id: new ObjectId(invoiceId), userId: req.user._id });
    if (!invoice) return res.status(404).json({ error: "Invoice not found" });
    if (invoice.status === "paid") {
      return res.status(409).json({ error: "Invoice is already paid" });
    }
    if (invoice.status === "cancelled") {
      return res.status(409).json({ error: "Invoice is cancelled" });
    }
    const billingPlan = requestedBillingPlan || invoice.billingPlan || "monthly";
    if (invoice.annualPeriodTotal === true && billingPlan !== "annual") {
      return res.status(400).json({ error: "This invoice covers one annual billing period; select the annual plan." });
    }

    const chargeTotal = getPaystackNgnCharge(invoice, billingPlan);
    if (chargeTotal === null) {
      return res.status(400).json({
        error: "Invoice has no valid NGN amount for this billing plan. Contact billing before payment.",
      });
    }

    const months = BILLING_PLANS[billingPlan].months;
    const amountKobo = toPaystackKobo(chargeTotal);
    if (amountKobo === null) {
      return res.status(400).json({
        error: "Invoice amount is outside Paystack's supported range.",
      });
    }

    const reference = `INV-${invoice.number}-${Date.now()
      .toString(36)
      .toUpperCase()}`.replace(/\s+/g, "");

    if (invoice.productOrderId) {
      const claim = await getDb().collection("productOrders").updateOne(
        { _id: invoice.productOrderId, status: "pending-payment" },
        { $set: { status: "payment-processing", paymentStatus: "processing", updatedAt: new Date() } },
      );
      if (claim.modifiedCount !== 1) return res.status(409).json({ error: "Product order is no longer available for payment" });
      claimedProductOrderId = invoice.productOrderId;
    }

    const response = await fetch(`${PAYSTACK_API}/transaction/initialize`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${PAYSTACK_SECRET}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email: req.user.email,
        amount: amountKobo,
        currency: "NGN",
        channels: ["card"],
        reference,
        callback_url: process.env.FRONTEND_URL
          ? `${process.env.FRONTEND_URL.split(",")[0].trim()}/dashboard/invoices`
          : "http://localhost:5173/dashboard/invoices",
        metadata: {
          invoiceId: String(invoice._id),
          invoiceNumber: invoice.number,
          userId: String(invoice.userId),
        },
      }),
    });

    const data = await response.json();
    if (!data.status) {
      if (claimedProductOrderId) {
        await getDb().collection("productOrders").updateOne(
          { _id: claimedProductOrderId, status: "payment-processing" },
          { $set: { status: "pending-payment", paymentStatus: "failed", updatedAt: new Date() } },
        );
      }
      console.error("Paystack initialize failed:", data.message);
      return res
        .status(502)
        .json({ error: data.message || "Paystack initialization failed" });
    }

    // Remember which plan the user picked so verification/webhook can
    // generate the right follow-up invoice.
    await getDb()
      .collection("invoices")
      .updateOne(
        { _id: invoice._id },
        { $set: { billingPlan, billingMonths: months, updatedAt: new Date() } },
      );
    await recordTransaction({
      invoice: { ...invoice, total: chargeTotal, currency: "NGN" },
      gatewayData: { authorizationUrl: data.data.authorization_url },
      status: "pending",
      reference,
    });

    res.json({
      authorizationUrl: data.data.authorization_url,
      reference,
      amount: chargeTotal,
      currency: "NGN",
      billingPlan,
      months,
    });
  } catch (err) {
    console.error("payments/initialize error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// ---------------------------------------------------------------------------
// GET /api/payments/verify/:reference — confirm a payment and update records
// ---------------------------------------------------------------------------
router.get(
  "/payments/verify/:reference",
  authenticateUser,
  async (req, res) => {
    try {
      if (!PAYSTACK_SECRET) {
        return res
          .status(500)
          .json({
            error: "PAYSTACK_SECRET_KEY is not configured on the server",
          });
      }
      const { reference } = req.params;
      let nextInvoiceNumber;

      const transaction = await getDb()
        .collection("transactions")
        .findOne({ reference, userId: req.user._id });
      if (!transaction) {
        return res.status(404).json({ error: "Transaction not found" });
      }
      if (transaction.status === "success") {
        return res.json({
          status: "success",
          transaction,
          nextInvoiceNumber: null,
        });
      }

      const response = await fetch(
        `${PAYSTACK_API}/transaction/verify/${encodeURIComponent(reference)}`,
        { headers: { Authorization: `Bearer ${PAYSTACK_SECRET}` } },
      );
      const data = await response.json();
      if (!data.status) {
        return res
          .status(502)
          .json({ error: data.message || "Paystack verification failed" });
      }

      const paystackStatus = data.data.status; // success | failed | abandoned | pending
      const status = PAYMENT_STATUSES.has(paystackStatus)
        ? paystackStatus
        : "failed";

      const paystack = {
        gatewayResponse: data.data.gateway_response,
        channel: data.data.channel,
        paidAt: data.data.paid_at ? new Date(data.data.paid_at) : undefined,
      };

      await recordTransaction({
        invoice: {
          _id: transaction.invoiceId,
          total: transaction.amount,
          currency: transaction.currency,
          number: transaction.invoiceNumber,
          userId: transaction.userId,
        },
        gatewayData: paystack,
        status,
        reference,
      });

      if (status === "success" && transaction.invoiceId) {
        const invoiceDoc = transaction.invoiceNumber
          ? await getDb()
              .collection("invoices")
              .findOne({ _id: transaction.invoiceId })
          : null;
        if (invoiceDoc) {
          const nextInvoice = await markInvoicePaid(invoiceDoc, reference);
          if (nextInvoice) nextInvoiceNumber = nextInvoice.number;
        }
      } else if (transaction.invoiceId && status !== "pending") {
        const invoiceDoc = transaction.invoiceNumber
          ? await getDb().collection("invoices").findOne({ _id: transaction.invoiceId })
          : null;
        if (invoiceDoc?.productOrderId) {
          await getDb().collection("productOrders").updateOne(
            { _id: invoiceDoc.productOrderId, status: "payment-processing" },
            { $set: { status: "pending-payment", paymentStatus: status, updatedAt: new Date() } },
          );
        }
      }

      const updated = await getDb()
        .collection("transactions")
        .findOne({ reference });
      res.json({ status, transaction: updated, nextInvoiceNumber });
    } catch (err) {
      console.error("payments/verify error:", err);
      res.status(500).json({ error: "Internal server error" });
    }
  },
);

// ---------------------------------------------------------------------------
// POST /api/payments/webhook — Paystack webhook (signature verified)
// NOTE: index.js mounts this with express.raw() so the exact body is available
// ---------------------------------------------------------------------------
router.post("/payments/webhook", async (req, res) => {
  try {
    const crypto = await import("node:crypto");
    const signature = req.headers["x-paystack-signature"];
    const raw = req.body; // Buffer, provided by express.raw in index.js

    if (!PAYSTACK_SECRET) return res.status(500).end();
    const hash = crypto
      .createHmac("sha512", PAYSTACK_SECRET)
      .update(raw)
      .digest("hex");
    if (hash !== signature) {
      return res.status(401).json({ error: "Invalid signature" });
    }

    const event = JSON.parse(raw.toString("utf8"));
    if (event.event !== "charge.success") {
      return res.status(200).json({ received: true });
    }

    const reference = event.data?.reference;
    if (!reference) return res.status(200).json({ received: true });

    const transaction = await getDb()
      .collection("transactions")
      .findOne({ reference });
    if (!transaction) return res.status(200).json({ received: true });
    if (transaction.status === "success") {
      return res.status(200).json({ received: true });
    }

    await recordTransaction({
      invoice: {
        _id: transaction.invoiceId,
        total: transaction.amount,
        currency: transaction.currency,
        number: transaction.invoiceNumber,
        userId: transaction.userId,
      },
      gatewayData: {
        gatewayResponse: event.data.gateway_response,
        channel: event.data.channel,
        paidAt: event.data.paid_at ? new Date(event.data.paid_at) : undefined,
      },
      status: "success",
      reference,
    });

    if (transaction.invoiceId) {
      const invoiceDoc = await getDb()
        .collection("invoices")
        .findOne({ _id: transaction.invoiceId });
      if (invoiceDoc) await markInvoicePaid(invoiceDoc, reference);
    }

    res.status(200).json({ received: true });
  } catch (err) {
    console.error("payments/webhook error:", err);
    res.status(500).end();
  }
});

// ---------------------------------------------------------------------------
// GET /api/payments/transactions — list the authenticated user's transactions
// ---------------------------------------------------------------------------
router.get("/payments/transactions", authenticateUser, async (req, res) => {
  const transactions = await getDb()
    .collection("transactions")
    .find({ userId: req.user._id })
    .sort({ createdAt: -1 })
    .toArray();
  res.json({ transactions });
});

export { router as paymentsRouter, recordTransaction, markInvoicePaid };
