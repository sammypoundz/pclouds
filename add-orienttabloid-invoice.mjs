// One-off script: create the orienttabloid.com invoice #535659
// (hosting, domain renewal, SSL — USD, 7.5% VAT).
// Usage: node add-orienttabloid-invoice.mjs [orienttabloid-email]
import "dotenv/config";
import { MongoClient, ServerApiVersion } from "mongodb";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

const uri = process.env.MONGODB_URI;
if (!uri) {
  console.error("MONGODB_URI is not set");
  process.exit(1);
}

const emailArg = process.argv[2];
const rl = readline.createInterface({ input, output });
const email = (
  emailArg || (await rl.question("orienttabloid.com account email: "))
).trim();
rl.close();
if (!email) {
  console.error("Email required");
  process.exit(1);
}

const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: true,
    deprecationErrors: true,
  },
  connectTimeoutMS: 60000,
  serverSelectionTimeoutMS: 60000,
});

await client.connect();
const db = client.db();

const user = await db.collection("users").findOne({ email });
if (!user) {
  console.error(`No user found with email ${email}`);
  await client.close();
  process.exit(1);
}
console.log(`Found user ${user._id} (${email})`);

const RATE = 1530; // 1 USD ≈ 1530 NGN
const VAT_RATE = 7.5;

// Invoice #535659 — hosting, domain renewal, SSL for orienttabloid.com.
// Invoice date 1st Aug 2026, due 29th Nov 2026.
const items = [
  { description: "Web Hosting – orienttabloid.com", amount: 24 },
  { description: "Domain Renewal – orienttabloid.com", amount: 17 },
  { description: "SSL Certificate – orienttabloid.com", amount: 11 },
];
const subTotal = items.reduce((sum, item) => sum + item.amount, 0); // 52
const vat = (subTotal * VAT_RATE) / 100; // 3.9
const total = subTotal + vat; // 55.9

const invoice = {
  userId: user._id,
  number: "535659",
  status: "unpaid",
  currency: "USD",
  items,
  subTotal,
  vatRate: VAT_RATE,
  vat,
  total,
  equivalentAmount: Math.round(total * RATE * 100) / 100,
  equivalentCurrency: "NGN",
  exchangeRate: RATE,
  invoiceDate: new Date("2026-08-01"),
  dueDate: new Date("2026-11-29"),
  createdAt: new Date(),
  updatedAt: new Date(),
};

const existing = await db.collection("invoices").findOne({
  userId: user._id,
  number: invoice.number,
});
if (existing) {
  console.log("Invoice #535659 already exists, skipping.");
} else {
  const res = await db.collection("invoices").insertOne(invoice);
  console.log(`Inserted invoice #${invoice.number} -> ${res.insertedId}`);
  console.log(
    `Sub total $${subTotal} + ${VAT_RATE}% VAT ($${vat}) = $${total} ≈ ₦${invoice.equivalentAmount}`,
  );
}

await client.close();
console.log("Done.");
