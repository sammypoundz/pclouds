// One-off script: create the KIIRS Admin services (domain, hosting, SSL).
// Usage: node add-kiirs-services.mjs [kiirs-admin-email]
// ADMIN_API_KEY and MONGODB_URI come from backend/.env (or the environment).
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

const now = new Date();
// Rate used for the NGN<->USD equivalents. Update if you want a different rate.
const RATE = 1530; // 1 USD ≈ 1530 NGN

const services = [
  {
    userId: user._id,
    type: "domain",
    name: "Domain Fee – WebHosting Starter (kiirs.org.ng)",
    status: "active",
    price: {
      amount: 24000,
      currency: "NGN",
      billingCycle: "annual",
      equivalentAmount: Math.round((24000 / RATE) * 100) / 100,
      equivalentCurrency: "USD",
      exchangeRate: RATE,
      exchangeRateSource: "manual",
      exchangeRateAsOf: now,
    },
    details: { domain: "kiirs.org.ng" },
    createdAt: now,
    updatedAt: now,
  },
  {
    userId: user._id,
    type: "hosting",
    name: "Web Hosting Starter – kiirs.org.ng",
    status: "active",
    price: {
      amount: 17,
      currency: "USD",
      billingCycle: "monthly",
      equivalentAmount: Math.round(17 * RATE),
      equivalentCurrency: "NGN",
      exchangeRate: RATE,
      exchangeRateSource: "manual",
      exchangeRateAsOf: now,
    },
    details: { domain: "kiirs.org.ng", plan: "WebHosting Starter" },
    createdAt: now,
    updatedAt: now,
  },
  {
    userId: user._id,
    type: "ssl",
    name: "SSL Certificate – kiirs.org.ng",
    status: "active",
    price: {
      amount: 54000,
      currency: "NGN",
      billingCycle: "annual",
      equivalentAmount: Math.round((54000 / RATE) * 100) / 100,
      equivalentCurrency: "USD",
      exchangeRate: RATE,
      exchangeRateSource: "manual",
      exchangeRateAsOf: now,
    },
    details: { domain: "kiirs.org.ng" },
    createdAt: now,
    updatedAt: now,
  },
];

for (const svc of services) {
  const existing = await db.collection("services").findOne({
    userId: user._id,
    type: svc.type,
    name: svc.name,
  });
  if (existing) {
    console.log(`Already exists, skipping: ${svc.name}`);
    continue;
  }
  const res = await db.collection("services").insertOne(svc);
  console.log(`Inserted ${svc.name} -> ${res.insertedId}`);
}

await client.close();
console.log("Done.");
