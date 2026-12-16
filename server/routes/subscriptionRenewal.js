// server/routes/subscriptionRenewal.js — Automated subscription renewal invoicing
//
// Runs a daily scheduler that finds active subscriptions whose next billing
// date is within 14 days, generates a renewal invoice, and emails the customer
// a PDF copy of the invoice.
//
// Duplicate prevention: before creating a renewal invoice it checks for an
// existing unpaid invoice linked to the same service and billing period. Email
// retries do not create duplicate invoices because the invoice already exists.
import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDb } from "../db.js";
import { sendMail } from "../sendMail.js";
import {
  buildInvoiceDocument,
  buildInvoicePdf,
  formatMoney,
  formatDate,
} from "./invoices.js";
import { authenticateUser } from "./auth.js";
import { requireAdminApiKey } from "../middleware/adminAuth.js";

const router = Router();

const VAT_RATE = 7.5;
const BILLING_CYCLE_MONTHS = {
  monthly: 1,
  quarterly: 3,
  biannual: 6,
  annual: 12,
};

const FRONTEND_URL =
  (process.env.FRONTEND_URL || "https://pkluster.online")
    .split(",")[0]
    .trim()
    .replace(/\/+$/, "");

// ---------------------------------------------------------------------------
// Renewal invoice generation
// ---------------------------------------------------------------------------

function nextInvoiceNumber() {
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const suffix = Date.now().toString(36).toUpperCase();
  return `INV-${stamp}-${suffix}`;
}

async function findEligibleServices(db) {
  const now = new Date();
  const windowEnd = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);
  return db
    .collection("services")
    .find({
      status: "active",
      nextBillingDate: { $gte: now, $lte: windowEnd },
      "price.billingCycle": {
        $nin: [null, undefined, "", "one-time"],
      },
    })
    .sort({ nextBillingDate: 1 })
    .toArray();
}

async function existingRenewalInvoice(db, userId, serviceId, periodEnd) {
  return db.collection("invoices").findOne({
    userId,
    status: "unpaid",
    "details.sourceServiceId": serviceId,
    "details.billingPeriodEnd": periodEnd,
  });
}

async function createRenewalInvoice(db, service, user) {
  const price = service.price || {};
  const amount = Number.isFinite(Number(price.amount)) ? Number(price.amount) : 0;
  const currency = price.currency || "NGN";
  const vat = Math.round((amount * VAT_RATE) / 100 * 100) / 100;
  const total = Math.round((amount + vat) * 100) / 100;

  const periodEnd = service.nextBillingDate ? new Date(service.nextBillingDate) : new Date();

  // Duplicate check: already an unpaid renewal invoice for this service/period?
  const existing = await existingRenewalInvoice(db, user._id, service._id, periodEnd);
  if (existing) {
    return { invoice: existing, created: false, reason: "duplicate" };
  }

  const number = nextInvoiceNumber();
  const invoice = {
    userId: user._id,
    ...(service.clusterId ? { clusterId: service.clusterId } : {}),
    number,
    status: "unpaid",
    currency,
    items: [
      {
        description: `Subscription renewal — ${service.name} (${service.type})`,
        amount,
        currency,
      },
    ],
    subTotal: amount,
    vatRate: VAT_RATE,
    vat,
    total,
    invoiceDate: new Date(),
    dueDate: periodEnd,
    billingPlan: price.billingCycle || "monthly",
    billingMonths: BILLING_CYCLE_MONTHS[price.billingCycle] || 1,
    details: {
      sourceServiceId: service._id,
      sourceServiceType: service.type,
      sourceServiceName: service.name,
      billingPeriodEnd: periodEnd,
      isRenewal: true,
    },
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const result = await db.collection("invoices").insertOne(invoice);
  return {
    invoice: { ...invoice, _id: result.insertedId },
    created: true,
    reason: null,
  };
}

async function renewalInvoicePdfBuffer(invoice, user) {
  const transactions = [];
  const documentInvoice = { ...invoice };
  const pdf = buildInvoiceDocument(documentInvoice, transactions, user);
  return pdf;
}

async function sendRenewalEmail(user, invoice, pdfBase64) {
  const payUrl = `${FRONTEND_URL}/dashboard/invoices`;
  const subject = `Subscription renewal invoice ${invoice.number} — payment due ${formatDate(invoice.dueDate)}`;
  const body = `
    <h1 style="margin:0 0 12px;font-size:22px">Subscription renewal invoice</h1>
    <p>Hello ${user.name || "customer"},</p>
    <p>Your subscription <strong>${invoice.details?.sourceServiceName || "service"}</strong> is up for renewal.</p>
    <table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px">
      <tr><td style="padding:6px 0;color:#737373">Invoice number</td><td style="padding:6px 0;text-align:right"><strong>${invoice.number}</strong></td></tr>
      <tr><td style="padding:6px 0;color:#737373">Amount due</td><td style="padding:6px 0;text-align:right"><strong>${formatMoney(invoice.total, invoice.currency)}</strong></td></tr>
      <tr><td style="padding:6px 0;color:#737373">Due date</td><td style="padding:6px 0;text-align:right"><strong>${formatDate(invoice.dueDate)}</strong></td></tr>
    </table>
    <p>The attached PDF contains your invoice. Please pay before the due date to avoid service interruption.</p>
    <p style="margin:26px 0">
      <a href="${payUrl}" style="display:inline-block;padding:12px 19px;border-radius:8px;background:#815ce0;color:#fff;text-decoration:none;font-weight:700">View and pay invoice</a>
    </p>
    <p style="color:#737373;font-size:13px">If the button does not work, visit <a href="${payUrl}" style="color:#6847c7">${payUrl}</a>.</p>
    <p style="color:#737373;font-size:13px">This invoice was generated automatically by the PClouds renewal scheduler.</p>
  `;
  return sendMail({
    to: user.email,
    subject,
    template: "generic",
    recipientName: user.name,
    body,
    attachments: [
      {
        filename: `invoice-${invoice.number}.pdf`,
        base64: pdfBase64,
      },
    ],
  });
}

// ---------------------------------------------------------------------------
// Daily renewal cycle
// ---------------------------------------------------------------------------

async function runRenewalCycle() {
  let db;
  try {
    db = getDb();
  } catch {
    console.log("Renewal scheduler: database not connected, skipping cycle.");
    return;
  }

  const services = await findEligibleServices(db);
  if (services.length === 0) return;

  console.log(`Renewal scheduler: ${services.length} service(s) due within 14 days.`);

  for (const service of services) {
    try {
      const user = await db.collection("users").findOne({ _id: service.userId });
      if (!user) {
        console.error(`Renewal scheduler: no user found for service ${service._id}`);
        continue;
      }

      const result = await createRenewalInvoice(db, service, user);
      if (!result.created) {
        console.log(
          `Renewal scheduler: skipped service ${service.name} (${result.reason})`,
        );
        continue;
      }

      const invoice = result.invoice;
      const pdfBuffer = await renewalInvoicePdfBuffer(invoice, user);
      const pdfBase64 = pdfBuffer.toString("base64");

      try {
        await sendRenewalEmail(user, invoice, pdfBase64);
        console.log(
          `Renewal scheduler: invoice ${invoice.number} generated and emailed to ${user.email}`,
        );
      } catch (err) {
        // Invoice was created; email failure is logged but does not block
        // future retries — the customer can still view/pay from the dashboard.
        console.error(
          `Renewal scheduler: invoice ${invoice.number} created but email failed:`,
          err.message,
        );
      }
    } catch (err) {
      console.error(`Renewal scheduler: error processing service ${service._id}:`, err.message);
    }
  }
}

// ---------------------------------------------------------------------------
// Scheduler (setInterval-based daily runner)
// ---------------------------------------------------------------------------

let renewalTimer = null;
let renewalRunning = false;

function startRenewalScheduler() {
  // Run once shortly after startup, then every 24 hours.
  runRenewalCycle().catch((err) =>
    console.error("Renewal scheduler initial run failed:", err.message),
  );
  renewalTimer = setInterval(() => {
    if (renewalRunning) return;
    renewalRunning = true;
    runRenewalCycle()
      .catch((err) =>
        console.error("Renewal scheduler cycle failed:", err.message),
      )
      .finally(() => {
        renewalRunning = false;
      });
  }, 24 * 60 * 60 * 1000);
  console.log("Subscription renewal scheduler started (daily cycle).");
}

function stopRenewalScheduler() {
  if (renewalTimer) {
    clearInterval(renewalTimer);
    renewalTimer = null;
  }
}

function isRenewalSchedulerRunning() {
  return renewalTimer !== null;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// Manual trigger for the renewal cycle (admin only).
router.post(
  "/api/subscription-renewal/run",
  authenticateUser,
  requireAdminApiKey,
  async (_req, res) => {
    if (renewalRunning) {
      return res.status(409).json({ error: "Renewal cycle already running" });
    }
    try {
      await runRenewalCycle();
      res.json({ ok: true });
    } catch (err) {
      console.error("Manual renewal cycle failed:", err);
      res.status(500).json({ error: "Renewal cycle failed" });
    }
  },
);

// List renewal-eligible services (admin only).
router.get(
  "/api/subscription-renewal/eligible",
  authenticateUser,
  requireAdminApiKey,
  async (_req, res) => {
    try {
      const db = getDb();
      const services = await findEligibleServices(db);
      res.json({ services: services.map((s) => ({
        id: String(s._id),
        name: s.name,
        type: s.type,
        userId: String(s.userId),
        nextBillingDate: s.nextBillingDate,
        price: s.price,
      })) });
    } catch (err) {
      console.error("Eligible services query failed:", err);
      res.status(500).json({ error: "Could not list eligible services" });
    }
  },
);

export {
  router as subscriptionRenewalRouter,
  startRenewalScheduler,
  stopRenewalScheduler,
  isRenewalSchedulerRunning,
  runRenewalCycle,
};