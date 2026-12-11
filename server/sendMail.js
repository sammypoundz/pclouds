// sendMail.js — client for your hosted PKLUSTERs PHP Mailer API.
// Usage: await sendMail({ to, subject, body }) or with template options.

import "dotenv/config";

const MAILER_API_URL =
  (process.env.MAILER_API_URL || "https://pkluster.online/mailer-api").replace(
    /\/+$/,
    "",
  );
const MAILER_API_KEY = process.env.MAILER_API_KEY || "";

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

// Example — generic notification:
// await sendMail({ to: "user@example.com", subject: "Domain registered",
//   template: "generic", recipientName: "John", body: "<p>Your domain is ready.</p>" });
