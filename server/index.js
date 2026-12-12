import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { authRouter } from "./routes/auth.js";
import { apiRouter } from "./routes/api.js";
import maintenanceRouter from "./routes/maintenance.js";
import { servicesRouter } from "./routes/services.js";
import { invoicesRouter } from "./routes/invoices.js";
import { paymentsRouter } from "./routes/payments.js";
import { supportRouter } from "./routes/support.js";
import { connectDb } from "./db.js";

dotenv.config();
const app = express();
const allowedOrigins = (process.env.FRONTEND_URL || "http://localhost:5173,http://localhost:5174")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error("Origin is not allowed by CORS"));
    },
  }),
);
app.use(express.json());

// ------------------------------------------------------------------
// API routes
// ------------------------------------------------------------------
app.use("/api/auth", authRouter);
app.use("/api", apiRouter);
app.use("/api", maintenanceRouter);
app.use("/api", servicesRouter);
app.use("/api", invoicesRouter);
app.use("/api", paymentsRouter);
app.use("/api", supportRouter);
// Paystack webhook needs the exact raw body for signature verification
app.use(
  "/api/payments/webhook",
  express.raw({ type: "*/*" }),
  paymentsRouter,
);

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
} catch (err) {
  console.error("MongoDB connection failed:", err.message);
  process.exit(1);
}

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`PKLUSTERs backend listening on http://localhost:${PORT}`);
});
