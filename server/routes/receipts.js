// server/routes/receipts.js — Automated payment receipt generation & delivery
//
// Generates a PDF payment receipt and emails it to the customer whenever an
// invoice payment is confirmed (webhook or verified manual confirmation).
//
// Duplicate prevention: one receipt per payment transaction. Webhook retries
// find the existing receipt and do not create a new one or resend email.
import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDb } from "../db.js";
import { sendMail } from "../sendMail.js";
import {
  buildInvoicePdf,
  escapePdfText,
  drawText,
  drawRect,
  textWidth,
  A4,
  formatMoney,
  formatDate,
} from "./invoices.js";
import { authenticateUser } from "./auth.js";
import { requireAdminApiKey } from "../middleware/adminAuth.js";

const router = Router();

const FRONTEND_URL =
  (process.env.FRONTEND_URL || "https://pkluster.online")
    .split(",")[0]
    .trim()
    .replace(/\/+$/, "");

const INK = "0.13 0.13 0.13"; // #222222 charcoal
const NAVY = "0.10 0.35 0.65"; // brand blue accent
const GREY_FILL = "0.966 0.966 0.966"; // subtle light grey
const GREY_TEXT = "0.45 0.45 0.45"; // secondary text
const BORDER_GREY = "0.86 0.86 0.86"; // subtle divider
const GREEN = "0.13 0.55 0.21"; // PAID status green
const M = 48; // page margin
const BLUE_TINT = "0.93 0.96 1.00"; // very light blue tint for amount section

const PAYMENT_METHOD_LABELS = {
  paystack: "Paystack (card / bank transfer)",
  kobopoint: "KoboPoint bank transfer (PalmPay)",
};

function nextReceiptNumber() {
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const suffix = Date.now().toString(36).toUpperCase();
  return `RCPT-${stamp}-${suffix}`;
}

// ---------------------------------------------------------------------------
// Premium receipt PDF generator
// ---------------------------------------------------------------------------

function buildReceiptPdf(receipt, invoice, transaction, user) {
  const { width, height } = A4;
  const left = M;
  const right = width - M;
  const contentW = right - left;

  const pages = [];
  let ops = [];
  let y = height - M;

  const newPage = () => {
    pages.push(ops);
    ops = [];
    y = height - M;
    // draw header band on subsequent pages too
    receiptHeaderOps(ops, T, TR, width, left, receipt);
    y = height - 150; // start content below the repeated header
  };
  const ensure = (needed) => {
    if (y - needed < M + 40) newPage();
  };
  const T = (text, x, size = 10, bold = false, color = INK, yy = null) =>
    ops.push(drawText({ text, x, y: yy === null ? y : yy, size, bold, color }));
  const TR = (text, xRight, size = 10, bold = false, color = INK, yy = null) =>
    ops.push(
      drawText({
        text,
        x: xRight - textWidth(text, size, bold),
        y: yy === null ? y : yy,
        size,
        bold,
        color,
      }),
    );

  // ---- Page header (repeated on every page) -------------------------------
  receiptHeaderOps(ops, T, TR, width, left, receipt);
  y = height - 160;

  // ---- PAYMENT RECEIPT title block ----------------------------------------
  T("PAYMENT RECEIPT", left, 24, true, INK, height - 96);
  T("Official confirmation of payment.", left, 11, false, GREY_TEXT, height - 110);
  y = height - 145;

  // ---- Amount paid section (visual focal point) ---------------------------
  const amountSectionH = 96;
  ops.push(
    drawRect({
      x: left,
      y: y - amountSectionH,
      w: contentW,
      h: amountSectionH,
      fill: BLUE_TINT,
      stroke: BORDER_GREY,
    }),
  );
  T("AMOUNT RECEIVED", left + 16, 10, true, GREY_TEXT, y - 22);
  T(formatMoney(receipt.amount, receipt.currency), left + 16, 32, true, INK, y - 54);
  T("Payment status: PAID", left + 16, 10, true, GREEN, y - 80);
  y -= amountSectionH + 34;

  // ---- Customer information (BILL TO) -------------------------------------
  T("BILL TO", left, 11, true, GREY_TEXT);
  y -= 16;
  T(user?.name || "Valued Customer", left, 12, true, INK);
  y -= 14;
  if (user?.email) {
    T(user.email, left, 9.5, false, GREY_TEXT);
    y -= 12;
  }
  y -= 16;

  // ---- Payment details (two-column layout) --------------------------------
  const methodLabel =
    PAYMENT_METHOD_LABELS[transaction.gateway] || transaction.gateway || "—";
  const paidDate = formatDate(receipt.paymentDate);
  const balance = Math.max(0, (invoice.total || 0) - (receipt.amount || 0));
  const rows = [
    { label: "Receipt number", value: receipt.receiptNumber },
    { label: "Invoice number", value: invoice.number || "—" },
    { label: "Transaction reference", value: transaction.reference || "—" },
    { label: "Payment method", value: methodLabel },
    { label: "Payment date", value: paidDate },
    { label: "Payment status", value: "PAID" },
  ];

  const colGap = 30;
  const colW = (contentW - colGap) / 2;
  const rowH = 18;
  const detailsH = rows.length * rowH + 22;
  ops.push(
    drawRect({
      x: left,
      y: y - detailsH,
      w: contentW,
      h: detailsH,
      fill: GREY_FILL,
      stroke: BORDER_GREY,
    }),
  );
  let ry = y - 14;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const ryRow = ry - i * rowH - 10;
    const isBold = row.label === "Payment status" || row.label === "Receipt number";
    T(row.label, left + 16, 9, true, GREY_TEXT, ryRow);
    TR(row.value, right - 16, 9, isBold, INK, ryRow);
  }
  y -= detailsH + 30;

  // ---- Purchased resource -------------------------------------------------
  ensure(60);
  T("PURCHASED RESOURCE", left, 11, true, GREY_TEXT);
  y -= 16;
  const resourceName = invoice.items?.[0]?.description || "Payment for invoice " + invoice.number;
  T(resourceName, left, 11.5, true, INK);
  y -= 13;
  const billingCycle = invoice.billingPlan || (invoice.details?.billingCycle) || "—";
  const periodEnd = invoice.details?.billingPeriodEnd
    ? formatDate(invoice.details.billingPeriodEnd)
    : "—";
  T(`Billing cycle: ${billingCycle}`, left, 9, false, GREY_TEXT);
  y -= 11;
  T(`Billing period end: ${periodEnd}`, left, 9, false, GREY_TEXT);
  y -= 13;
  if (invoice.clusterId) {
    T(`Associated cluster: ${invoice.clusterId}`, left, 9, false, GREY_TEXT);
    y -= 13;
  }
  y -= 12;

  // ---- Payment summary ----------------------------------------------------
  ensure(60);
  const sumH = 44;
  ops.push(
    drawRect({
      x: left,
      y: y - sumH,
      w: contentW,
      h: sumH,
      fill: "1 1 1",
      stroke: BORDER_GREY,
    }),
  );
  T("Amount paid", left + 16, 9, false, GREY_TEXT, y - 16);
  TR(formatMoney(receipt.amount, receipt.currency), right - 16, 10, true, INK, y - 16);
  T("Outstanding balance", left + 16, 9, false, GREY_TEXT, y - 30);
  const balanceColor = balance > 0 ? GREY_TEXT : GREEN;
  TR(formatMoney(balance, invoice.currency || receipt.currency), right - 16, 10, true, balanceColor, y - 30);
  y -= sumH + 30;

  // ---- Footer -------------------------------------------------------------
  ensure(50);
  const generated = formatDate(new Date());
  const pageCount = pages.length + 1;
  for (let i = 0; i < pages.length; i++) {
    pages[i] = [...pages[i], ...receiptFooterOps(generated, i + 1, pageCount, width, left, right)];
  }
  ops.push(...receiptFooterOps(generated, pageCount, pageCount, width, left, right));
  pages.push(ops);

  return buildInvoicePdf(pages);
}

function receiptHeaderOps(ops, T, TR, width, left, receipt) {
  const height = A4.height;
  // Brand bar
  ops.push(
    drawRect({ x: 0, y: height - 70, w: width, h: 70, fill: NAVY }),
  );
  // Logo mark
  ops.push(
    drawRect({ x: left, y: height - 52, w: 24, h: 24, fill: "1 1 1" }),
  );
  ops.push(
    drawText({ text: "P", x: left + 7.5, y: height - 45, size: 14, bold: true, color: NAVY }),
  );
  ops.push(
    drawText({ text: "PKLUSTERs", x: left + 32, y: height - 46, size: 18, bold: true, color: "1 1 1" }),
  );
  ops.push(
    drawText({ text: "Cloud Hosting  |  Domains  |  SSL Certificates", x: left + 32, y: height - 60, size: 8, color: "0.8 0.8 0.8" }),
  );
  // Right side: receipt meta
  TR(`Receipt #${receipt.receiptNumber}`, width - M - 10, 11, true, "1 1 1", height - 42);
  TR(formatDate(receipt.paymentDate), width - M - 10, 9, false, "0.9 0.9 0.9", height - 56);
  // PAID badge
  const badgeLabel = "PAID";
  const badgeWidth = textWidth(badgeLabel, 8, true) + 20;
  const badgeH = 18;
  const badgeX = width - M - badgeWidth;
  const badgeY = height - 74;
  ops.push(
    drawRect({ x: badgeX, y: badgeY, w: badgeWidth, h: badgeH, fill: GREEN }),
  );
  ops.push(
    drawText({
      text: badgeLabel,
      x: badgeX + (badgeWidth - textWidth(badgeLabel, 8, true)) / 2,
      y: badgeY + 5,
      size: 8,
      bold: true,
      color: "1 1 1",
    }),
  );
}

function receiptFooterOps(generated, page, pageCount, width, left, right) {
  const genText = `PDF generated on ${generated} — Official payment receipt`;
  const brand = `PKLUSTERs  |  www.pkluster.online  |  Page ${page} of ${pageCount}`;
  const lineY = 34;
  return [
    drawRect({ x: left, y: lineY, w: right - left, h: 0.5, fill: BORDER_GREY }),
    drawText({ text: genText, x: left, y: lineY - 14, size: 8, color: GREY_TEXT }),
    drawText({ text: brand, x: right - textWidth(brand, 8), y: lineY - 14, size: 8, color: GREY_TEXT }),
    drawText({ text: "Thank you for choosing PClouds.", x: left, y: lineY - 28, size: 8.5, color: GREY_TEXT }),
  ];
}

// ---------------------------------------------------------------------------
// Receipt creation (idempotent per transaction)
// ---------------------------------------------------------------------------

async function createPaymentReceipt(db, invoice, transaction, user) {
  // Duplicate prevention: one receipt per payment transaction.
  const existing = await db.collection("receipts").findOne({
    transactionId: transaction.reference,
  });
  if (existing) {
    return { receipt: existing, created: false, reason: "duplicate" };
  }

  const receipt = {
    receiptNumber: nextReceiptNumber(),
    invoiceId: invoice._id,
    invoiceNumber: invoice.number,
    transactionId: transaction.reference,
    userId: invoice.userId,
    amount: Number(transaction.amount),
    currency: transaction.currency || invoice.currency,
    paymentMethod: transaction.gateway || "unknown",
    paymentDate: transaction.paidAt ? new Date(transaction.paidAt) : new Date(),
    status: "paid",
    emailSent: false,
    emailSentAt: null,
    emailError: null,
    pdfGeneratedAt: new Date(),
    createdAt: new Date(),
  };

  const result = await db.collection("receipts").insertOne(receipt);
  return { receipt: { ...receipt, _id: result.insertedId }, created: true, reason: null };
}

async function generateAndStoreReceiptPdf(db, receipt, invoice, transaction, user) {
  const pdfBuffer = buildReceiptPdf(receipt, invoice, transaction, user);
  const pdfBase64 = pdfBuffer.toString("base64");

  await db.collection("receipts").updateOne(
    { _id: receipt._id },
    { $set: { pdfBase64, pdfGeneratedAt: new Date() } },
  );
  return pdfBase64;
}

async function sendReceiptEmail(user, receipt, invoice, pdfBase64) {
  const subject = `Payment Received – PClouds Receipt ${receipt.receiptNumber}`;
  const body = `
    <h1 style="margin:0 0 12px;font-size:22px">Payment received</h1>
    <p>Hello ${user.name || "customer"},</p>
    <p>Thank you for your payment. Your payment has been successfully confirmed.</p>
    <table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px">
      <tr><td style="padding:6px 0;color:#737373">Receipt number</td><td style="padding:6px 0;text-align:right"><strong>${receipt.receiptNumber}</strong></td></tr>
      <tr><td style="padding:6px 0;color:#737373">Invoice number</td><td style="padding:6px 0;text-align:right"><strong>${invoice.number}</strong></td></tr>
      <tr><td style="padding:6px 0;color:#737373">Transaction reference</td><td style="padding:6px 0;text-align:right"><strong>${transaction.reference || "—"}</strong></td></tr>
      <tr><td style="padding:6px 0;color:#737373">Amount paid</td><td style="padding:6px 0;text-align:right"><strong>${formatMoney(receipt.amount, receipt.currency)}</strong></td></tr>
      <tr><td style="padding:6px 0;color:#737373">Payment date</td><td style="padding:6px 0;text-align:right"><strong>${formatDate(receipt.paymentDate)}</strong></td></tr>
      <tr><td style="padding:6px 0;color:#737373">Payment method</td><td style="padding:6px 0;text-align:right">${receipt.paymentMethod}</td></tr>
    </table>
    <p>The attached PDF is your official payment receipt. You can also view and download it from your dashboard.</p>
    <p style="margin:26px 0">
      <a href="${FRONTEND_URL}/dashboard/invoices" style="display:inline-block;padding:12px 19px;border-radius:8px;background:#815ce0;color:#fff;text-decoration:none;font-weight:700">Open your dashboard</a>
    </p>
    <p style="color:#737373;font-size:13px">If the button does not work, visit <a href="${FRONTEND_URL}/dashboard/invoices" style="color:#6847c7">${FRONTEND_URL}/dashboard/invoices</a>.</p>
  `;
  return sendMail({
    to: user.email,
    subject,
    template: "generic",
    recipientName: user.name,
    body,
    attachments: [
      {
        filename: `receipt-${receipt.receiptNumber}.pdf`,
        base64: pdfBase64,
      },
    ],
  });
}

// Public API: generate a receipt for a confirmed payment. Idempotent.
async function createReceiptForPayment(invoice, transaction, user) {
  const db = getDb();
  const result = await createPaymentReceipt(db, invoice, transaction, user);
  if (!result.created) {
    return result;
  }

  let pdfBase64 = null;
  try {
    pdfBase64 = await generateAndStoreReceiptPdf(
      db,
      result.receipt,
      invoice,
      transaction,
      user,
    );
  } catch (err) {
    console.error(`Receipt PDF generation failed for ${result.receipt.receiptNumber}:`, err.message);
  }

  let emailResult = null;
  if (pdfBase64) {
    try {
      emailResult = await sendReceiptEmail(user, result.receipt, invoice, pdfBase64);
      await db.collection("receipts").updateOne(
        { _id: result.receipt._id },
        { $set: { emailSent: Boolean(emailResult?.success), emailSentAt: new Date(), emailError: emailResult?.success ? null : emailResult?.error } },
      );
    } catch (err) {
      console.error(`Receipt email failed for ${result.receipt.receiptNumber}:`, err.message);
      await db.collection("receipts").updateOne(
        { _id: result.receipt._id },
        { $set: { emailSent: false, emailError: err.message } },
      );
    }
  }

  return { receipt: result.receipt, created: true, pdfBase64, emailResult };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

// List the authenticated user's receipts.
router.get("/receipts", authenticateUser, async (req, res) => {
  try {
    const db = getDb();
    const receipts = await db
      .collection("receipts")
      .find({ userId: req.user._id })
      .sort({ createdAt: -1 })
      .toArray();
    res.json({ receipts });
  } catch (err) {
    console.error("List receipts failed:", err);
    res.status(500).json({ error: "Could not list receipts" });
  }
});

// Download a receipt PDF (owner or admin).
router.get("/receipts/:id/pdf", authenticateUser, async (req, res) => {
  try {
    if (!ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ error: "Invalid receipt id" });
    }
    const db = getDb();
    const receipt = await db.collection("receipts").findOne({ _id: new ObjectId(req.params.id) });
    if (!receipt) return res.status(404).json({ error: "Receipt not found" });
    // Owner or admin check
    const isOwner = receipt.userId.equals(req.user._id);
    const isAdmin = req.user.accountType === "developer" || req.user.email?.includes("admin");
    if (!isOwner && !isAdmin) {
      return res.status(403).json({ error: "Forbidden" });
    }
    if (!receipt.pdfBase64) {
      return res.status(404).json({ error: "Receipt PDF not available" });
    }
    const buffer = Buffer.from(receipt.pdfBase64, "base64");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="receipt-${receipt.receiptNumber}.pdf"`);
    res.send(buffer);
  } catch (err) {
    console.error("Receipt PDF download failed:", err);
    res.status(500).json({ error: "Could not download receipt PDF" });
  }
});

// Resend a receipt email (admin only).
router.post(
  "/receipts/:id/resend",
  authenticateUser,
  requireAdminApiKey,
  async (req, res) => {
    try {
      if (!ObjectId.isValid(req.params.id)) {
        return res.status(400).json({ error: "Invalid receipt id" });
      }
      const db = getDb();
      const receipt = await db.collection("receipts").findOne({ _id: new ObjectId(req.params.id) });
      if (!receipt) return res.status(404).json({ error: "Receipt not found" });

      const invoice = await db.collection("invoices").findOne({ _id: receipt.invoiceId });
      const transaction = await db.collection("transactions").findOne({ reference: receipt.transactionId });
      const user = await db.collection("users").findOne({ _id: receipt.userId });
      if (!invoice || !transaction || !user) {
        return res.status(404).json({ error: "Related records not found" });
      }

      let pdfBase64 = receipt.pdfBase64;
      if (!pdfBase64) {
        pdfBase64 = await generateAndStoreReceiptPdf(db, receipt, invoice, transaction, user);
      }

      const emailResult = await sendReceiptEmail(user, receipt, invoice, pdfBase64);
      await db.collection("receipts").updateOne(
        { _id: receipt._id },
        { $set: { emailSent: Boolean(emailResult?.success), emailSentAt: new Date(), emailError: emailResult?.success ? null : emailResult?.error } },
      );
      res.json({ ok: true, emailSent: Boolean(emailResult?.success) });
    } catch (err) {
      console.error("Receipt resend failed:", err);
      res.status(500).json({ error: "Could not resend receipt" });
    }
  },
);

export {
  router as receiptsRouter,
  createReceiptForPayment,
  buildReceiptPdf,
};