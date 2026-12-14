// server/routes/payments.js — Paystack invoice payments + transaction records
import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDb, getMongoClient } from "../db.js";
import { authenticateUser } from "./auth.js";

const router = Router();

const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY;
const PAYSTACK_API = "https://api.paystack.co";

const PAYMENT_STATUSES = new Set(["pending", "success", "failed", "abandoned"]);

// Billing plans: how many months one payment covers
const BILLING_PLANS = {
  monthly: { label: "Monthly", months: 1 },
  quarterly: { label: "Quarterly", months: 3 },
  biannual: { label: "Twice Yearly", months: 6 },
  annual: { label: "Yearly", months: 12 },
};
const PLAN_NAMES = new Set(Object.keys(BILLING_PLANS));

// Total for a plan = per-month total × months covered
const planTotal = (monthlyTotal, plan) =>
  Math.round(monthlyTotal * BILLING_PLANS[plan].months * 100) / 100;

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

// Amount must be in the gateway's subunit (kobo for NGN, cents for USD)
const toSubunit = (amount) => Math.round(amount * 100);

// Helper — record (or update) a transaction document
async function recordTransaction({
  invoice,
  paystack,
  status,
  reference,
}) {
  const db = getDb();
  const filter = { reference };
  const doc = {
    reference,
    status,
    amount: invoice.total,
    currency: invoice.currency,
    invoiceId: invoice._id,
    invoiceNumber: invoice.number,
    userId: invoice.userId,
    gateway: "paystack",
    paystack,
    updatedAt: new Date(),
  };
  if (status === "success" && !paystack?.paidAt) doc.paidAt = new Date();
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
async function markInvoicePaid(invoice, reference) {
  const db = getDb();
  const invoiceId = invoice._id;
  await db.collection("invoices").updateOne(
    { _id: invoiceId },
    {
      $set: {
        status: "paid",
        paidAt: new Date(),
        paidVia: "paystack",
        paymentReference: reference,
        updatedAt: new Date(),
      },
    },
  );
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
  try {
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

    const ngnMonthlyTotal =
      invoice.currency === "NGN"
        ? invoice.total
        : invoice.equivalentCurrency === "NGN" &&
            typeof invoice.equivalentAmount === "number" &&
            Number.isFinite(invoice.equivalentAmount)
          ? invoice.equivalentAmount
          : null;
    if (ngnMonthlyTotal === null) {
      return res.status(400).json({
        error: "Invoice has no NGN equivalent. Contact billing before payment.",
      });
    }

    // Paystack charges NGN; use the stored NGN equivalent for USD invoices.
    const months = BILLING_PLANS[billingPlan].months;
    const chargeTotal = invoice.annualPeriodTotal === true
      ? ngnMonthlyTotal
      : planTotal(ngnMonthlyTotal, billingPlan);

    const reference = `INV-${invoice.number}-${Date.now()
      .toString(36)
      .toUpperCase()}`.replace(/\s+/g, "");

    const response = await fetch(`${PAYSTACK_API}/transaction/initialize`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${PAYSTACK_SECRET}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email: req.user.email,
        amount: toSubunit(chargeTotal),
        currency: "NGN",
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
      paystack: { authorizationUrl: data.data.authorization_url },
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
        paystack,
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
      paystack: {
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

export { router as paymentsRouter };
