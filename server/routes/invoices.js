import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDb, getMongoClient } from "../db.js";
import { authenticateUser } from "./auth.js";
import { requireAdminApiKey } from "../middleware/adminAuth.js";

const router = Router();

// ------------------------------------------------------------------
// Minimal PDF writer (no dependencies) — builds a multi-page A4 PDF
// from positioned Helvetica text ops, filled rectangles and lines
// (used for table borders and section backgrounds).
// ------------------------------------------------------------------
const A4 = { width: 595.28, height: 841.89 }; // 72 dpi points

function escapePdfText(text) {
  return String(text)
    .replace(/[\u2013\u2014]/g, "-") // en/em dash -> hyphen
    .replace(/[\u2022\u00a9]/g, "-")
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)")
    // eslint-disable-next-line no-control-regex
    .replace(/[^\x20-\x7E]/g, "?");
}

// Approximate Helvetica advance widths (per font-size unit) for wrapping.
function charWidth(ch, bold) {
  const base = bold ? 1.08 : 1;
  if ("MWmw@".includes(ch)) return 0.85 * base;
  if ("iljI|!,.;:'`".includes(ch)) return 0.28 * base;
  if (ch >= "A" && ch <= "Z") return 0.7 * base;
  if (ch >= "0" && ch <= "9") return 0.556 * base;
  if (ch === " ") return 0.278 * base;
  return 0.55 * base;
}

const textWidth = (text, size, bold = false) =>
  String(text)
    .split("")
    .reduce((sum, ch) => sum + charWidth(ch, bold), 0) * size;

function wrapText(text, size, bold, maxWidth) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (textWidth(candidate, size, bold) <= maxWidth || !current) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [""];
}

// Takes an array of pages, each an array of raw content-stream ops.
function buildInvoicePdf(pages) {
  const pageCount = pages.length;
  const fontRegularNum = 3 + pageCount * 2;
  const fontBoldNum = fontRegularNum + 1;
  const kids = pages.map((_, i) => `${3 + i * 2} 0 R`).join(" ");

  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kids}] /Count ${pageCount} >>`,
  ];
  pages.forEach((ops, i) => {
    const pageNum = 3 + i * 2;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${A4.width} ${A4.height}] /Resources << /Font << /F1 ${fontRegularNum} 0 R /F2 ${fontBoldNum} 0 R >> >> /Contents ${pageNum + 1} 0 R >>`,
    );
    const content = ops.join("\n");
    objects.push(
      `<< /Length ${Buffer.byteLength(content, "latin1")} >>\nstream\n${content}\nendstream`,
    );
  });
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>");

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

// ---- drawing helpers (each returns a content-stream operator) ----
const drawText = ({ text, x, y, size = 10, bold = false, color = "0.13 0.13 0.13" }) =>
  `BT /${bold ? "F2" : "F1"} ${size} Tf ${color} rg 1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm (${escapePdfText(text)}) Tj ET`;

const drawRect = ({ x, y, w, h, fill = null, stroke = null, lineWidth = 0.75 }) => {
  const rect = `${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re`;
  if (fill && stroke) return `q ${fill} rg ${stroke} RG ${lineWidth} w ${rect} B Q`;
  if (fill) return `q ${fill} rg ${rect} f Q`;
  return `q ${stroke} RG ${lineWidth} w ${rect} S Q`;
};

// Filled parallelogram for the diagonal status ribbon.
const drawRibbon = ({ points, fill }) =>
  `q ${fill} rg ${points.map((p) => p.map((v) => v.toFixed(2)).join(" ")).join(" ")} m f Q`;

// Rotated bold text, used inside the ribbon.
const drawRotatedText = ({ text, x, y, size, angle = 45, color = "1 1 1" }) => {
  const rad = (angle * Math.PI) / 180;
  const c = Math.cos(rad).toFixed(4);
  const s = Math.sin(rad).toFixed(4);
  return `BT /F2 ${size} Tf ${color} rg ${c} ${s} ${-s} ${c} ${x.toFixed(2)} ${y.toFixed(2)} Tm (${escapePdfText(text)}) Tj ET`;
};

const INVOICE_STATUSES = new Set(["unpaid", "paid", "cancelled"]);
const CURRENCIES = new Set(["USD", "NGN"]);
export const VAT_RATE = 7.5;

const isRecord = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

// GET /api/invoices — list the authenticated user's invoices
router.get("/invoices", authenticateUser, async (req, res) => {
  const invoices = await getDb()
    .collection("invoices")
    .find({ userId: req.user._id, supersededByInvoiceId: { $exists: false } })
    .sort({ invoiceDate: -1 })
    .toArray();
  res.json({ invoices });
});

// GET /api/invoices/:id — fetch a single invoice (owner only)
router.get("/invoices/:id", authenticateUser, async (req, res) => {
  if (!ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ error: "Invalid invoice id" });
  }
  const invoice = await getDb()
    .collection("invoices")
    .findOne({
      _id: new ObjectId(req.params.id),
      userId: req.user._id,
      supersededByInvoiceId: { $exists: false },
    });
  if (!invoice) return res.status(404).json({ error: "Invoice not found" });
  res.json({ invoice });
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
    clusterId,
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
  const db = getDb();
  let ownerId;
  let linkedClusterId;
  const requestedOwnerId = userId !== undefined && ObjectId.isValid(userId)
    ? new ObjectId(userId)
    : null;
  if (clusterId !== undefined) {
    if (!ObjectId.isValid(clusterId)) {
      return res.status(400).json({ error: "Valid clusterId required" });
    }
    linkedClusterId = new ObjectId(clusterId);
    const cluster = await db.collection("clusters").findOne({
      _id: linkedClusterId,
      deletedAt: { $exists: false },
    });
    if (!cluster) return res.status(404).json({ error: "Cluster not found" });
    ownerId = cluster.ownerId;
    if (userId !== undefined && (!requestedOwnerId || !requestedOwnerId.equals(ownerId))) {
      return res.status(409).json({ error: "Invoice userId must match the cluster owner" });
    }
  } else {
    if (!ObjectId.isValid(userId)) {
      return res.status(400).json({ error: "Valid userId required" });
    }
    ownerId = new ObjectId(userId);
  }
  const ownerExists = await db
    .collection("users")
    .findOne({ _id: ownerId }, { projection: { _id: 1 } });
  if (!ownerExists) {
    return res.status(404).json({ error: "User not found" });
  }

  if (!linkedClusterId) {
    const duplicate = await db
      .collection("invoices")
      .findOne({ number: number.trim(), userId: ownerId });
    if (duplicate) {
      return res
        .status(409)
        .json({ error: "Invoice number already exists for this user" });
    }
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
    ...(linkedClusterId ? { clusterId: linkedClusterId } : {}),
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

  let insertedId;
  if (linkedClusterId) {
    const session = getMongoClient().startSession();
    try {
      await session.withTransaction(async () => {
        const currentCluster = await db.collection("clusters").findOne(
          { _id: linkedClusterId, deletedAt: { $exists: false } },
          { session },
        );
        if (!currentCluster) {
          const error = new Error("Cluster not found");
          error.status = 404;
          throw error;
        }
        if (requestedOwnerId && !requestedOwnerId.equals(currentCluster.ownerId)) {
          const error = new Error("Invoice userId must match the cluster owner");
          error.status = 409;
          throw error;
        }
        const duplicate = await db.collection("invoices").findOne(
          { number: number.trim(), userId: currentCluster.ownerId },
          { session },
        );
        if (duplicate) {
          const error = new Error("Invoice number already exists for this user");
          error.status = 409;
          throw error;
        }
        const clusterLock = await db.collection("clusters").updateOne(
          { _id: linkedClusterId, ownerId: currentCluster.ownerId },
          { $inc: { billingRevision: 1 } },
          { session },
        );
        if (clusterLock.modifiedCount !== 1) {
          const error = new Error("Cluster ownership changed while creating the invoice");
          error.status = 409;
          throw error;
        }
        invoice.userId = currentCluster.ownerId;
        const result = await db.collection("invoices").insertOne(invoice, { session });
        insertedId = result.insertedId;
      });
    } catch (error) {
      if (error.status) return res.status(error.status).json({ error: error.message });
      console.error("Cluster invoice transaction failed; no invoice was created.");
      return res.status(503).json({ error: "Could not safely associate the invoice with the current cluster owner." });
    } finally {
      await session.endSession();
    }
  } else {
    const result = await db.collection("invoices").insertOne(invoice);
    insertedId = result.insertedId;
  }
  res.status(201).json({
    invoice: { ...invoice, _id: insertedId },
  });
});

const formatMoney = (amount, currency) =>
  `${currency === "USD" ? "$" : "NGN "}${Number(amount).toLocaleString("en-US", {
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
  const requestedCurrency = req.query.currency;
  if (requestedCurrency !== undefined && !CURRENCIES.has(requestedCurrency)) {
    return res.status(400).json({ error: "Currency must be USD or NGN." });
  }
  const invoice = await getDb()
    .collection("invoices")
    .findOne({ _id: new ObjectId(req.params.id), userId: req.user._id });
  if (!invoice) {
    return res.status(404).json({ error: "Invoice not found" });
  }
  const currency = requestedCurrency || invoice.currency;
  const transactions = await getDb()
    .collection("transactions")
    .find({ invoiceId: invoice._id })
    .sort({ createdAt: 1 })
    .toArray();

  const needsConversion = currency !== invoice.currency ||
    (invoice.items || []).some((item) => (item.currency || invoice.currency) !== currency) ||
    transactions.some((transaction) => (transaction.currency || invoice.currency) !== currency);
  const hasRate = Number.isFinite(invoice.exchangeRate) && invoice.exchangeRate > 0;
  const hasEquivalent = invoice.equivalentCurrency === currency &&
    typeof invoice.equivalentAmount === "number" &&
    Number.isFinite(invoice.equivalentAmount);
  if (needsConversion && (!hasRate || (currency !== invoice.currency && !hasEquivalent))) {
    return res.status(400).json({
      error: `A stored exchange rate is required to display the entire invoice in ${currency}.`,
    });
  }
  const convert = (amount, fromCurrency) => {
    const converted = fromCurrency === currency
      ? amount
      : fromCurrency === "USD" && currency === "NGN"
        ? amount * invoice.exchangeRate
        : amount / invoice.exchangeRate;
    return Math.round((converted + Number.EPSILON) * 100) / 100;
  };
  const documentInvoice = {
    ...invoice,
    currency,
    items: (invoice.items || []).map((item) => ({
      ...item,
      amount: convert(item.amount, item.currency || invoice.currency),
      currency,
    })),
    subTotal: convert(invoice.subTotal, invoice.currency),
    vat: convert(invoice.vat, invoice.currency),
    total: convert(invoice.total, invoice.currency),
    ...(needsConversion
      ? {
          pdfCurrencyNote: `All invoice amounts shown in ${currency}. Cross-currency amounts converted at NGN ${invoice.exchangeRate} per USD.`,
        }
      : {}),
    equivalentAmount: undefined,
    equivalentCurrency: undefined,
  };
  const pdfTransactions = transactions.map((transaction) => ({
    ...transaction,
    amount: convert(transaction.amount, transaction.currency || invoice.currency),
    currency,
  }));
  const pdf = buildInvoiceDocument(documentInvoice, pdfTransactions, req.user);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="invoice-${invoice.number}-${currency}.pdf"`,
  );
  res.send(pdf);
});

// ------------------------------------------------------------------
// Traditional hosting-company invoice layout (Truehost style).
// Multi-page A4, Helvetica, thin grey rules, #EEEEEE header bands.
// ------------------------------------------------------------------
const INK = "0.13 0.13 0.13"; // #222222
const GREY_FILL = "0.933 0.933 0.933"; // #EEEEEE
const BORDER_GREY = "0.78 0.78 0.78";
const M = 42; // page margin

const STATUS_STYLE = {
  unpaid: { label: "UNPAID", ribbon: "0.80 0.16 0.16" },
  paid: { label: "PAID", ribbon: "0.13 0.55 0.21" },
  overdue: { label: "OVERDUE", ribbon: "0.55 0.08 0.08" },
  cancelled: { label: "CANCELLED", ribbon: "0.45 0.45 0.45" },
};

function buildInvoiceDocument(invoice, transactions, user) {
  const { width, height } = A4;
  const left = M;
  const right = width - M;
  const contentW = right - left;

  // ---- streaming writer -------------------------------------------------
  const pages = [];
  let ops = [];
  let y = height - M;

  const newPage = () => {
    pages.push(ops);
    ops = [];
    y = height - M;
  };
  const ensure = (needed) => {
    if (y - needed < M + 34) newPage();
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

  // ---- 3. status ribbon (top-right diagonal) -----------------------------
  const style =
    STATUS_STYLE[String(invoice.status || "unpaid").toLowerCase()] ||
    STATUS_STYLE.unpaid;
  const rib = 78;
  ops.push(
    drawRibbon({
      points: [
        [width - rib, height],
        [width, height - rib],
        [width, height - rib + 24],
        [width - rib + 24, height],
      ],
      fill: style.ribbon,
    }),
  );
  ops.push(
    drawRotatedText({
      text: style.label,
      x: width - rib + 10,
      y: height - 18,
      size: 9,
    }),
  );

  // ---- 2. header: logo left, contact block right -------------------------
  const logoTop = height - M - 2;
  ops.push(
    drawRect({
      x: left,
      y: logoTop - 24,
      w: 24,
      h: 24,
      fill: "0.10 0.35 0.65",
    }),
  );
  ops.push(
    drawText({
      text: "P",
      x: left + 7.5,
      y: logoTop - 17,
      size: 14,
      bold: true,
      color: "1 1 1",
    }),
  );
  ops.push(
    drawText({
      text: "PKLUSTERs",
      x: left + 32,
      y: logoTop - 18,
      size: 20,
      bold: true,
    }),
  );
  ops.push(
    drawText({
      text: "Cloud Hosting  |  Domains  |  SSL Certificates",
      x: left + 32,
      y: logoTop - 32,
      size: 8.5,
      color: "0.35 0.35 0.35",
    }),
  );

  const contactX = width - M - 150;
  const contact = [
    ["PKLUSTERs (Pty) Ltd", true],
    ["12 Rivonia Road, Sandton", false],
    ["Johannesburg, 2196, South Africa", false],
    ["billing@pkluster.online", false],
    ["+27 11 000 0000", false],
    ["www.pkluster.online", false],
  ];
  let cy = height - M;
  for (const [line, bold] of contact) {
    ops.push(
      drawText({
        text: line,
        x: contactX,
        y: cy,
        size: bold ? 10 : 8.5,
        bold,
        color: INK,
      }),
    );
    cy -= bold ? 14 : 11.5;
  }

  y = Math.min(logoTop - 32, cy) - 22;

  // ---- 4. invoice information band --------------------------------------
  const bandH = 44;
  ops.push(
    drawRect({
      x: left,
      y: y - bandH,
      w: contentW,
      h: bandH,
      fill: GREY_FILL,
      stroke: BORDER_GREY,
    }),
  );
  T(`Invoice #${invoice.number}`, left + 10, 14, true, INK, y - 27);
  TR(
    `Invoice Date: ${formatDate(invoice.invoiceDate)}`,
    right - 10,
    9.5,
    false,
    INK,
    y - 19,
  );
  if (invoice.dueDate) {
    TR(
      `Due Date: ${formatDate(invoice.dueDate)}`,
      right - 10,
      9.5,
      false,
      INK,
      y - 32,
    );
  }
  y -= bandH + 28;

  // ---- 5. customer information -------------------------------------------
  T("Invoiced To", left, 11, true);
  y -= 16;
  T(user?.name || "Valued Customer", left, 10, true);
  y -= 13;
  if (invoice.billingAddress) {
    T(String(invoice.billingAddress), left, 9);
    y -= 12;
  }
  if (invoice.billingCity) {
    T(String(invoice.billingCity), left, 9);
    y -= 12;
  }
  T(user?.email || "", left, 9);
  y -= 26;

  // ---- 6. items table (80% description / 20% total) -----------------------
  const descW = contentW * 0.8;
  const totalW = contentW * 0.2;
  const PAD = 5;
  const LINE = 12;

  const itemsHeader = () => {
    ensure(PAD * 2 + 14);
    ops.push(
      drawRect({
        x: left,
        y: y - (PAD * 2 + 12),
        w: contentW,
        h: PAD * 2 + 12,
        fill: GREY_FILL,
        stroke: BORDER_GREY,
      }),
    );
    T("Description", left + 6, 9.5, true, INK, y - PAD - 10);
    TR("Total", right - 6, 9.5, true, INK, y - PAD - 10);
    y -= PAD * 2 + 12;
  };

  itemsHeader();

  for (const item of invoice.items || []) {
    const wrapped = wrapText(item.description, 9, false, descW - 16);
    const rowH = wrapped.length * LINE + PAD * 2;
    if (y - rowH < M + 40) {
      newPage();
      itemsHeader();
    }
    ops.push(
      drawRect({
        x: left,
        y: y - rowH,
        w: contentW,
        h: rowH,
        stroke: BORDER_GREY,
      }),
    );
    ops.push(
      drawRect({
        x: left + descW,
        y: y - rowH,
        w: 0,
        h: rowH,
        stroke: BORDER_GREY,
      }),
    );
    let ly = y - PAD - 10;
    for (const line of wrapped) {
      T(line, left + 6, 9, false, INK, ly);
      ly -= LINE;
    }
    TR(
      formatMoney(item.amount, item.currency || invoice.currency),
      right - 6,
      9,
      false,
      INK,
      y - PAD - 10,
    );
    y -= rowH;
  }
  y -= 22;

  // ---- 7. financial summary (right aligned) -------------------------------
  const sumW = 230;
  const sumRow = (label, value, bold, fill, size) => {
    const rowH = PAD * 2 + 11;
    if (fill) {
      ops.push(
        drawRect({ x: right - sumW, y: y - rowH, w: sumW, h: rowH, fill }),
      );
    }
    T(label, right - sumW + 6, size, bold, INK, y - PAD - 10);
    TR(value, right - 6, size, bold, INK, y - PAD - 10);
    y -= rowH;
  };
  sumRow(
    "Subtotal",
    formatMoney(invoice.subTotal, invoice.currency),
    false,
    GREY_FILL,
    9.5,
  );
  sumRow("Credit", formatMoney(0, invoice.currency), false, GREY_FILL, 9.5);
  if (invoice.vat !== undefined && invoice.vat !== null) {
    sumRow(
      `VAT (${invoice.vatRate ?? VAT_RATE}%)`,
      formatMoney(invoice.vat, invoice.currency),
      false,
      null,
      9.5,
    );
  }
  ensure(30);
  sumRow(
    "Total",
    formatMoney(invoice.total, invoice.currency),
    true,
    GREY_FILL,
    11,
  );
  y -= 10;

  if (invoice.pdfCurrencyNote) {
    T(invoice.pdfCurrencyNote, left, 8.5, false, "0.35 0.35 0.35");
    y -= 14;
  } else if (invoice.equivalentAmount !== undefined && invoice.equivalentCurrency) {
    const rate = invoice.exchangeRate ? ` @ ${invoice.exchangeRate}` : "";
    T(
      `Equivalent: ${formatMoney(invoice.equivalentAmount, invoice.equivalentCurrency)}${rate}`,
      left,
      8.5,
      false,
      "0.35 0.35 0.35",
    );
    y -= 24;
  } else {
    y -= 6;
  }

  // ---- 8. transactions -----------------------------------------------------
  T("Transactions", left, 12, true);
  y -= 16;

  const txCols = [
    ["Transaction Date", 0.2],
    ["Gateway", 0.2],
    ["Transaction ID", 0.4],
    ["Amount", 0.2],
  ];
  const txHeader = () => {
    ensure(PAD * 2 + 12);
    ops.push(
      drawRect({
        x: left,
        y: y - (PAD * 2 + 12),
        w: contentW,
        h: PAD * 2 + 12,
        fill: GREY_FILL,
        stroke: BORDER_GREY,
      }),
    );
    let cx = left;
    for (const [label, frac] of txCols) {
      T(label, cx + 6, 9, true, INK, y - PAD - 10);
      cx += contentW * frac;
    }
    y -= PAD * 2 + 12;
  };
  txHeader();

  if (!transactions.length) {
    const rowH = PAD * 2 + 12;
    ops.push(
      drawRect({
        x: left,
        y: y - rowH,
        w: contentW,
        h: rowH,
        stroke: BORDER_GREY,
      }),
    );
    T("No Related Transactions Found", left + 6, 9, false, INK, y - PAD - 10);
    y -= rowH;
  } else {
    for (const tx of transactions) {
      const rowH = PAD * 2 + 12;
      if (y - rowH < M + 40) {
        newPage();
        txHeader();
      }
      ops.push(
        drawRect({
          x: left,
          y: y - rowH,
          w: contentW,
          h: rowH,
          stroke: BORDER_GREY,
        }),
      );
      const cells = [
        [formatDate(tx.paidAt || tx.createdAt), "l"],
        [tx.gateway || "paystack", "l"],
        [tx.reference || "", "l"],
        [formatMoney(tx.amount, tx.currency || invoice.currency), "r"],
      ];
      let cx = left;
      cells.forEach(([cell, align], i) => {
        const [, frac] = txCols[i];
        const colEnd = cx + contentW * frac;
        if (align === "l") T(cell, cx + 6, 8.5, false, INK, y - PAD - 10);
        else TR(cell, colEnd - 6, 8.5, false, INK, y - PAD - 10);
        cx = colEnd;
      });
      y -= rowH;
    }
  }

  // Outstanding balance
  const paidTotal = transactions
    .filter((t) => t.status === "success")
    .reduce((sum, t) => sum + Number(t.amount || 0), 0);
  const balance = Math.max(0, invoice.total - paidTotal);
  y -= 14;
  ensure(20);
  T("Balance", right - sumW + 6, 11, true, INK, y - 11);
  TR(
    formatMoney(balance, invoice.currency),
    right - 6,
    11,
    true,
    INK,
    y - 11,
  );
  y -= 20;

  // ---- 9. footers + PDF assembly -------------------------------------------
  const generated = formatDate(new Date());
  const pageCount = pages.length + 1; // + current page
  for (let i = 0; i < pages.length; i++) {
    pages[i] = [...pages[i], ...footerOps(generated, i + 1, pageCount, width)];
  }
  ops.push(...footerOps(generated, pageCount, pageCount, width));
  pages.push(ops);

  return buildInvoicePdf(pages);
}

function footerOps(generated, page, pageCount, width) {
  const genText = `PDF Generated on ${generated}`;
  const brand = `PKLUSTERs  |  www.pkluster.online  |  Page ${page} of ${pageCount}`;
  return [
    drawRect({ x: 0, y: 0, w: width, h: 28, fill: GREY_FILL }),
    drawText({
      text: genText,
      x: width / 2 - textWidth(genText, 8.5) / 2,
      y: 17,
      size: 8.5,
      color: INK,
    }),
    drawText({
      text: brand,
      x: width / 2 - textWidth(brand, 7.5) / 2,
      y: 7,
      size: 7.5,
      color: "0.4 0.4 0.4",
    }),
  ];
}

export {
  router as invoicesRouter,
  buildInvoicePdf,
  buildInvoiceDocument,
  escapePdfText,
  drawText,
  drawRect,
  wrapText,
  textWidth,
  charWidth,
  A4,
  formatMoney,
  formatDate,
};
