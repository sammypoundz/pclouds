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
  wrapText,
  textWidth,
  charWidth,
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

const INK = "0.13 0.13 0.13";
const GREY_FILL = "0.933 0.933 0.933";
const BORDER_GREY = "0.78 0.78 0.78";
const M = 42;

const PAYMENT_METHOD_LABELS = {
  paystack: "Paystack (card/bank transfer)",
  kobopoint: "KoboPoint bank transfer (PalmPay)",
};

function nextReceiptNumber() {
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  const suffix = Date.now().toString(36).toUpperCase();
  return `RCPT-${stamp}-${suffix}`;
}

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

  // Header band
  ops.push(
    drawRect({ x: 0, y: height - 70, w: width, h: 70, fill: "0.10 0.35 0.65" }),
  );
  ops.push(
    drawRect({ x: left, y: height - 54, w: 24, h: 24, fill: "1 1 1" }),
  );
  ops.push(
    drawText({ text: "P", x: left + 7.5, y: height - 47, size: 14, bold: true, color: "0.10 0.35 0.65" }),
  );
  ops.push(
    drawText({ text: "PKLUSTERs", x: left + 32, y: height - 48, size: 20, bold: true, color: "1 1 1" }),
  );
  T("PAYMENT RECEIPT", left, 13, true, "1 1 1", height - 66);
  T("Cloud Hosting  |  Domains  |  SSL Certificates", left, 8.5, false, "0.8 0.8 0.8", height - 56);

  TR(`Receipt #${receipt.receiptNumber}`, right - 10, 11, true, "1 1 1", height - 46);
  TR(formatDate(receipt.paymentDate), right - 10, 9, false, "0.9 0.9 0.9", height - 60);

  y = height - 100;

  // Customer info
  T("Receipt To", left, 11, true);
  y -= 16;
  T(user?.name || "Valued Customer", left, 10, true);
  y -= 13;
  T(user?.email || "", left, 9);
  y -= 26;

  // Receipt details band
  const bandH = 64;
  ops.push(
    drawRect({ x: left, y: y - bandH, w: contentW, h: bandH, fill: GREY_FILL, stroke: BORDER_GREY }),
  );
  T("Invoice", left + 10, 9.5, true, INK, y - 24);
  TR(invoice.number || "—", right - 10, 9.5, false, INK, y - 24);
  T("Transaction reference", left + 10, 9.5, true, INK, y - 38);
  TR(transaction.reference || "—", right - 10, 9.5, false, INK, y - 38);
  T("Payment method", left + 10, 9.5, true, INK, y - 52);
  const methodLabel =
    PAYMENT_METHOD_LABELS[transaction.gateway] || transaction.gateway || "—";
  TR(methodLabel, right - 10, 9.5, false, INK, y - 52);
  T("Payment status", left + 10, 9.5, true, INK, y - 66);
  TR("Paid", right - 10, 9.5, true, INK, y - 66);
  y -= bandH + 28;

  // Amount summary
  const sumW = 240;
  const sumRow = (label, value, bold, fill, size) => {
    const rowH = 22;
    if (fill) {
      ops.push(drawRect({ x: right - sumW, y: y - rowH, w: sumW, h: rowH, fill }));
    }
    T(label, right - sumW + 6, size, bold, INK, y - 11);
    TR(value, right - 6, size, bold, INK, y - 11);
    y -= rowH;
  };
  sumRow("Amount paid", formatMoney(receipt.amount, receipt.currency), true, GREY_FILL, 11);
  const balance = Math.max(0, (invoice.total || 0) - (receipt.amount || 0));
  sumRow("Outstanding balance", formatMoney(balance, invoice.currency || receipt.currency), balance > 0, null, 10);

  y -= 14;
  ensure(24);

  // Resource description
  T("Resource / subscription", left, 11, true);
  y -= 16;
  const desc = invoice.items?.[0]?.description || "Payment for invoice " + invoice.number;
  const descLines = wrapText(desc, 9.5, false, contentW - 16);
  for (const line of descLines) {
    T(line, left, 9.5);
    y -= 12;
  }

  y -= 24;

  // Footer
  const generated = formatDate(new Date());
  const pageCount = pages.length + 1;
  for (let i = 0; i < pages.length; i++) {
    pages[i] = [...pages[i], ...receiptFooterOps(generated, i + 1, pageCount, width)];
  }
  ops.push(...receiptFooterOps(generated, pageCount, pageCount, width));
  pages.push(ops);

  return buildInvoicePdf(pages);
}

function receiptFooterOps(generated, page, pageCount, width) {
  const genText = `PDF Generated on ${generated}`;
  const brand = `PKLUSTERs  |  www.pkluster.online  |  Page ${page} of ${pageCount}`;
  return [
    drawRect({ x: 0, y: 0, w: width, h: 28, fill: GREY_FILL }),
    drawText({ text: genText, x: width / 2 - textWidth(genText, 8.5) / 2, y: 17, size: 8.5, color: INK }),
    drawText({ text: brand, x: width / 2 - textWidth(brand, 7.5) / 2, y: 7, size: 7.5, color: "0.4 0.4 0.4" }),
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
};