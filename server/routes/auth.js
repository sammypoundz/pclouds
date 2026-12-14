import { Router } from "express";
import { createHmac, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { ObjectId } from "mongodb";
import { getDb } from "../db.js";
import {
  sendLoginAlert,
  sendMail,
  sendWelcomeEmail,
} from "../sendMail.js";

const router = Router();

const JWT_SECRET = process.env.JWT_SECRET || "dev-secret-change-me";
const ACCOUNT_TYPES = new Set(["client", "developer"]);
const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_RESEND_DELAY_MS = 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const ADDRESS_FIELD_LIMITS = {
  street: 200,
  city: 100,
  state: 100,
  postalCode: 20,
  country: 80,
};

const TAX_FIELD_LIMITS = {
  taxId: 50,
  taxName: 100,
  taxAddress: 200,
};

const INVOICE_PREF_FIELD_LIMITS = {
  invoiceEmail: 100,
};
const sign = (user) =>
  jwt.sign({ sub: user._id, email: user.email }, JWT_SECRET, {
    expiresIn: "7d",
  });

class AuthRouteError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const publicAddress = (address = {}) =>
  Object.fromEntries(
    Object.keys(ADDRESS_FIELD_LIMITS).map((field) => [
      field,
      typeof address[field] === "string" ? address[field] : "",
    ]),
  );

const normalizeAddress = (address, current = {}) => {
  if (!address || typeof address !== "object" || Array.isArray(address)) {
    return null;
  }
  const normalized = {};
  for (const [field, maxLength] of Object.entries(ADDRESS_FIELD_LIMITS)) {
    const value = Object.prototype.hasOwnProperty.call(address, field)
      ? address[field]
      : current[field] || "";
    if (typeof value !== "string" || value.length > maxLength) return null;
    normalized[field] = value.trim();
  }
  return normalized;
};

const normalizeTaxInfo = (info, current = {}) => {
  if (!info || typeof info !== "object" || Array.isArray(info)) return null;
  const normalized = {};
  for (const [field, maxLength] of Object.entries(TAX_FIELD_LIMITS)) {
    const value = Object.prototype.hasOwnProperty.call(info, field)
      ? info[field]
      : current[field] || "";
    if (typeof value !== "string" || value.length > maxLength) return null;
    normalized[field] = value.trim();
  }
  return normalized;
};

const normalizeInvoicePrefs = (prefs, current = {}) => {
  if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) return null;
  const normalized = {};
  normalized.receiveEmailInvoices = Object.prototype.hasOwnProperty.call(
    prefs,
    "receiveEmailInvoices"
  )
    ? !!prefs.receiveEmailInvoices
    : !!current.receiveEmailInvoices;
  const invoiceEmail = Object.prototype.hasOwnProperty.call(prefs, "invoiceEmail")
    ? prefs.invoiceEmail
    : current.invoiceEmail || "";
  if (typeof invoiceEmail !== "string" || invoiceEmail.length > 100) return null;
  normalized.invoiceEmail = invoiceEmail.trim();
  return normalized;
};

const publicUser = (u) => {
  const onboardingComplete = u.onboardingComplete !== false;
  return {
    id: u._id,
    email: u.email,
    name: u.name,
    provider: u.provider,
    accountType:
      u.accountType === "developer" || u.accountType === "client"
        ? u.accountType
        : onboardingComplete
          ? "client"
          : undefined,
    onboardingComplete,
    billingAddress: publicAddress(u.billingAddress),
    residentialAddress: publicAddress(u.residentialAddress),
    taxInformation: u.taxInformation
      ? {
          taxId: typeof u.taxInformation.taxId === "string" ? u.taxInformation.taxId : "",
          taxName:
            typeof u.taxInformation.taxName === "string"
              ? u.taxInformation.taxName
              : "",
          taxAddress:
            typeof u.taxInformation.taxAddress === "string"
              ? u.taxInformation.taxAddress
              : "",
        }
      : { taxId: "", taxName: "", taxAddress: "" },
    invoicePreferences: u.invoicePreferences
      ? {
          receiveEmailInvoices: !!u.invoicePreferences.receiveEmailInvoices,
          invoiceEmail:
            typeof u.invoicePreferences.invoiceEmail === "string"
              ? u.invoicePreferences.invoiceEmail
              : "",
        }
      : { receiveEmailInvoices: false, invoiceEmail: "" },
    emailVerified: u.emailVerified === true,
    currency: "NGN",
  };
};

const usersCollection = () => getDb().collection("users");
const authChallengesCollection = () => getDb().collection("authChallenges");
const securityEventsCollection = () => getDb().collection("securityEvents");

const sendWelcomeOnce = async (user) => {
  let claim;
  try {
    claim = await usersCollection().updateOne(
      {
        _id: user._id,
        emailVerified: true,
        welcomeEmailStatus: { $nin: ["sending", "sent"] },
      },
      { $set: { welcomeEmailStatus: "sending", welcomeEmailClaimedAt: new Date() } },
    );
  } catch {
    console.error("Could not claim the welcome email delivery.");
    return false;
  }
  if (claim.modifiedCount !== 1) return false;
  try {
    const delivery = await sendWelcomeEmail(user);
    if (!delivery.success) throw new Error("Welcome email delivery failed");
    await usersCollection().updateOne(
      { _id: user._id, welcomeEmailStatus: "sending" },
      {
        $set: { welcomeEmailStatus: "sent", welcomeEmailSentAt: new Date() },
        $unset: { welcomeEmailClaimedAt: "" },
      },
    );
    return true;
  } catch {
    try {
      await usersCollection().updateOne(
        { _id: user._id, welcomeEmailStatus: "sending" },
        { $set: { welcomeEmailStatus: "failed" }, $unset: { welcomeEmailClaimedAt: "" } },
      );
    } catch {
      console.error("Could not update the welcome email delivery status.");
    }
    console.error("Welcome email delivery failed.");
    return false;
  }
};

const findUserId = (value) => {
  if (!value) return null;
  if (ObjectId.isValid(value)) return new ObjectId(value);
  return value;
};

const otpDigest = (challengeId, code) =>
  createHmac("sha256", JWT_SECRET)
    .update(`${challengeId}:${code}`)
    .digest();

const isValidOtp = (challengeId, code, storedDigest) => {
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return false;
  const expected = otpDigest(challengeId, code);
  const stored = Buffer.from(storedDigest || "", "hex");
  return stored.length === expected.length && timingSafeEqual(stored, expected);
};

const recordSecurityEvent = async (userId, event, req) => {
  await securityEventsCollection().insertOne({
    userId,
    event,
    ip: typeof req.ip === "string" ? req.ip.slice(0, 100) : "Unknown",
    userAgent: String(req.get("user-agent") || "Unknown").slice(0, 240),
    createdAt: new Date(),
  });
};

const maskEmail = (email) => {
  const [local, domain] = email.split("@");
  return `${local.slice(0, 1)}${"*".repeat(Math.max(1, local.length - 1))}@${domain}`;
};

const issueOtpChallenge = async (user, purpose, req) => {
  const challenges = authChallengesCollection();
  const createdAt = new Date();
  const recentChallenge = await challenges.findOne({
    userId: user._id,
    purpose,
    createdAt: { $gt: new Date(createdAt.getTime() - OTP_RESEND_DELAY_MS) },
  });
  if (recentChallenge) {
    throw new AuthRouteError(429, "A verification code was sent recently. Try again in a minute.");
  }

  const challengeId = randomBytes(32).toString("hex");
  const code = String(randomInt(100000, 1000000));
  const expiresAt = new Date(createdAt.getTime() + OTP_TTL_MS);
  await challenges.insertOne({
    _id: challengeId,
    userId: user._id,
    purpose,
    codeDigest: otpDigest(challengeId, code).toString("hex"),
    attempts: 0,
    createdAt,
    expiresAt,
  });

  const purposeText =
    purpose === "login"
      ? "sign in"
      : purpose === "reset_password"
        ? "reset your password"
        : purpose === "verify_email"
          ? "verify your PKLUSTERs email address"
        : purpose === "enable_2fa"
          ? "enable two-factor authentication"
          : "disable two-factor authentication";
  try {
    const result = await sendMail({
      to: user.email,
      subject: purpose === "verify_email"
        ? "Verify your PKLUSTERs email address"
        : "Your PKLUSTERs verification code",
      body: `<p>Use this code to ${purposeText}:</p><p style="font-size:28px;font-weight:700;letter-spacing:8px">${code}</p><p>This code expires in 10 minutes and can only be used once. If you did not request it, you can ignore this email.</p>`,
    });
    if (!result.success) {
      throw new Error(result.error || "Verification email could not be sent");
    }
  } catch (error) {
    await challenges.deleteOne({ _id: challengeId });
    console.error(
      "Unable to deliver authentication code:",
      error instanceof Error ? error.message : error,
    );
    throw new AuthRouteError(502, "Unable to send a verification email right now.");
  }

  await recordSecurityEvent(
    user._id,
    purpose === "login"
      ? "signin_otp_sent"
      : purpose === "reset_password"
        ? "password_reset_otp_sent"
        : purpose === "verify_email"
          ? "email_verification_otp_sent"
        : "two_factor_otp_sent",
    req,
  );
  return { challengeId, expiresAt };
};

const consumeOtpChallenge = async ({ challengeId, code, purpose, userId }) => {
  const challenges = authChallengesCollection();
  const challenge = await challenges.findOne({
    _id: challengeId,
    purpose,
    ...(userId ? { userId } : {}),
  });
  if (!challenge) return { error: "Verification code is invalid or expired." };
  if (challenge.expiresAt.getTime() <= Date.now()) {
    await challenges.deleteOne({ _id: challengeId });
    return { error: "Verification code is invalid or expired.", challenge };
  }
  if (challenge.attempts >= OTP_MAX_ATTEMPTS) {
    await challenges.deleteOne({ _id: challengeId });
    return { error: "Too many attempts. Request a new verification code.", challenge };
  }

  if (!isValidOtp(challengeId, code, challenge.codeDigest)) {
    const attempts = challenge.attempts + 1;
    await challenges.updateOne(
      { _id: challengeId, attempts: challenge.attempts },
      { $inc: { attempts: 1 } },
    );
    if (attempts >= OTP_MAX_ATTEMPTS) {
      await challenges.deleteOne({ _id: challengeId });
      return { error: "Too many attempts. Request a new verification code.", challenge };
    }
    return { error: "The verification code is incorrect.", challenge };
  }

  const consumed = await challenges.deleteOne({
    _id: challengeId,
    purpose,
    codeDigest: challenge.codeDigest,
    expiresAt: { $gt: new Date() },
    ...(userId ? { userId } : {}),
  });
  if (consumed.deletedCount !== 1) {
    return { error: "Verification code is invalid or expired.", challenge };
  }
  return { challenge };
};

const respondToAuthError = (res, error, message) => {
  if (error instanceof AuthRouteError) {
    return res.status(error.status).json({ error: error.message });
  }
  console.error(message, error);
  return res.status(500).json({ error: "Internal server error" });
};

// Attach req.user (the MongoDB document) when a valid Bearer token is present
const auth = async (req, res, next) => {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: "Missing token" });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = await usersCollection().findOne(
      { _id: findUserId(payload.sub) },
      { projection: { passwordHash: 0 } },
    );
    if (!user) return res.status(401).json({ error: "User not found" });
    // passwordHash is projected out; re-fetch privately for password routes
    req.user = user;
    next();
  } catch {
    return res.status(401).json({ error: "Invalid or expired token" });
  }
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PASSWORD_MIN = 8;

router.post("/register", async (req, res) => {
  try {
    const { email, password, name } = req.body || {};
    if (typeof email !== "string" || !EMAIL_RE.test(email.trim()))
      return res.status(400).json({ error: "Valid email required" });
    if (typeof password !== "string" || password.length < PASSWORD_MIN)
      return res
        .status(400)
        .json({
          error: `Password must be at least ${PASSWORD_MIN} characters`,
        });

    const normalizedEmail = email.trim().toLowerCase();
    const existing = await usersCollection().findOne(
      { email: normalizedEmail },
      { collation: { locale: "en", strength: 2 } },
    );
    if (existing)
      return res
        .status(409)
        .json({ error: "An account with this email already exists" });

    const user = {
      email: normalizedEmail,
      name: typeof name === "string" && name.trim()
        ? name.trim().slice(0, 100)
        : normalizedEmail.split("@")[0],
      passwordHash: bcrypt.hashSync(password, 10),
      provider: "email",
      emailVerified: false,
      onboardingComplete: false,
      billingAddress: publicAddress(),
      residentialAddress: publicAddress(),
      createdAt: new Date(),
    };
    const result = await usersCollection().insertOne(user);
    const saved = { ...user, _id: result.insertedId };
    let verificationChallengeId;
    try {
      const challenge = await issueOtpChallenge(saved, "verify_email", req);
      verificationChallengeId = challenge.challengeId;
    } catch {
      console.error("New account email verification could not be delivered.");
    }
    await recordSecurityEvent(saved._id, "signup_email", req);
    res.status(201).json({
      token: sign(saved),
      user: publicUser(saved),
      verificationEmailSent: Boolean(verificationChallengeId),
      verificationChallengeId,
    });
  } catch (err) {
    if (err.code === 11000)
      return res
        .status(409)
        .json({ error: "An account with this email already exists" });
    console.error(err);
    res.status(500).json({ error: "Internal server error", detail: err.message });
  }
});

router.post("/email/verification/send", auth, async (req, res) => {
  try {
    if (req.user.emailVerified === true) {
      if (req.user.welcomeEmailStatus === "failed") {
        await sendWelcomeOnce(req.user);
      }
      return res.json({ ok: true, alreadyVerified: true });
    }
    const { challengeId, expiresAt } = await issueOtpChallenge(
      req.user,
      "verify_email",
      req,
    );
    res.json({
      ok: true,
      challengeId,
      expiresAt,
      email: maskEmail(req.user.email),
    });
  } catch (error) {
    respondToAuthError(res, error, "Email verification request failed");
  }
});

router.post("/email/verification/verify", auth, async (req, res) => {
  try {
    const { challengeId, code } = req.body || {};
    if (typeof challengeId !== "string" || !/^[a-f0-9]{64}$/.test(challengeId)) {
      return res.status(400).json({ error: "Verification code is invalid or expired." });
    }
    const result = await consumeOtpChallenge({
      challengeId,
      code,
      purpose: "verify_email",
      userId: req.user._id,
    });
    if (result.error) {
      return res.status(400).json({ error: result.error });
    }
    const update = await usersCollection().updateOne(
      { _id: req.user._id, email: req.user.email },
      { $set: { emailVerified: true, emailVerifiedAt: new Date(), updatedAt: new Date() } },
    );
    if (update.matchedCount !== 1) {
      return res.status(409).json({ error: "The account email changed. Request a new verification code." });
    }
    await recordSecurityEvent(req.user._id, "email_verified", req);

    await sendWelcomeOnce({ ...req.user, emailVerified: true });

    const updatedUser = await usersCollection().findOne({ _id: req.user._id });
    res.json({ ok: true, user: publicUser(updatedUser) });
  } catch (error) {
    respondToAuthError(res, error, "Email verification failed");
  }
});

router.post("/login", async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const normalizedEmail =
      typeof email === "string" ? email.trim().toLowerCase() : "";
    const user = await usersCollection().findOne(
      { email: normalizedEmail },
      { collation: { locale: "en", strength: 2 } },
    );
    if (
      !user ||
      !user.passwordHash ||
      !bcrypt.compareSync(password || "", user.passwordHash)
    ) {
      if (user) await recordSecurityEvent(user._id, "signin_failed", req);
      return res.status(401).json({ error: "Invalid email or password" });
    }

    if (user.twoFactorEnabled === true) {
      const { challengeId } = await issueOtpChallenge(user, "login", req);
      return res.json({
        requiresTwoFactor: true,
        challengeId,
        email: maskEmail(user.email),
      });
    }

    await recordSecurityEvent(user._id, "signin_success", req);
    res.json({ token: sign(user), user: publicUser(user) });

    // Fire-and-forget: notify the user about the new sign-in
    sendLoginAlert(user, req).catch((err) =>
      console.error("Login alert failed:", err),
    );
  } catch (err) {
    respondToAuthError(res, err, "Login failed");
  }
});

router.post("/login/verify-otp", async (req, res) => {
  try {
    const { challengeId, code } = req.body || {};
    if (
      typeof challengeId !== "string" ||
      !/^[a-f0-9]{64}$/.test(challengeId)
    ) {
      return res.status(400).json({ error: "Verification code is invalid or expired." });
    }

    const result = await consumeOtpChallenge({
      challengeId,
      code,
      purpose: "login",
    });
    const challenge = result.challenge;
    const user = challenge
      ? await usersCollection().findOne({ _id: challenge.userId })
      : null;
    if (result.error || !user || user.twoFactorEnabled !== true) {
      if (challenge) {
        await recordSecurityEvent(challenge.userId, "signin_otp_failed", req);
      }
      return res.status(401).json({
        error: result.error || "Verification code is invalid or expired.",
      });
    }

    await recordSecurityEvent(user._id, "signin_success", req);
    res.json({ token: sign(user), user: publicUser(user) });
    sendLoginAlert(user, req).catch((err) =>
      console.error("Login alert failed:", err),
    );
  } catch (err) {
    respondToAuthError(res, err, "Login verification failed");
  }
});

// Resend a login OTP code for an existing (unexpired) login challenge
router.post("/login/resend-otp", async (req, res) => {
  try {
    const { challengeId } = req.body || {};
    if (
      typeof challengeId !== "string" ||
      !/^[a-f0-9]{64}$/.test(challengeId)
    ) {
      return res.status(400).json({ error: "Invalid challenge" });
    }

    const challenges = authChallengesCollection();
    const challenge = await challenges.findOne({
      _id: challengeId,
      purpose: { $in: ["login", "reset_password"] },
    });
    if (!challenge) {
      return res.status(400).json({ error: "Verification code is invalid or expired." });
    }
    if (challenge.expiresAt.getTime() <= Date.now()) {
      await challenges.deleteOne({ _id: challengeId });
      return res.status(400).json({ error: "Verification code is invalid or expired." });
    }

    const user = await usersCollection().findOne({ _id: challenge.userId });
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    // Respect the resend delay measured from the original challenge creation
    const now = new Date();
    if (now.getTime() - challenge.createdAt.getTime() < OTP_RESEND_DELAY_MS) {
      const waitSeconds = Math.ceil(
        (OTP_RESEND_DELAY_MS - (now.getTime() - challenge.createdAt.getTime())) / 1000
      );
      return res.status(429).json({
        error: `Please wait ${waitSeconds} second${waitSeconds !== 1 ? "s" : ""} before requesting a new code.`,
      });
    }

    // Invalidate the old challenge and issue a fresh code
    await challenges.deleteOne({ _id: challengeId });
    const { challengeId: newChallengeId, expiresAt } = await issueOtpChallenge(
      user,
      challenge.purpose === "reset_password" ? "reset_password" : "login",
      req
    );
    res.json({
      challengeId: newChallengeId,
      email: maskEmail(user.email),
      expiresAt,
    });
  } catch (err) {
    respondToAuthError(res, err, "Resend OTP failed");
  }
});

// Forgot password — send a reset-password OTP to the user's email
router.post("/forgot-password", async (req, res) => {
  try {
    const { email } = req.body || {};
    const normalizedEmail =
      typeof email === "string" ? email.trim().toLowerCase() : "";
    if (!normalizedEmail || !EMAIL_RE.test(normalizedEmail)) {
      return res.status(400).json({ error: "Valid email required" });
    }

    // Don't reveal whether the email exists
    const user = await usersCollection().findOne(
      { email: normalizedEmail },
      { collation: { locale: "en", strength: 2 } }
    );
    if (!user || !user.passwordHash) {
      return res.json({
        message:
          "If an account with that email exists, a reset code has been sent.",
      });
    }

    const { challengeId, expiresAt } = await issueOtpChallenge(
      user,
      "reset_password",
      req
    );
    res.json({
      message: "A password reset code has been sent to your email.",
      challengeId,
      email: maskEmail(user.email),
      expiresAt,
    });
  } catch (err) {
    respondToAuthError(res, err, "Forgot password failed");
  }
});

// Reset password — verify the reset OTP and set a new password
router.post("/reset-password", async (req, res) => {
  try {
    const { challengeId, code, newPassword } = req.body || {};
    if (
      typeof challengeId !== "string" ||
      !/^[a-f0-9]{64}$/.test(challengeId)
    ) {
      return res.status(400).json({ error: "Invalid challenge" });
    }
    if (!newPassword || newPassword.length < PASSWORD_MIN) {
      return res.status(400).json({
        error: `Password must be at least ${PASSWORD_MIN} characters`,
      });
    }

    const result = await consumeOtpChallenge({
      challengeId,
      code,
      purpose: "reset_password",
    });
    const challenge = result.challenge;
    if (result.error || !challenge) {
      return res.status(400).json({
        error: result.error || "Verification code is invalid or expired.",
      });
    }

    const user = await usersCollection().findOne({ _id: challenge.userId });
    if (!user) {
      return res.status(404).json({ error: "User not found" });
    }

    await usersCollection().updateOne(
      { _id: user._id },
      { $set: { passwordHash: bcrypt.hashSync(newPassword, 10), updatedAt: new Date() } }
    );
    await recordSecurityEvent(user._id, "password_reset", req);
    res.json({ message: "Your password has been reset successfully." });
  } catch (err) {
    respondToAuthError(res, err, "Reset password failed");
  }
});

router.get("/security", auth, async (req, res) => {
  try {
    const events = await securityEventsCollection()
      .find({ userId: req.user._id })
      .sort({ createdAt: -1 })
      .limit(30)
      .project({ event: 1, ip: 1, userAgent: 1, createdAt: 1 })
      .toArray();
    res.json({
      twoFactorEnabled: req.user.twoFactorEnabled === true,
      events,
    });
  } catch (err) {
    respondToAuthError(res, err, "Unable to load security data");
  }
});

router.post("/security/two-factor/challenge", auth, async (req, res) => {
  try {
    const { action } = req.body || {};
    if (action !== "enable" && action !== "disable") {
      return res.status(400).json({ error: "Choose whether to enable or disable two-factor authentication." });
    }

    const user = await usersCollection().findOne({ _id: req.user._id });
    if (!user) return res.status(404).json({ error: "User not found" });
    if (action === "enable" && (user.provider !== "email" || !user.passwordHash)) {
      return res.status(400).json({
        error: "Email code verification is available for email-and-password sign-ins only.",
      });
    }
    if (action === "enable" && user.twoFactorEnabled === true) {
      return res.status(409).json({ error: "Two-factor authentication is already enabled." });
    }
    if (action === "disable" && user.twoFactorEnabled !== true) {
      return res.status(409).json({ error: "Two-factor authentication is already disabled." });
    }

    const purpose = action === "enable" ? "enable_2fa" : "disable_2fa";
    const { challengeId } = await issueOtpChallenge(user, purpose, req);
    res.json({ challengeId, email: maskEmail(user.email) });
  } catch (err) {
    respondToAuthError(res, err, "Unable to start two-factor verification");
  }
});

router.post("/security/two-factor/verify", auth, async (req, res) => {
  try {
    const { challengeId, code } = req.body || {};
    if (
      typeof challengeId !== "string" ||
      !/^[a-f0-9]{64}$/.test(challengeId)
    ) {
      return res.status(400).json({ error: "Verification code is invalid or expired." });
    }

    const challenges = authChallengesCollection();
    const challenge = await challenges.findOne({
      _id: challengeId,
      userId: req.user._id,
      purpose: { $in: ["enable_2fa", "disable_2fa"] },
    });
    if (!challenge) {
      return res.status(400).json({ error: "Verification code is invalid or expired." });
    }

    const result = await consumeOtpChallenge({
      challengeId,
      code,
      purpose: challenge.purpose,
      userId: req.user._id,
    });
    if (result.error) {
      await recordSecurityEvent(req.user._id, "two_factor_otp_failed", req);
      return res.status(400).json({ error: result.error });
    }

    const enabled = challenge.purpose === "enable_2fa";
    await usersCollection().updateOne(
      { _id: req.user._id },
      { $set: { twoFactorEnabled: enabled, updatedAt: new Date() } },
    );
    if (!enabled) {
      await challenges.deleteMany({
        userId: req.user._id,
        purpose: "login",
      });
    }
    await recordSecurityEvent(
      req.user._id,
      enabled ? "two_factor_enabled" : "two_factor_disabled",
      req,
    );
    res.json({ twoFactorEnabled: enabled });
  } catch (err) {
    respondToAuthError(res, err, "Unable to update two-factor authentication");
  }
});

router.get("/profile", auth, (req, res) => {
  res.json(publicUser(req.user));
});

router.post("/onboarding", auth, async (req, res) => {
  const { accountType } = req.body || {};
  if (!ACCOUNT_TYPES.has(accountType)) {
    return res.status(400).json({ error: "Choose client or developer" });
  }
  if (req.user.onboardingComplete !== false) {
    if (req.user.accountType === accountType) {
      return res.json(publicUser(req.user));
    }
    return res.status(409).json({ error: "Account type has already been selected" });
  }

  const updated = await usersCollection().updateOne(
    { _id: req.user._id, onboardingComplete: false },
    { $set: { accountType, onboardingComplete: true, updatedAt: new Date() } },
  );
  const updatedUser = await usersCollection().findOne({ _id: req.user._id });
  if (!updatedUser) return res.status(404).json({ error: "User not found" });
  if (
    updated.modifiedCount === 0 &&
    updatedUser.accountType !== accountType
  ) {
    return res.status(409).json({ error: "Account type has already been selected" });
  }
  res.json(publicUser(updatedUser));
});

router.put("/profile", auth, async (req, res) => {
  const {
    name,
    email,
    billingAddress,
    residentialAddress,
    taxInformation,
    invoicePreferences,
    currency,
  } = req.body || {};
  if (name !== undefined && (typeof name !== "string" || name.trim().length > 100))
    return res.status(400).json({ error: "Name must be 100 characters or fewer" });
  if (email !== undefined && (typeof email !== "string" || !EMAIL_RE.test(email)))
    return res.status(400).json({ error: "Valid email required" });
  if (currency !== undefined && currency !== "NGN")
    return res.status(400).json({ error: "Account currency is fixed to NGN" });
  const user = await usersCollection().findOne({ _id: req.user._id });
  if (!user) return res.status(404).json({ error: "User not found" });

  if (email !== undefined) {
    const clash = await usersCollection().findOne(
      { email: email.toLowerCase(), _id: { $ne: user._id } },
      { collation: { locale: "en", strength: 2 } },
    );
    if (clash) return res.status(409).json({ error: "Email already in use" });
  }

  const update = {};
  if (name !== undefined) update.name = name.trim();
  if (email !== undefined) {
    update.email = email.trim().toLowerCase();
    if (update.email !== user.email) {
      update.emailVerified = false;
      update.emailVerifiedAt = null;
    }
  }
  if (billingAddress !== undefined) {
    const normalized = normalizeAddress(billingAddress, user.billingAddress);
    if (!normalized) {
      return res.status(400).json({ error: "Billing address contains invalid or oversized fields" });
    }
    update.billingAddress = normalized;
  }
  if (residentialAddress !== undefined) {
    const normalized = normalizeAddress(residentialAddress, user.residentialAddress);
    if (!normalized) {
      return res.status(400).json({ error: "Residential address contains invalid or oversized fields" });
    }
    update.residentialAddress = normalized;
  }
  if (taxInformation !== undefined) {
    const normalized = normalizeTaxInfo(taxInformation, user.taxInformation);
    if (!normalized) {
      return res.status(400).json({ error: "Tax information contains invalid or oversized fields" });
    }
    update.taxInformation = normalized;
  }
  if (invoicePreferences !== undefined) {
    const normalized = normalizeInvoicePrefs(invoicePreferences, user.invoicePreferences);
    if (!normalized) {
      return res.status(400).json({ error: "Invoice preferences contain invalid or oversized fields" });
    }
    update.invoicePreferences = normalized;
  }
  await usersCollection().updateOne({ _id: user._id }, { $set: update });
  const updated = { ...user, ...update, _id: user._id };
  res.json(publicUser(updated));
});

router.put("/password", auth, async (req, res) => {
  const { oldPassword, newPassword } = req.body || {};
  // auth middleware strips passwordHash; fetch the full document
  const user = await usersCollection().findOne({ _id: req.user._id });
  if (!user) return res.status(401).json({ error: "User not found" });
  if (!user.passwordHash)
    return res
      .status(400)
      .json({ error: "Account uses GitHub login; no password set" });
  if (!bcrypt.compareSync(oldPassword || "", user.passwordHash))
    return res.status(401).json({ error: "Current password is incorrect" });
  if (!newPassword || newPassword.length < PASSWORD_MIN)
    return res
      .status(400)
      .json({ error: `Password must be at least ${PASSWORD_MIN} characters` });
  await usersCollection().updateOne(
    { _id: user._id },
    { $set: { passwordHash: bcrypt.hashSync(newPassword, 10) } },
  );
  res.json({ ok: true });
});

// ------------------------------------------------------------------
// GitHub OAuth (Sign in / Sign up with GitHub)
// ------------------------------------------------------------------
const GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID;
const GITHUB_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET;
const FRONTEND_BASE_URL =
  (process.env.FRONTEND_URL || "https://pkluster.online").split(",")[0].trim() ||
  "https://pkluster.online";

const githubCallbackUrl = (req) => {
  const proto =
    req.headers["x-forwarded-proto"] ||
    (req.socket && req.socket.encrypted ? "https" : "http");
  const host = req.headers["x-forwarded-host"] || req.headers.host || "";
  return `${proto}://${host}/api/auth/github/callback`;
};

router.get("/github", async (req, res) => {
  if (!GITHUB_CLIENT_ID || !GITHUB_CLIENT_SECRET) {
    return res.status(500).json({ error: "GitHub OAuth is not configured on the server." });
  }
  const params = new URLSearchParams({
    client_id: GITHUB_CLIENT_ID,
    redirect_uri: githubCallbackUrl(req),
    scope: "read:user user:email",
  });
  res.redirect(`https://github.com/login/oauth/authorize?${params.toString()}`);
});

router.get("/github/callback", async (req, res) => {
  let failureStage = "validating callback";
  try {
    const { code, error } = req.query || {};
    if (error) throw new AuthRouteError(400, `GitHub authorization failed: ${error}`);
    if (!code || typeof code !== "string") {
      throw new AuthRouteError(400, "Missing authorization code from GitHub.");
    }

    failureStage = "exchanging authorization code";
    const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        client_id: GITHUB_CLIENT_ID,
        client_secret: GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: githubCallbackUrl(req),
      }),
    });
    let tokenData;
    try {
      tokenData = await tokenRes.json();
    } catch {
      throw new AuthRouteError(502, "GitHub returned an invalid token response. Please try again.");
    }
    if (!tokenRes.ok || tokenData.error || !tokenData.access_token) {
      throw new AuthRouteError(
        400,
        `Failed to exchange GitHub code: ${tokenData.error_description || tokenData.error || "unknown error"}`,
      );
    }
    const accessToken = tokenData.access_token;

    failureStage = "fetching GitHub profile";
    const profileRes = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "User-Agent": "PKLUSTERs",
      },
    });
    if (!profileRes.ok) throw new AuthRouteError(400, "Failed to fetch GitHub profile.");
    const profile = await profileRes.json();

    failureStage = "verifying GitHub email";
    let email = profile.email;
    let emailRes;
    let verifiedEmails;
    let fetchedVerifiedEmails = false;
    if (!email) {
      emailRes = await fetch("https://api.github.com/user/emails", {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "User-Agent": "PKLUSTERs",
        },
      });
      if (emailRes.ok) {
        verifiedEmails = await emailRes.json();
        fetchedVerifiedEmails = true;
        const primary = Array.isArray(verifiedEmails)
          ? verifiedEmails.find((entry) => entry.primary && entry.verified)
          : undefined;
        if (primary) email = primary.email;
      }
    }
    if (!email) {
      throw new AuthRouteError(
        400,
        "GitHub account has no verified primary email. Add a verified email to your GitHub account and try again.",
      );
    }

    const verifiedEmailRes = emailRes || await fetch("https://api.github.com/user/emails", {
      headers: {
        Authorization: `******`,
        "User-Agent": "PKLUSTERs",
      },
    });
    if (!verifiedEmailRes.ok) {
      throw new AuthRouteError(400, "Unable to verify a primary email address with GitHub.");
    }
    if (!fetchedVerifiedEmails) verifiedEmails = await verifiedEmailRes.json();
    const verifiedPrimary = Array.isArray(verifiedEmails)
      ? verifiedEmails.find((entry) => entry.primary === true && entry.verified === true)
      : undefined;
    if (!verifiedPrimary?.email) {
      throw new AuthRouteError(
        400,
        "GitHub account has no verified primary email. Add a verified email to your GitHub account and try again.",
      );
    }
    email = verifiedPrimary.email;
    const normalizedEmail = email.toLowerCase();

    failureStage = "loading or creating account";
    const existing = await usersCollection().findOne(
      { email: normalizedEmail },
      { collation: { locale: "en", strength: 2 } },
    );
    const isNew = !existing;
    let user;
    if (isNew) {
      const newUser = {
        email: normalizedEmail,
        name: profile.name || profile.login || email.split("@")[0],
        provider: "github",
        emailVerified: true,
        githubId: String(profile.id),
        avatar: profile.avatar_url || null,
        onboardingComplete: false,
        billingAddress: publicAddress(),
        residentialAddress: publicAddress(),
        createdAt: new Date(),
      };
      const result = await usersCollection().insertOne(newUser);
      user = { ...newUser, _id: result.insertedId };
    } else {
      await usersCollection().updateOne(
        { _id: existing._id },
        {
          $set: {
            provider: "github",
            emailVerified: true,
            emailVerifiedAt: existing.emailVerifiedAt || new Date(),
            githubId: String(profile.id),
            avatar: profile.avatar_url || existing.avatar || null,
            updatedAt: new Date(),
          },
        },
      );
      user = { ...existing, provider: "github", emailVerified: true, githubId: String(profile.id) };
    }

    await recordSecurityEvent(
      user._id,
      isNew ? "signup_github" : "signin_success_github",
      req,
    );

    failureStage = "sending welcome email";
    if (isNew) await sendWelcomeOnce(user);

    // If two-factor authentication is enforced, require OTP verification
    // before issuing the session token — same flow as email login.
    if (user.twoFactorEnabled === true) {
      failureStage = "issuing two-factor challenge";
      const { challengeId } = await issueOtpChallenge(user, "login", req);
      failureStage = "building frontend redirect";
      const callback = new URL(`${FRONTEND_BASE_URL}/auth/callback`);
      callback.searchParams.set("requiresTwoFactor", "true");
      callback.searchParams.set("challengeId", challengeId);
      callback.searchParams.set("email", maskEmail(user.email));
      res.redirect(callback.toString());
      return;
    }

    failureStage = "issuing session token";
    const token = sign(user);
    const userProfile = publicUser(user);

    failureStage = "building frontend redirect";
    const callback = new URL(`${FRONTEND_BASE_URL}/auth/callback`);
    callback.searchParams.set("token", token);
    callback.searchParams.set("user", encodeURIComponent(JSON.stringify(userProfile)));
    res.redirect(callback.toString());
  } catch (err) {
    respondToAuthError(res, err, `GitHub callback failed during ${failureStage}`);
  }
});

export { auth as authenticateUser, router as authRouter };
