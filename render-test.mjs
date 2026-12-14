// Test harness: render the redesigned invoice PDF to a file for visual QA.
import fs from "node:fs";

// Pull the route module's internal builders by reading the source and
// evaluating it in a sandbox with stubbed express/mongodb dependencies.
const src = fs.readFileSync("server/routes/invoices.js", "utf8").replace(/^\uFEFF/, "");

const stub = (name) => `const ${name} = new Proxy(function(){}, {
  get: (t, p) => (p === "then" ? undefined : stubProxy),
  apply: () => stubProxy,
  construct: () => stubProxy,
});`;

const sandboxSrc = src
  .replace(/^import .*$/gm, "")
  .replace("export { router as invoicesRouter };", "");

const code = `
const Router = () => stubProxy;
const authenticateUser = stubProxy;
const requireAdminApiKey = stubProxy;
${sandboxSrc}
const invoice = {
  _id: "x",
  number: "535659",
  status: "unpaid",
  currency: "USD",
  items: [
    { description: "Supreme 120GB DA Web Hosting – orienttabloid.com (120GB Webspace, 150GB Bandwidth, 40 Subdomains, 10 Addon Domains)", amount: 24 },
    { description: "Domain Renewal – orienttabloid.com – 1 Year", amount: 17 },
    { description: "Sectigo DV Single Domain SSL Certificate – orienttabloid.com", amount: 11 },
  ],
  subTotal: 52,
  vatRate: 7.5,
  vat: 3.9,
  total: 55.9,
  equivalentAmount: 85527,
  equivalentCurrency: "NGN",
  exchangeRate: 1530,
  invoiceDate: new Date("2026-08-01"),
  dueDate: new Date("2026-11-29"),
};
const transactions = [
  { reference: "INV-535659-MXN3RGWH", amount: 85527, currency: "NGN", gateway: "paystack", status: "pending", createdAt: new Date("2026-12-14T10:01:10Z") },
];
const pdf = buildInvoiceDocument(invoice, transactions, { name: "Sammy Poundz", email: "sagbo1035@gmail.com" });
fs.writeFileSync("test-invoice.pdf", pdf);
console.log("pages:", pdf.length, "bytes");
`;

// Minimal stub environment
const stubProxy = new Proxy(function () {}, {
  get: (t, p) => (p === "then" ? undefined : stubProxy),
  apply: () => stubProxy,
  construct: () => stubProxy,
});

const fn = new Function("fs", "stubProxy", code);
fn(fs, stubProxy);
