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

export const SERVICE_VALIDATOR = {
  $jsonSchema: {
    bsonType: "object",
    required: ["userId", "type", "name", "status", "createdAt", "updatedAt"],
    properties: {
      _id: { bsonType: "objectId" },
      userId: { bsonType: "objectId" },
      type: { enum: ["domain", "hosting", "ssl", "external"] },
      name: { bsonType: "string", minLength: 1 },
      status: { enum: ["active", "pending", "suspended", "expired"] },
      price: {
        bsonType: "object",
        required: ["amount", "currency"],
        properties: {
          amount: { bsonType: ["int", "long", "double", "decimal"], minimum: 0 },
          currency: { enum: ["USD", "NGN"] },
          billingCycle: {
            enum: ["monthly", "quarterly", "biannual", "annual", "one-time"],
          },
          equivalentAmount: {
            bsonType: ["int", "long", "double", "decimal"],
            minimum: 0,
          },
          equivalentCurrency: { enum: ["USD", "NGN"] },
          exchangeRate: {
            bsonType: ["int", "long", "double", "decimal"],
            minimum: 0,
          },
          exchangeRateSource: { bsonType: "string" },
          exchangeRateAsOf: { bsonType: "date" },
        },
        additionalProperties: false,
      },
      details: { bsonType: "object" },
      nextBillingDate: { bsonType: "date" },
      createdAt: { bsonType: "date" },
      updatedAt: { bsonType: "date" },
    },
    additionalProperties: false,
  },
};

export async function connectDb() {
  if (!client) return null;
  await client.connect();
  // Database name comes from the connection string path (…mongodb.net/PKLUSTERs)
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

export function getMongoClient() {
  if (!client || !db) {
    throw new Error("Database client is not connected.");
  }
  return client;
}

async function ensureIndexes() {
  await db
    .collection("users")
    .createIndex(
      { email: 1 },
      { unique: true, collation: { locale: "en", strength: 2 } },
    );

  await db.collection("authChallenges").createIndex(
    { expiresAt: 1 },
    { expireAfterSeconds: 0 },
  );
  await db.collection("authChallenges").createIndex({
    userId: 1,
    purpose: 1,
    createdAt: -1,
  });
  await db.collection("securityEvents").createIndex({
    userId: 1,
    createdAt: -1,
  });
  await db.collection("clusters").createIndex({ ownerId: 1, updatedAt: -1 });
  await db.collection("clusterResources").createIndex({ clusterId: 1, createdAt: -1 });
  await db.collection("clusterResources").createIndex(
    { clusterId: 1, externalKey: 1 },
    { unique: true, partialFilterExpression: { externalKey: { $type: "string" } } },
  );
  await db.collection("invoices").createIndex({ clusterId: 1, userId: 1 });
  await db.collection("invoices").createIndex({ productOrderId: 1, invoiceDate: -1 });
  await db.collection("resourceTransfers").createIndex({ fromUserId: 1, createdAt: -1 });
  await db.collection("resourceTransfers").createIndex({ toUserId: 1, createdAt: -1 });
  await db.collection("resourceTransferChallenges").createIndex(
    { expiresAt: 1 },
    { expireAfterSeconds: 0 },
  );
  await db.collection("resourceTransferChallenges").createIndex(
    { transferId: 1, createdAt: -1 },
  );
  await db.collection("developerAccess").createIndex({ developerId: 1, clientId: 1 });
  await db.collection("developerAccess").createIndex({ clientId: 1, status: 1 });
  await db.collection("applications").createIndex({ ownerId: 1, updatedAt: -1 });
  await db.collection("applicationEnvironmentVariables").createIndex(
    { ownerId: 1, applicationId: 1, name: 1 },
    { unique: true },
  );
  await db.collection("deployments").createIndex({ ownerId: 1, createdAt: -1 });
  await db.collection("integrations").createIndex({ ownerId: 1, updatedAt: -1 });
  await db.collection("apiKeys").createIndex({ ownerId: 1, createdAt: -1 });
  await db.collection("apiKeys").createIndex({ tokenHash: 1 }, { unique: true, sparse: true });
  await db.collection("developerCatalog").createIndex({ published: 1, sortOrder: 1, name: 1 });
  await db.collection("developerCatalog").createIndex({ id: 1 }, { unique: true, sparse: true });
  await db.collection("developerCatalog").createIndex({ slug: 1 }, { unique: true, sparse: true });
  await db.collection("developerCatalog").createIndex({ nameLower: 1 }, { unique: true, sparse: true });
  await db.collection("developerCatalog").createIndex({ category: 1, published: 1 });
  await db.collection("developerCatalog").createIndex({ provider: 1, published: 1 });
  await db.collection("developerCatalogBookmarks").createIndex(
    { ownerId: 1, resourceId: 1 },
    { unique: true },
  );
  await db.collection("developerCollections").createIndex({ ownerId: 1, name: 1 }, { unique: true });
  await db.collection("developerResourceRecommendations").createIndex({ ownerId: 1, createdAt: -1 });
  await db.collection("productQuoteRequests").createIndex({ developerId: 1, createdAt: -1 });
  await db.collection("productQuoteRequests").createIndex({ status: 1, createdAt: -1 });
  await db.collection("productOrders").createIndex({ reference: 1 }, { unique: true });
  await db.collection("productOrders").createIndex({ activeKey: 1 }, { unique: true, sparse: true });
  await db.collection("productOrders").createIndex({ developerId: 1, createdAt: -1 });
  await db.collection("productOrders").createIndex({ clientId: 1, createdAt: -1 });
  await db.collection("productOrders").createIndex({ invoiceId: 1 }, { unique: true, sparse: true });
  await db.collection("productConnections").createIndex({ orderId: 1 }, { unique: true });
  await db.collection("developerOAuthStates").createIndex({ stateHash: 1 }, { unique: true });
  await db.collection("developerOAuthStates").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });

  const serviceCollection = await db
    .listCollections({ name: "services" }, { nameOnly: true })
    .toArray();
  if (serviceCollection.length === 0) {
    await db.createCollection("services", {
      validator: SERVICE_VALIDATOR,
      validationLevel: "strict",
      validationAction: "error",
    });
  } else {
    await db.command({
      collMod: "services",
      validator: SERVICE_VALIDATOR,
      validationLevel: "strict",
      validationAction: "error",
    });
  }

  await db.collection("services").createIndex({ userId: 1, type: 1 });
  await db.collection("services").createIndex({ nextBillingDate: 1, status: 1 });
  await db.collection("services").createIndex({ userId: 1, nextBillingDate: 1 });
  await db.collection("invoices").createIndex({ "details.sourceServiceId": 1, status: 1 });
  await db.collection("receipts").createIndex({ userId: 1, createdAt: -1 });
  await db.collection("receipts").createIndex({ transactionId: 1 }, { unique: true });
  await db.collection("receipts").createIndex({ invoiceId: 1 });
}
