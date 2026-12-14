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
  const transactions = await getDb()
    .collection("transactions")
    .find({ invoiceId: invoice._id })
    .sort({ createdAt: 1 })
    .toArray();

  const pdf = buildInvoiceDocument(invoice, transactions, req.user);
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="invoice-${invoice.number}.pdf"`,
  );
  res.send(pdf);
});

// ------------------------------------------------------------------
// Traditional hosting-company invoice layout (Truehost style).
// Multi-page A4, Helvetica, thin grey rules, #EEEEEE header bands.
// ------------------------------------------------------------------
const INK = "0.13 0.13 0.13"; // #222222
const GREY_FILL = "0.933 0.933"; // #EEEEEE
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
      text: "PClouds",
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
      color: "0.35 0.35",
    }),
  );

  const contactX = width - M - 150;
  const contact = [
    ["PClouds Limited", true],
    ["14 Cloud Avenue, Ikeja", false],
    ["Lagos, Nigeria", false],
    ["billing@pclouds.host", false],
    ["+234 800 000 0000", false],
    ["www.pclouds.host", false],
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

  if (invoice.equivalentAmount !== undefined && invoice.equivalentCurrency) {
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
    ` ${formatMoney(balance, invoice.currency)}`,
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
  const brand = `PClouds  |  www.pclouds.host  |  Page ${page} of ${pageCount}`;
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

export { router as invoicesRouter };
