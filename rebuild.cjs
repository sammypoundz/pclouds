const fs = require("fs");

// Rebuild invoices.js: HEAD version + new PDF writer + new layout
const head = fs.readFileSync("invoices-head.js", "utf8").replace(/\r\n/g, "\n");
const marker = "// GET /api/invoices/:id/pdf";
const idx = head.indexOf(marker);
if (idx === -1) {
  console.error("marker not found");
  process.exit(1);
}
const before = head.slice(0, idx);
const newCode = fs.readFileSync("pdf-section.js", "utf8");
fs.writeFileSync("server/routes/invoices.js", before + newCode);
console.log("written", (before + newCode).length);
