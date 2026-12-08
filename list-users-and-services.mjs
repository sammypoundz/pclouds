// Inspect users + who owns the KIIRS services (read-only diagnostic)
// Usage: node list-users-and-services.mjs
import "dotenv/config";
import { MongoClient, ServerApiVersion } from "mongodb";

const uri = process.env.MONGODB_URI;
if (!uri) {
  console.error("MONGODB_URI is not set");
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

const users = await db
  .collection("users")
  .find({}, { projection: { email: 1, name: 1 } })
  .toArray();
console.log("USERS:");
for (const u of users)
  console.log(`  ${u._id}  ${u.email}  (${u.name || "-"})`);

const services = await db
  .collection("services")
  .find(
    {},
    {
      projection: {
        userId: 1,
        type: 1,
        name: 1,
        "price.amount": 1,
        "price.currency": 1,
      },
    },
  )
  .toArray();
console.log("\nSERVICES:");
for (const s of services) {
  const owner = users.find((u) => String(u._id) === String(s.userId));
  console.log(
    `  ${s._id}  owner=${owner ? owner.email : s.userId}  ${s.type}  ${s.name}  ${s.price?.currency ?? "?"} ${s.price?.amount ?? "?"}`,
  );
}

await client.close();
