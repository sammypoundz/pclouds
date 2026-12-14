import "dotenv/config";
import { MongoClient, ObjectId } from "mongodb";

const c = new MongoClient(process.env.MONGODB_URI);
await c.connect();
const db = c.db();

const services = await db
  .collection("services")
  .find({
    userId: new ObjectId("6b0f9d583137b99af417b27c"),
    $or: [
      { "details.domain": "orienttabloid.com" },
      { name: /orienttabloid/i },
    ],
  })
  .toArray();
console.log(
  JSON.stringify(
    services.map((s) => ({
      name: s.name,
      type: s.type,
      price: s.price,
      details: s.details,
    })),
    null,
    1,
  ),
);

// Update the invoice items with detailed descriptions (amounts unchanged)
const items = [
  {
    description:
      "Supreme 120GB DA Web Hosting – orienttabloid.com (120GB Webspace, 150GB Bandwidth, 40 Subdomains, 10 Addon Domains)",
    amount: 24,
  },
  {
    description: "Domain Renewal – orienttabloid.com – 1 Year",
    amount: 17,
  },
  {
    description: "Sectigo DV Single Domain SSL Certificate – orienttabloid.com",
    amount: 11,
  },
];

const res = await db.collection("invoices").updateOne(
  { number: "535659" },
  { $set: { items, updatedAt: new Date() } },
);
console.log("matched", res.matchedCount, "modified", res.modifiedCount);
await c.close();
