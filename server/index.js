import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { authRouter } from "./routes/auth.js";
import { apiRouter } from "./routes/api.js";
import maintenanceRouter from "./routes/maintenance.js";
import { servicesRouter } from "./routes/services.js";
import { invoicesRouter } from "./routes/invoices.js";
import { paymentsRouter } from "./routes/payments.js";
import { kobopointRouter } from "./routes/kobopoint.js";
import { subscriptionRenewalRouter, startRenewalScheduler } from "./routes/subscriptionRenewal.js";
import { receiptsRouter } from "./routes/receipts.js";
import { supportRouter } from "./routes/support.js";
import { clustersRouter } from "./routes/clusters.js";
import { resourceTransfersRouter } from "./routes/resourceTransfers.js";
import developersRouter from "./routes/developers.js";
import { connectDb } from "./db.js";

dotenv.config();
const app = express();
const allowedOrigins = [
  ...(process.env.FRONTEND_URL || "").split(","),
  "http://localhost:5173",
  "http://localhost:5174",
  "http://127.0.0.1:5173",
  "http://127.0.0.1:5174",
  "https://pkluster.online",
].map((origin) => origin.trim().replace(/\/+$/, "")).filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      // Non-CORS tools (curl, same-origin) send no Origin header — allow them.
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      // Respond without the CORS headers (browser blocks it) instead of
      // throwing — throwing here produces a 500 with no CORS headers, which
      // makes the failure invisible in the console.
      return callback(null, false);
    },
  }),
);
app.use("/api/developer/admin/catalog/import", express.json({ limit: "6mb" }));
// Webhooks need the exact raw body for HMAC signature verification, so they
// are parsed with express.raw() BEFORE the global express.json() below —
// JSON-parsing first would consume the stream (req._body) and leave the
// handlers with a parsed object instead of the raw bytes they must hash.
// Mounting only the parser here (not the router) lets the routers further
// down match their full "/payments/..." paths with the raw body intact.
app.use("/api/payments/webhook", express.raw({ type: "*/*" }));
app.use("/api/payments/kobopoint/webhook", express.raw({ type: "*/*" }));
app.use(express.json());

// ------------------------------------------------------------------
// API routes
// ------------------------------------------------------------------
app.use("/api/auth", authRouter);
app.use("/api", apiRouter);
app.use("/api", maintenanceRouter);
app.use("/api", servicesRouter);
app.use("/api", clustersRouter);
app.use("/api", resourceTransfersRouter);
app.use("/api", invoicesRouter);
app.use("/api", paymentsRouter);
app.use("/api", kobopointRouter);
app.use("/api", subscriptionRenewalRouter);
app.use("/api", receiptsRouter);
app.use("/api", supportRouter);
app.use("/api", developersRouter);

// Friendly 404 for unknown /api routes (JSON, not an HTML error page)
app.use("/api", (_req, res) => {
  res.status(404).json({ error: "Not found" });
});

// ------------------------------------------------------------------
// Error handler
// ------------------------------------------------------------------
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: "Internal server error" });
});

// Connect to MongoDB, then start listening
try {
  await connectDb();
  // Start the subscription renewal scheduler after the database is connected.
  startRenewalScheduler();
} catch (err) {
  console.error("MongoDB connection failed:", err.message);
  process.exit(1);
}

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`PKLUSTERs backend listening on http://localhost:${PORT}`);
});
