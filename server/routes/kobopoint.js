// server/routes/kobopoint.js — KoboPoint dynamic virtual account invoice payments
//
// Flow:
//   1. Frontend calls POST /api/payments/kobopoint/initialize with { invoiceId }.
//   2. Backend calls KoboPoint POST /v1/virtual-accounts to create a dynamic
//      virtual account (PalmPay, bank code 100033) for the invoice amount (NGN).
//   3. Frontend displays the bank details so the customer can transfer.
//   4. KoboPoint POSTs to /api/payments/kobopoint/webhook when funds arrive.
//   5. Webhook verifies the HMAC-SHA256 signature, dedupes, matches the order by
//      account number + amount, and marks the invoice paid.
import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDb } from "../db.js";
import { authenticateUser } from "./auth.js";
import { recordTransaction, markInvoicePaid } from "./payments.js";

const router = Router();

const KOBOPOINT_SECRET = process.env.KOBOPOINT_SECRET_KEY;
const KOBOPOINT_API_KEY = process.env.KOBOPOINT_API_KEY;
const KOBOPOINT_BUSINESS_ID = process.env.KOBOPOINT_BUSINESS_ID;
const KOBOPOINT_API = process.env.KOBOPOINT_BASE_URL || "https://app.kobopoint.com/api";

// Default receiving bank per the KoboPoint integration guide: PalmPay (100033).
const DEFAULT_BANK_CODE = "100033";

const BILLING_PLANS = {
  monthly: { label: "Monthly", months: 1 },
  quarterly: { label: "Quarterly", months: 3 },
  biannual: { label: "Twice Yearly", months: 6 },
  annual: { label: "Yearly", months: 12 },
};
const PLAN_NAMES = new Set(Object.keys(BILLING_PLANS));

function kobopointHeaders() {
  if (!KOBOPOINT_SECRET || !KOBOPOINT_API_KEY || !KOBOPOINT_BUSINESS_ID) {
    throw new Error("KoboPoint credentials are not configured on the server");
  }
  return {
    Authorization: `Bearer ${KOBOPOINT_SECRET}`,
    "x-business-id": KOBOPOINT_BUSINESS_ID,
    "api-key": KOBOPOINT_API_KEY,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
}

// Resolve the NGN amount to charge (mirrors Paystack logic). KoboPoint expects
// the amount in Naira (e.g. 1500 = ₦1,500), not kobo.
function getKoboPointNgnCharge(invoice, billingPlan) {
  const months = BILLING_PLANS[billingPlan]?.months;
  if (!months) return null;

  const ngnBaseAmount =
    invoice.currency === "NGN"
      ? invoice.total
      : invoice.currency === "USD" &&
          invoice.equivalentCurrency === "NGN" &&
          Number.isFinite(invoice.equivalentAmount)
        ? invoice.equivalentAmount
        : null;
  if (!Number.isFinite(ngnBaseAmount) || ngnBaseAmount <= 0) return null;

  const charge =
    invoice.annualPeriodTotal === true ? ngnBaseAmount : ngnBaseAmount * months;
  const roundedCharge = Math.round((charge + Number.EPSILON) * 100) / 100;
  return Number.isFinite(roundedCharge) && roundedCharge > 0
    ? roundedCharge
    : null;
}

// ---------------------------------------------------------------------------
// POST /api/payments/kobopoint/initialize
// Body: { invoiceId, billingPlan?, phoneNumber? }
// ---------------------------------------------------------------------------
router.post("/payments/kobopoint/initialize", authenticateUser, async (req, res) => {
  try {
    const {
      invoiceId,
      billingPlan: requestedBillingPlan,
      phoneNumber,
    } = req.body || {};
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
      return res.status(400).json({
        error: "This invoice covers one annual billing period; select the annual plan.",
      });
    }

    const chargeTotal = getKoboPointNgnCharge(invoice, billingPlan);
    if (chargeTotal === null) {
      return res.status(400).json({
        error: "Invoice has no valid NGN amount for this billing plan. Contact billing before payment.",
      });
    }

    const months = BILLING_PLANS[billingPlan].months;
    // Idempotent per invoice + plan: re-sending the same externalReference
    // returns the same virtual account from KoboPoint instead of creating a
    // duplicate bank account on every click/refresh.
    const reference = `INV-${invoice.number}-${billingPlan}`
      .replace(/[^A-Za-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "");

    // Reuse an existing pending virtual account for this invoice/amount so a
    // retry does not call KoboPoint again or mint a second account.
    const existing = await getDb()
      .collection("transactions")
      .findOne(
        {
          invoiceId: invoice._id,
          gateway: "kobopoint",
          status: "pending",
          amount: chargeTotal,
          "kobopoint.accountNumber": { $exists: true, $ne: "" },
        },
        { sort: { createdAt: -1 } },
      );
    if (existing) {
      await getDb()
        .collection("invoices")
        .updateOne(
          { _id: invoice._id },
          { $set: { billingPlan, billingMonths: months, updatedAt: new Date() } },
        );
      return res.json({
        reference: existing.reference,
        amount: existing.amount,
        currency: "NGN",
        bankCode: existing.kobopoint.bankCode,
        bankName: existing.kobopoint.bankName,
        accountNumber: existing.kobopoint.accountNumber,
        accountName: existing.kobopoint.accountName,
        reservedAccountId: existing.kobopoint.reservedAccountId,
        billingPlan,
        months,
      });
    }

    if (!KOBOPOINT_SECRET || !KOBOPOINT_API_KEY || !KOBOPOINT_BUSINESS_ID) {
      return res.status(500).json({
        error: "KoboPoint credentials are not configured on the server",
      });
    }

    const customerName =
      req.user.name || req.user.email?.split("@")[0] || "Customer";
    // KoboPoint requires phoneNumber when creating a customer inline, but
    // users in this app have no phone on file — the checkout page collects
    // it and sends it here; a previously saved number is used as fallback.
    const requestedPhone =
      typeof phoneNumber === "string" ? phoneNumber.trim() : "";
    const customerPhone =
      requestedPhone || req.user.phoneNumber || req.user.phone || "";
    const phoneDigits = customerPhone.replace(/\D/g, "");
    if (!customerPhone || phoneDigits.length < 7 || phoneDigits.length > 15) {
      return res.status(400).json({
        error: "A valid phone number is required to pay with KoboPoint bank transfer.",
      });
    }

    let data;
    try {
      const response = await fetch(`${KOBOPOINT_API}/v1/virtual-accounts`, {
        method: "POST",
        headers: kobopointHeaders(),
        body: JSON.stringify({
          name: customerName,
          email: req.user.email,
          phoneNumber: customerPhone,
          bankCode: [DEFAULT_BANK_CODE],
          businessId: KOBOPOINT_BUSINESS_ID,
          accountType: "dynamic",
          amount: chargeTotal,
          externalReference: reference,
        }),
      });
      const responseText = await response.text();
      try {
        data = JSON.parse(responseText);
      } catch {
        data = {};
      }
      if (!response.ok || (data.status && data.status !== "success")) {
        console.error("KoboPoint initialize failed:", response.status, responseText);
        return res
          .status(502)
          .json({ error: data.message || "KoboPoint initialization failed" });
      }
    } catch (err) {
      console.error("KoboPoint initialize request error:", err);
      return res.status(502).json({ error: "KoboPoint initialization failed" });
    }

    const bankAccount = data.bankAccounts?.[0];
    if (!bankAccount || !bankAccount.accountNumber) {
      console.error("KoboPoint returned no bank account:", JSON.stringify(data));
      return res.status(502).json({ error: "KoboPoint did not return a virtual account" });
    }

    // Remember the plan so verification/webhook can generate the right follow-up invoice.
    await getDb()
      .collection("invoices")
      .updateOne(
        { _id: invoice._id },
        { $set: { billingPlan, billingMonths: months, updatedAt: new Date() } },
      );
    await recordTransaction({
      invoice: { ...invoice, total: chargeTotal, currency: "NGN" },
      gateway: "kobopoint",
      gatewayData: {
        reservedAccountId: bankAccount.Reserved_Account_Id,
        accountNumber: bankAccount.accountNumber,
        accountName: bankAccount.accountName,
        bankName: bankAccount.bankName,
        bankCode: bankAccount.bankCode,
      },
      status: "pending",
      reference,
    });
    // Save the phone for next time so repeat checkouts are prefilled and
    // do not need to ask again.
    await getDb()
      .collection("users")
      .updateOne(
        { _id: req.user._id },
        { $set: { phoneNumber: customerPhone, updatedAt: new Date() } },
      );

    res.json({
      reference,
      amount: chargeTotal,
      currency: "NGN",
      bankCode: bankAccount.bankCode,
      bankName: bankAccount.bankName,
      accountNumber: bankAccount.accountNumber,
      accountName: bankAccount.accountName,
      reservedAccountId: bankAccount.Reserved_Account_Id,
      billingPlan,
      months,
    });
  } catch (err) {
    console.error("payments/kobopoint/initialize error:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});
// ---------------------------------------------------------------------------
// GET /api/payments/kobopoint/verify/:reference
// ---------------------------------------------------------------------------
router.get(
  "/payments/kobopoint/verify/:reference",
  authenticateUser,
  async (req, res) => {
    try {
      const { reference } = req.params;
      const transaction = await getDb()
        .collection("transactions")
        .findOne({ reference, userId: req.user._id });
      if (!transaction) {
        return res.status(404).json({ error: "Transaction not found" });
      }
      res.json({ status: transaction.status, transaction });
    } catch (err) {
      console.error("payments/kobopoint/verify error:", err);
      res.status(500).json({ error: "Internal server error" });
    }
  },
);

// ---------------------------------------------------------------------------
// POST /api/payments/kobopoint/webhook
// NOTE: index.js mounts this with express.raw() so the exact body is available
// for HMAC signature verification.
// ---------------------------------------------------------------------------
router.post("/payments/kobopoint/webhook", async (req, res) => {
  try {
    const crypto = await import("node:crypto");
    const signature = req.headers["x-kobopoint-signature"];
    // index.js mounts this route with express.raw() so req.body is the exact
    // bytes KoboPoint signed. Fall back defensively so a mis-mounted parser
    // yields a 401 below instead of a TypeError from crypto.update(object).
    const raw = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.from(
          typeof req.body === "string"
            ? req.body
            : JSON.stringify(req.body ?? ""),
          "utf8",
        );

    if (!KOBOPOINT_SECRET) return res.status(500).end();
    const expected = crypto
      .createHmac("sha256", KOBOPOINT_SECRET)
      .update(raw)
      .digest("hex");
    const sigBuf = Buffer.from(
      String(signature ?? "").trim().toLowerCase(),
      "utf8",
    );
    const expBuf = Buffer.from(expected, "utf8");
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return res.status(401).json({ error: "Invalid signature" });
    }

    const payload = JSON.parse(raw.toString("utf8"));
    const { event, data } = payload;
    if (event !== "payment.success" || data?.status !== "success") {
      return res.status(200).json({ received: true });
    }

    // Dedupe: ignore webhooks we have already processed for this KoboPoint event.
    const koboReference = data.reference || data.transaction_id;
    if (!koboReference) return res.status(200).json({ received: true });
    const already = await getDb()
      .collection("transactions")
      .findOne({ "kobopoint.koboReference": koboReference });
    if (already) return res.status(200).json({ received: true });

    // Match the order by account number + amount (KoboPoint does not echo our
    // externalReference in the webhook payload).
    const accountNumber = data.customer?.account_number;
    if (!accountNumber) return res.status(200).json({ received: true });

    const transaction = await getDb()
      .collection("transactions")
      .findOne({
        gateway: "kobopoint",
        "kobopoint.accountNumber": accountNumber,
        status: "pending",
      });
    if (!transaction) return res.status(200).json({ received: true });

    // Compare in cents so float representation (1500 vs 1500.00) cannot
    // cause a spurious mismatch on an otherwise exact payment.
    const toCents = (v) => Math.round(Number(v) * 100);
    if (
      !Number.isFinite(Number(data.amount)) ||
      toCents(data.amount) !== toCents(transaction.amount)
    ) {
      console.error("KoboPoint amount mismatch:", data.amount, transaction.amount);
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
      gateway: "kobopoint",
      gatewayData: {
        reservedAccountId: transaction.kobopoint?.reservedAccountId,
        accountNumber: transaction.kobopoint?.accountNumber,
        accountName: transaction.kobopoint?.accountName,
        bankName: transaction.kobopoint?.bankName,
        bankCode: transaction.kobopoint?.bankCode,
        koboReference,
        transactionId: data.transaction_id,
        amount: data.amount,
        fee: data.fee,
        netAmount: data.net_amount,
        reference: data.reference,
        senderName: data.customer?.sender_name,
        senderAccount: data.customer?.sender_account,
        senderBank: data.customer?.sender_bank,
        narration: data.narration,
      },
      status: "success",
      reference: transaction.reference,
    });

    if (transaction.invoiceId) {
      const invoiceDoc = await getDb()
        .collection("invoices")
        .findOne({ _id: transaction.invoiceId });
      // Skip if already paid via another gateway/attempt — the payment is
      // still recorded above, but marking paid again would spawn a second
      // follow-up invoice. markInvoicePaid also guards atomically.
      if (invoiceDoc && invoiceDoc.status !== "paid") {
        await markInvoicePaid(invoiceDoc, transaction.reference, "kobopoint");
      }
    }

    res.status(200).json({ received: true });
  } catch (err) {
    console.error("payments/kobopoint/webhook error:", err);
    res.status(500).end();
  }
});

export { router as kobopointRouter };
