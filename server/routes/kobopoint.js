// server/routes/kobopoint.js — KoboPoint dynamic virtual account invoice payments
//
// Flow:
//   1. Frontend calls POST /api/payments/kobopoint/initialize with { invoiceId }.
//   2. Backend calls KoboPoint POST /v1/virtual-accounts to create a dynamic
//      virtual account (PalmPay, bank code 100033) for the invoice amount (NGN).
//   3. Frontend displays the bank details so the customer can transfer.
//   4. KoboPoint POSTs to /api/payments/kobopoint/webhook when funds arrive.
//   5. Webhook verifies the HMAC signature, dedupes, matches the order by
//      account number / virtual account id / account name + amount, and marks
//      the invoice paid. The verify endpoint also reconciles against
//      KoboPoint's transaction list as a safety net if a webhook is missed.
import { Router } from "express";
import { ObjectId } from "mongodb";
import { createHmac, timingSafeEqual } from "node:crypto";
import { getDb } from "../db.js";
import { authenticateUser } from "./auth.js";
import { recordTransaction, markInvoicePaid } from "./payments.js";
import { createReceiptForPayment } from "./receipts.js";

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
// Provider payload helpers. The actual KoboPoint payloads differ from the
// integration guide's examples in places (snake_case fields, string amounts,
// no customer.account_number — credits carry virtual_account_id and
// metadata.virtual_account_name instead), so every lookup accepts all known
// variants instead of trusting one documented shape.
// ---------------------------------------------------------------------------
const toCents = (v) => Math.round(Number(v) * 100);

function timingSafeStringEq(a, b) {
  const ab = Buffer.from(String(a), "utf8");
  const bb = Buffer.from(String(b), "utf8");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function verifyKoboSignature(raw, signature) {
  if (!KOBOPOINT_SECRET || signature == null) return false;
  const provided = String(
    Array.isArray(signature) ? signature[0] : signature,
  ).trim();
  const bare = provided.replace(/^(sha256|sha512)=/i, "");
  if (!bare) return false;
  for (const algo of ["sha256", "sha512"]) {
    const hex = createHmac(algo, KOBOPOINT_SECRET).update(raw).digest("hex");
    if (timingSafeStringEq(bare.toLowerCase(), hex)) return true;
    const b64 = createHmac(algo, KOBOPOINT_SECRET).update(raw).digest("base64");
    if (timingSafeStringEq(bare, b64)) return true;
  }
  return false;
}

const koboAmount = (d) => d?.amount ?? d?.gross_amount ?? d?.total_amount;
const koboReference = (d) =>
  d?.reference || d?.transaction_id || d?.transaction_ref || null;
function koboAccountNumber(d) {
  return (
    d?.customer?.account_number ||
    d?.recipient_account_number ||
    d?.account_number ||
    d?.virtual_account?.account_number ||
    d?.metadata?.account_number ||
    null
  );
}
function koboVirtualAccountId(d) {
  return d?.virtual_account_id ?? d?.virtualAccountId ?? null;
}
function koboAccountName(d) {
  return (
    d?.metadata?.virtual_account_name ||
    d?.virtual_account_name ||
    d?.recipient_account_name ||
    d?.account_name ||
    d?.customer?.account_name ||
    null
  );
}
function isKoboSuccess(d, envelopeStatus) {
  if (!d || typeof d !== "object") return false;
  if (d.is_refunded === 1 || d.is_refunded === true) return false;
  if (
    typeof d.refund_status === "string" &&
    d.refund_status !== "not_refunded"
  ) {
    return false;
  }
  if (d.type && d.type !== "credit") return false;
  if (d.status !== undefined) {
    return d.status === "success" || d.status === true;
  }
  return envelopeStatus === true || envelopeStatus === "success";
}

function koboRowMatchesTransaction(d, transaction) {
  const acct = koboAccountNumber(d);
  if (
    acct &&
    transaction.kobopoint?.accountNumber &&
    String(acct) === String(transaction.kobopoint.accountNumber)
  ) {
    return true;
  }
  const vaId = koboVirtualAccountId(d);
  if (
    vaId != null &&
    transaction.kobopoint?.virtualAccountId != null &&
    String(vaId) === String(transaction.kobopoint.virtualAccountId)
  ) {
    return true;
  }
  const name = koboAccountName(d);
  if (
    name &&
    transaction.kobopoint?.accountName &&
    name === transaction.kobopoint.accountName
  ) {
    return true;
  }
  return false;
}

async function findPendingKoboTransaction(d) {
  const conds = [];
  const acct = koboAccountNumber(d);
  if (acct) conds.push({ "kobopoint.accountNumber": String(acct) });
  const vaId = koboVirtualAccountId(d);
  if (vaId != null) {
    conds.push({ "kobopoint.virtualAccountId": { $in: [vaId, String(vaId)] } });
  }
  const name = koboAccountName(d);
  if (name) conds.push({ "kobopoint.accountName": name });
  if (!conds.length) return null;
  return getDb()
    .collection("transactions")
    .findOne(
      { gateway: "kobopoint", status: "pending", $or: conds },
      { sort: { createdAt: -1 } },
    );
}

async function settleKoboTransaction(transaction, d) {
  const ref = koboReference(d);
  if (ref) {
    const already = await getDb()
      .collection("transactions")
      .findOne({ "kobopoint.koboReference": String(ref) });
    if (already) return { settled: false, reason: "duplicate" };
  }
  const amount = koboAmount(d);
  if (
    !Number.isFinite(Number(amount)) ||
    toCents(amount) !== toCents(transaction.amount)
  ) {
    console.error(
      "KoboPoint amount mismatch: provider",
      amount,
      "expected",
      transaction.amount,
      "reference",
      transaction.reference,
    );
    return { settled: false, reason: "amount-mismatch" };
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
      reservedAccountId: transaction.kobopoint?.reservedAccountId ?? null,
      virtualAccountId:
        koboVirtualAccountId(d) ?? transaction.kobopoint?.virtualAccountId ?? null,
      accountNumber: koboAccountNumber(d) || transaction.kobopoint?.accountNumber,
      accountName: koboAccountName(d) || transaction.kobopoint?.accountName,
      bankName: transaction.kobopoint?.bankName,
      bankCode: transaction.kobopoint?.bankCode,
      koboReference: ref ? String(ref) : null,
      transactionId: d.transaction_id || d.transaction_ref || null,
      amount,
      fee: d.fee ?? d.total_fee,
      netAmount: d.net_amount,
      reference: d.reference,
      senderName:
        d.metadata?.sender_name || d.customer?.sender_name || d.sender_name,
      senderAccount:
        d.metadata?.sender_account || d.customer?.sender_account,
      senderBank: d.metadata?.sender_bank || d.customer?.sender_bank,
      narration: d.metadata?.narration || d.narration || d.description,
    },
    status: "success",
    reference: transaction.reference,
  });

  let nextInvoice = null;
  if (transaction.invoiceId) {
    const invoiceDoc = await getDb()
      .collection("invoices")
      .findOne({ _id: transaction.invoiceId });
    // Skip if already paid via another gateway/attempt — the payment is
    // still recorded above, but marking paid again would spawn a second
    // follow-up invoice. markInvoicePaid also guards atomically.
    if (invoiceDoc && invoiceDoc.status !== "paid") {
      nextInvoice = await markInvoicePaid(
        invoiceDoc,
        transaction.reference,
        "kobopoint",
      );
      // Generate and send payment receipt (idempotent per transaction)
      try {
        const koboUser = await getDb()
          .collection("users")
          .findOne({ _id: transaction.userId });
        if (koboUser) {
          const updatedTx = await getDb()
            .collection("transactions")
            .findOne({ reference: transaction.reference });
          if (updatedTx) {
            await createReceiptForPayment(invoiceDoc, updatedTx, koboUser).catch((err) =>
              console.error(`KoboPoint receipt failed for ${transaction.reference}:`, err.message),
            );
          }
        }
      } catch (err) {
        console.error(`KoboPoint receipt lookup failed for ${transaction.reference}:`, err.message);
      }
    }
  }
  return { settled: true, nextInvoice };
}

async function fetchKoboTransactions() {
  const res = await fetch(`${KOBOPOINT_API}/v1/transactions`, {
    headers: kobopointHeaders(),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`KoboPoint transactions HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  const data = JSON.parse(text);
  const rows = Array.isArray(data?.data)
    ? data.data
    : Array.isArray(data)
      ? data
      : data?.data?.data;
  return Array.isArray(rows) ? rows : [];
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
    // The VA id arrives under different keys depending on the response
    // shape (guide: Reserved_Account_Id; transactions: virtual_account_id).
    const virtualAccountId =
      bankAccount.virtual_account_id ??
      bankAccount.virtualAccountId ??
      bankAccount.Reserved_Account_Id ??
      bankAccount.reserved_account_id ??
      bankAccount.id ??
      null;
    await recordTransaction({
      invoice: { ...invoice, total: chargeTotal, currency: "NGN" },
      gateway: "kobopoint",
      gatewayData: {
        reservedAccountId:
          bankAccount.Reserved_Account_Id ??
          bankAccount.reserved_account_id ??
          virtualAccountId,
        virtualAccountId,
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
      reservedAccountId:
        bankAccount.Reserved_Account_Id ??
        bankAccount.reserved_account_id ??
        virtualAccountId,
      virtualAccountId,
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
      if (transaction.status !== "pending") {
        return res.json({ status: transaction.status, transaction });
      }
      // Reconcile against KoboPoint itself: if a webhook was missed or
      // mis-shaped, a credited payment still shows in their transactions
      // list, so polling from the checkout can settle it here.
      try {
        if (KOBOPOINT_SECRET && KOBOPOINT_API_KEY && KOBOPOINT_BUSINESS_ID) {
          const rows = await fetchKoboTransactions();
          for (const row of rows) {
            if (!isKoboSuccess(row) || !koboRowMatchesTransaction(row, transaction)) {
              continue;
            }
            const { settled, nextInvoice } = await settleKoboTransaction(
              transaction,
              row,
            );
            if (settled) {
              const updated = await getDb()
                .collection("transactions")
                .findOne({ _id: transaction._id });
              return res.json({
                status: "success",
                transaction: updated,
                nextInvoiceNumber: nextInvoice?.number || null,
              });
            }
          }
        }
      } catch (err) {
        console.error("KoboPoint reconcile on verify failed:", err.message);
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
    if (!verifyKoboSignature(raw, signature)) {
      const provided = String(
        Array.isArray(signature) ? signature[0] ?? "" : signature ?? "",
      );
      console.error(
        "KoboPoint webhook invalid signature: headerPresent=%s providedLen=%s " +
          "providedPrefix=%s sha256HexPrefix=%s bodyLen=%s",
        Boolean(provided),
        provided.length,
        provided.slice(0, 12),
        createHmac("sha256", KOBOPOINT_SECRET).update(raw).digest("hex").slice(0, 12),
        raw.length,
      );
      return res.status(401).json({ error: "Invalid signature" });
    }

    let payload;
    try {
      payload = JSON.parse(raw.toString("utf8"));
    } catch {
      console.error("KoboPoint webhook: unparseable JSON body");
      return res.status(200).json({ received: true });
    }
    // Real provider payloads nest the transaction under `data` with
    // snake_case fields (see the helpers above); accept flat payloads too.
    const d = payload?.data ?? payload;
    if (!isKoboSuccess(d, payload?.status)) {
      return res.status(200).json({ received: true });
    }

    const transaction = await findPendingKoboTransaction(d);
    if (!transaction) {
      console.error(
        "KoboPoint webhook: no pending transaction matched. keys=%s " +
          "virtualAccountId=%s accountName=%s amount=%s",
        Object.keys(d || {}).join(","),
        koboVirtualAccountId(d),
        koboAccountName(d),
        koboAmount(d),
      );
      return res.status(200).json({ received: true });
    }

    await settleKoboTransaction(transaction, d);
    res.status(200).json({ received: true });
  } catch (err) {
    console.error("payments/kobopoint/webhook error:", err);
    res.status(500).end();
  }
});

export { router as kobopointRouter };
