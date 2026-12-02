// server/routes/maintenance.js
// Email API: notifies all platform users about scheduled server maintenance.
// Reuses the SMTP settings from your notification_helper.php (via .env).

import { Router } from "express";
import nodemailer from "nodemailer";
import { getDb } from "../db.js";

const router = Router();

// ------------------------------------------------------------------
// SMTP transporter (lazy — created on first use)
// ------------------------------------------------------------------
let transporter = null;

function getTransporter() {
  if (transporter) return transporter;

  const { SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS } =
    process.env;
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS) {
    throw new Error(
      "SMTP is not configured — set SMTP_HOST, SMTP_USER and SMTP_PASS in .env",
    );
  }

  transporter = nodemailer.createTransport({
    host: SMTP_HOST,
    port: Number(SMTP_PORT) || 465,
    secure: SMTP_SECURE !== "false", // 465 = SMTPS
    auth: { user: SMTP_USER, pass: SMTP_PASS },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
  });
  return transporter;
}

// ------------------------------------------------------------------
// Simple admin guard — requests must send: Authorization: Bearer <ADMIN_API_KEY>
// ------------------------------------------------------------------
function requireApiKey(req, res, next) {
  const key = process.env.ADMIN_API_KEY;
  const provided = (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!key || provided !== key) {
    return res.status(401).json({ error: "Unauthorized — invalid API key" });
  }
  next();
}

// ------------------------------------------------------------------
// Maintenance notice email template (branded, matches the AMJ style)
// ------------------------------------------------------------------
function buildMaintenanceHtml({ userName, startsAt, endsAt, message }) {
  const greeting = userName ? `Dear ${userName},` : "Dear User,";
  return `<!DOCTYPE html>
<html>
<head><meta charset="UTF-8"><title>Scheduled Server Maintenance</title></head>
<body style="font-family: Arial, sans-serif; line-height: 1.6; color: #333;">
  <div style="max-width: 600px; margin: 0 auto; padding: 20px;">
    <div style="border-bottom: 2px solid #0066cc; padding-bottom: 10px; margin-bottom: 20px;">
      <h2 style="margin:0;">PCLOUDs</h2>
    </div>
    <h3 style="color:#b45309;">&#9888; Scheduled Server Maintenance Notice</h3>
    <p>${greeting}</p>
    <p>We will be carrying out scheduled server maintenance this weekend.
       During this window, some or all of our services may be temporarily unavailable.</p>
    <p style="background:#fef3c7; border-left:4px solid #f59e0b; padding:12px;">
      <strong>Maintenance window:</strong> ${startsAt}${endsAt ? ` &ndash; ${endsAt}` : ""}
    </p>
    ${message ? `<p>${message}</p>` : ""}
    <p>No action is required on your part — all data will remain safe, and services
       will resume automatically once the maintenance is complete.</p>
    <p>We apologise for any inconvenience this may cause, and we thank you for your patience.</p>
    <p style="margin-top:24px;">Kind regards,<br/><strong>PCLOUDs Technical Team</strong></p>
    <div style="margin-top:30px; padding-top:10px; border-top:1px solid #ddd; font-size:12px; color:#777; text-align:center;">
      <p>PCLOUDs &copy; ${new Date().getFullYear()} | <a href="https://pclouds.online">pclouds.online</a></p>
    </div>
  </div>
</body>
</html>`;
}

function htmlToText(html) {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<br\s*\/?>(\s*)/gi, "\n")
    .replace(/<\/(p|h\d|div|li)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&ndash;/g, "-")
    .replace(/&amp;/g, "&")
    .replace(/&#9888;/g, "!")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ------------------------------------------------------------------
// POST /api/maintenance/notify
// Body: { startsAt, endsAt?, message?, testEmail? }
// Sends to every active user in MongoDB, or to testEmail only if given.
// ------------------------------------------------------------------
router.post("/maintenance/notify", requireApiKey, async (req, res) => {
  const { startsAt, endsAt, message, testEmail } = req.body || {};

  if (!startsAt) {
    return res.status(400).json({
      error:
        "Missing required field: startsAt (e.g. 'Saturday, 15 Nov 2026, 10:00 PM WAT')",
    });
  }

  const subject = "Scheduled Server Maintenance This Weekend";

  try {
    const mailer = getTransporter();
    const html = buildMaintenanceHtml({
      userName: null,
      startsAt,
      endsAt,
      message,
    });

    // ----- Test mode: send to one address only -----
    if (testEmail) {
      await mailer.sendMail({
        from: process.env.MAIL_FROM || SMTP_USER_FALLBACK(),
        to: testEmail,
        subject: `[TEST] ${subject}`,
        html,
        text: htmlToText(html),
      });
      return res.json({ ok: true, mode: "test", sent: 1, failed: 0 });
    }

    // ----- Real mode: all active users from MongoDB -----
    const db = getDb();
    const users = await db
      .collection("users")
      .find({ suspended: { $ne: true } }, { projection: { email: 1, name: 1 } })
      .toArray();

    if (users.length === 0) {
      return res.status(404).json({ error: "No users found in the database" });
    }

    let sent = 0;
    const failed = [];
    for (const u of users) {
      if (!u.email) continue;
      try {
        const personalized = buildMaintenanceHtml({
          userName: u.name || null,
          startsAt,
          endsAt,
          message,
        });
        await mailer.sendMail({
          from: process.env.MAIL_FROM || SMTP_USER_FALLBACK(),
          to: u.email,
          subject,
          html: personalized,
          text: htmlToText(personalized),
        });
        sent++;
      } catch (err) {
        failed.push({ email: u.email, error: err.message });
      }
    }

    return res.json({
      ok: failed.length === 0,
      totalUsers: users.length,
      sent,
      failedCount: failed.length,
      failed,
    });
  } catch (err) {
    console.error("Maintenance notify failed:", err);
    return res.status(500).json({ error: err.message });
  }
});

function SMTP_USER_FALLBACK() {
  return process.env.SMTP_USER
    ? `PCLOUDs <${process.env.SMTP_USER}>`
    : "PCLOUDs <no-reply@localhost>";
}

export default router;
