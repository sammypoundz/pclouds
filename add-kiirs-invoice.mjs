// One-off script: create the KIIRS Admin invoice #588649 (hosting, $17, 7.5% VAT).
// Usage: node add-kiirs-invoice.mjs [kiirs-admin-email]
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
const email = (emailArg || (await rl.question("KIIRS admin email: "))).trim();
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

// Invoice #588649 — WebHosting Starter, hosting period 12/01/2027 – 11/02/2027
const subTotal = 17;
const vat = (subTotal * VAT_RATE) / 100; // 1.275
const total = subTotal + vat; // 18.275

const invoice = {
  userId: user._id,
  number: "588649",
  status: "unpaid",
  currency: "USD",
  items: [
    {
      description:
        "WebHosting Starter - kiirs.org.ng (12/01/2027 - 11/02/2027)",
      amount: subTotal,
    },
  ],
  subTotal,
  vatRate: VAT_RATE,
  vat,
  total,
  equivalentAmount: Math.round(total * RATE * 100) / 100,
  equivalentCurrency: "NGN",
  exchangeRate: RATE,
  invoiceDate: new Date("2026-12-03"),
  dueDate: new Date("2027-01-12"),
  createdAt: new Date(),
  updatedAt: new Date(),
};

const existing = await db.collection("invoices").findOne({
  userId: user._id,
  number: invoice.number,
});
if (existing) {
  console.log("Invoice #588649 already exists, skipping.");
} else {
  const res = await db.collection("invoices").insertOne(invoice);
  console.log(`Inserted invoice #${invoice.number} -> ${res.insertedId}`);
  console.log(
    `Sub total $${subTotal} + ${VAT_RATE}% VAT ($${vat}) = $${total} ≈ ₦${invoice.equivalentAmount}`,
  );
}

await client.close();
console.log("Done.");
