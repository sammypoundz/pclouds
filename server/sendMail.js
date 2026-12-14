// sendMail.js — client for your hosted PKLUSTERs PHP Mailer API.
// Usage: await sendMail({ to, subject, body }) or with template options.

import "dotenv/config";

const MAILER_API_URL =
  (process.env.MAILER_API_URL || "https://pkluster.online/mailer-api").replace(
    /\/+$/,
    "",
  );
const MAILER_API_KEY = process.env.MAILER_API_KEY || "";
const FRONTEND_URL = (process.env.FRONTEND_URL || "https://pkluster.online")
  .split(",")[0]
  .trim()
  .replace(/\/+$/, "");

const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[char]);

const emailShell = (content) => `
  <div style="margin:0;padding:32px 12px;background:#f4f5f7;font-family:Arial,sans-serif;color:#171717">
    <div style="max-width:560px;margin:0 auto;background:#fff;border:1px solid #e5e7eb;border-radius:14px;overflow:hidden">
      <div style="padding:22px 28px;background:#101114;color:#fff;font-size:20px;font-weight:700">
        <span style="display:inline-grid;width:30px;height:30px;margin-right:9px;vertical-align:middle;place-items:center;border-radius:8px;background:#815ce0;color:white">P</span>
        PKLUSTERs
      </div>
      <div style="padding:28px;line-height:1.6;font-size:15px">${content}</div>
      <div style="padding:16px 28px;border-top:1px solid #e5e7eb;color:#737373;font-size:12px">
        Cloud hosting, domains and infrastructure management by PKLUSTERs.
      </div>
    </div>
  </div>`;

/**
 * @param {object} opts
 * @param {string} opts.to              Recipient email (comma-separated allowed)
 * @param {string} opts.subject
 * @param {string} [opts.body]          Raw HTML body (wrapped in PKLUSTERs branding)
 * @param {string} [opts.template]      "login-alert" | "welcome" | "generic"
 * @param {string} [opts.recipientName]
 * @param {object[]} [opts.attachments] [{ filename, base64 }]
 * @returns {Promise<{success:boolean, error?:string}>}
 */
export async function sendMail(opts) {
  if (!MAILER_API_KEY) {
    const error = "MAILER_API_KEY is not configured";
    console.error("Mail send failed:", error);
    return { success: false, error };
  }

  const res = await fetch(`${MAILER_API_URL}/index.php`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-Key": MAILER_API_KEY,
    },
    body: JSON.stringify(opts),
    signal: AbortSignal.timeout(10_000),
  });

  const responseBody = await res.text();
  let data;
  try {
    data = responseBody ? JSON.parse(responseBody) : {};
  } catch {
    const error = `Mailer API returned a non-JSON response (HTTP ${res.status})`;
    console.error("Mail send failed:", error);
    return { success: false, error };
  }

  if (!res.ok || data?.success !== true) {
    const error =
      typeof data?.error === "string"
        ? data.error
        : res.statusText || "Mail request failed";
    console.error("Mail send failed:", error);
    return { success: false, error };
  }
  return data;
}

/**
 * Notify a user that a login just happened on their account.
 * @param {object} user            { email, name }
 * @param {object} req             Express request (IP + user-agent are extracted)
 */
export async function sendLoginAlert(user, req) {
  return sendMail({
    to: user.email,
    template: "login-alert",
    recipientName: user.name,
    time: new Date().toLocaleString("en-GB", { timeZone: "Africa/Lagos" }) + " (WAT)",
    ip: req.headers["x-forwarded-for"]?.split(",")[0]?.trim() || req.ip || "Unknown",
    device: req.headers["user-agent"] || "Unknown device/browser",
  });
}

export async function sendWelcomeEmail(user) {
  return sendMail({
    to: user.email,
    subject: "Welcome to PKLUSTERs",
    template: "generic",
    recipientName: user.name,
    body: emailShell(`
      <h1 style="margin:0 0 12px;font-size:24px">Welcome${user.name ? `, ${escapeHtml(user.name)}` : ""}!</h1>
      <p>Your email is verified and your PKLUSTERs account is ready.</p>
      <p>Manage your cloud resources, hosting, domains, SSL certificates and infrastructure from one place.</p>
      <p style="margin:26px 0">
        <a href="${FRONTEND_URL}/dashboard" style="display:inline-block;padding:12px 19px;border-radius:8px;background:#815ce0;color:#fff;text-decoration:none;font-weight:700">Open your dashboard</a>
      </p>
      <p style="color:#737373;font-size:13px">If the button does not work, visit <a href="${FRONTEND_URL}/dashboard" style="color:#6847c7">${FRONTEND_URL}/dashboard</a>.</p>
    `),
  });
}

export async function sendResourceTransferCode({
  to,
  recipientName,
  senderName,
  senderEmail,
  resources,
  code,
}) {
  const resourceList = resources
    .map((resource) => `<li><strong>${escapeHtml(resource.name)}</strong> — ${escapeHtml(resource.type)} (${escapeHtml(resource.status)})</li>`)
    .join("");
  return sendMail({
    to,
    subject: "Verify a PKLUSTERs resource transfer",
    template: "generic",
    recipientName,
    body: emailShell(`
      <h1 style="margin:0 0 12px;font-size:22px">Confirm this resource transfer</h1>
      <p>${escapeHtml(senderName || senderEmail)} (${escapeHtml(senderEmail)}) is requesting to transfer these resources to your account:</p>
      <ul style="padding-left:22px">${resourceList}</ul>
      <p>Enter this one-time verification code in PKLUSTERs:</p>
      <p style="padding:12px 16px;border-radius:8px;background:#f4f1fc;color:#6847c7;font-size:28px;font-weight:700;letter-spacing:8px;text-align:center">${escapeHtml(code)}</p>
      <p>This code expires in 10 minutes. Verifying the code does not transfer anything; the sender must still confirm the transfer. If you did not expect this request, ignore this email.</p>
    `),
  });
}

export async function sendResourceTransferNotice({ to, recipientName, subject, title, body }) {
  return sendMail({
    to,
    subject,
    template: "generic",
    recipientName,
    body: emailShell(`<h1 style="margin:0 0 12px;font-size:22px">${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p><p style="margin:24px 0"><a href="${FRONTEND_URL}/dashboard" style="display:inline-block;padding:12px 19px;border-radius:8px;background:#815ce0;color:#fff;text-decoration:none;font-weight:700">Open your dashboard</a></p>`),
  });
}

// Example — generic notification:
// await sendMail({ to: "user@example.com", subject: "Domain registered",
//   template: "generic", recipientName: "John", body: "<p>Your domain is ready.</p>" });
