// server/db.js — MongoDB connection (Atlas)
import "dotenv/config";
import { MongoClient, ServerApiVersion } from "mongodb";

const uri = process.env.MONGODB_URI;

if (!uri) {
  console.warn(
    "MONGODB_URI is not set. Add it to your .env file — the API will start but auth routes will fail.",
  );
}

const isPlaceholder =
  !uri || uri.includes("<db_username>") || uri.includes("<db_password>");
if (isPlaceholder) {
  console.warn(
    "MONGODB_URI is missing or still contains <db_username>/<db_password> placeholders. " +
      "Edit the .env file and set your real Atlas credentials — auth routes will fail until then.",
  );
}

const client = uri && !isPlaceholder
  ? new MongoClient(uri, {
      serverApi: {
        version: ServerApiVersion.v1,
        strict: true,
        deprecationErrors: true,
      },
    })
  : null;

let db = null;

export async function connectDb() {
  if (!client) return null;
  await client.connect();
  // Database name comes from the connection string path (…mongodb.net/pclouds)
  db = client.db();
  console.log(`Connected to MongoDB: ${db.databaseName}`);
  await ensureIndexes();
  return db;
}

export function getDb() {
  if (!db)
    throw new Error(
      "Database not connected — check that MONGODB_URI in .env has real credentials.",
    );
  return db;
}

async function ensureIndexes() {
  await db
    .collection("users")
    .createIndex(
      { email: 1 },
      { unique: true, collation: { locale: "en", strength: 2 } },
    );
}
