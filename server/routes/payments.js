// server/routes/payments.js — Paystack invoice payments + transaction records
import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDb } from "../db.js";
import { authenticateUser } from "./auth.js";

const router = Router();

const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET_KEY;
const PAYSTACK_API = "https://api.paystack.co";

const PAYMENT_STATUSES = new Set(["pending", "success", "failed", "abandoned"]);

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

// Mark invoice paid once a payment succeeds
async function markInvoicePaid(invoiceId, reference) {
  const db = getDb();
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
    const { invoiceId } = req.body || {};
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
        amount: toSubunit(invoice.total),
        currency: invoice.currency,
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

    await recordTransaction({
      invoice,
      paystack: { authorizationUrl: data.data.authorization_url },
      status: "pending",
      reference,
    });

    res.json({
      authorizationUrl: data.data.authorization_url,
      reference,
      amount: invoice.total,
      currency: invoice.currency,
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

      const transaction = await getDb()
        .collection("transactions")
        .findOne({ reference, userId: req.user._id });
      if (!transaction) {
        return res.status(404).json({ error: "Transaction not found" });
      }
      if (transaction.status === "success") {
        return res.json({ status: "success", transaction });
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
        await markInvoicePaid(transaction.invoiceId, reference);
      }

      const updated = await getDb()
        .collection("transactions")
        .findOne({ reference });
      res.json({ status, transaction: updated });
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
      await markInvoicePaid(transaction.invoiceId, reference);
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
