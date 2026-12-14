import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDb } from "../db.js";
import { authenticateUser } from "./auth.js";
import { requireAdminApiKey } from "../middleware/adminAuth.js";

const router = Router();

// ------------------------------------------------------------------
// Minimal PDF writer (no dependencies) — builds a single-page A4 PDF
// from a list of positioned Helvetica text lines.
// ------------------------------------------------------------------
const A4 = { width: 595.28, height: 841.89 }; // 72 dpi points

function escapePdfText(text) {
  return String(text)
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)")
    // eslint-disable-next-line no-control-regex
    .replace(/[^\x20-\x7E]/g, "?");
}

function buildInvoicePdf(lines) {
  const content = lines
    .map(
      ({ text, x, y, size = 11, bold = false }) =>
        `BT /${bold ? "F2" : "F1"} ${size} Tf 1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm (${escapePdfText(text)}) Tj ET`,
    )
    .join("\n");

  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${A4.width} ${A4.height}] /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 4 0 R >>`,
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>",
  ];

  let pdf = "%PDF-1.4\n";
  const offsets = [];
  objects.forEach((body, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;
  return Buffer.from(pdf, "latin1");
}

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

const formatMoney = (amount, currency) =>
  `${currency === "USD" ? "$" : "\u20a6"}${Number(amount).toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;

const formatDate = (value) =>
  value instanceof Date && !Number.isNaN(value.getTime())
    ? value.toISOString().slice(0, 10)
    : String(value ?? "");

// GET /api/invoices/:id/pdf — download the invoice as an A4 PDF
router.get("/invoices/:id/pdf", authenticateUser, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: "Invalid invoice id" });
  }
  const invoice = await getDb()
    .collection("invoices")
    .findOne({ _id: new ObjectId(req.params.id), userId: req.user._id });
  if (!invoice) {
    return res.status(404).json({ error: "Invoice not found" });
  }

  const { width, height } = A4;
  const left = 50;
  const right = width - 50;
  const top = height - 60;
  const lines = [];
  let y = top;
  const text = (t, x = left, size = 11, bold = false) => {
    lines.push({ text: t, x, y, size, bold });
  };
  const gap = (amount) => {
    y -= amount;
  };

  text("PKLUSTERs", left, 20, true);
  text(`Invoice #${invoice.number}`, right - 110, 16, true);
  gap(18);
  text("PKLUSTERs Cloud Services", left, 10);
  gap(10);
  text(`Invoice date: ${formatDate(invoice.invoiceDate)}`, right - 180, 10);
  gap(14);
  text(`Due date: ${formatDate(invoice.dueDate)}`, right - 180, 10);
  gap(14);
  text(`Status: ${invoice.status}`, right - 180, 10);
  gap(34);

  text("Items", left, 12, true);
  gap(20);
  text("Description", left, 10, true);
  text("Amount", right - 70, 10, true);
  gap(18);

  for (const item of invoice.items || []) {
    text(String(item.description).slice(0, 80), left, 10);
    text(
      formatMoney(item.amount, item.currency || invoice.currency),
      right - 70,
      10,
    );
    gap(16);
  }
  gap(6);
  text("Sub Total", left, 10);
  text(formatMoney(invoice.subTotal, invoice.currency), right - 70, 10);
  gap(16);
  text(`${invoice.vatRate}% VAT`, left, 10);
  text(formatMoney(invoice.vat, invoice.currency), right - 70, 10);
  gap(16);
  text("Total", left, 12, true);
  text(formatMoney(invoice.total, invoice.currency), right - 70, 12, true);
  gap(24);

  if (invoice.equivalentAmount !== undefined && invoice.equivalentCurrency) {
    text(
      `Equivalent: ${formatMoney(invoice.equivalentAmount, invoice.equivalentCurrency)}`,
      left,
      9,
    );
    gap(14);
  }
  text("Thank you for your business.", left, 9);

  const pdf = buildInvoicePdf(lines);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="invoice-${invoice.number}.pdf"`,
  );
  res.send(pdf);
});

export { router as invoicesRouter };
