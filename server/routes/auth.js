import { Router } from "express";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { ObjectId } from "mongodb";
import { getDb } from "../db.js";
import { sendLoginAlert } from "../sendMail.js";

const router = Router();

const JWT_SECRET = process.env.JWT_SECRET || "dev-secret-change-me";
const ACCOUNT_TYPES = new Set(["client", "developer"]);
const sign = (user) =>
  jwt.sign({ sub: user._id, email: user.email }, JWT_SECRET, {
    expiresIn: "7d",
  });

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
  };
};

const usersCollection = () => getDb().collection("users");

const findUserId = (value) => {
  if (!value) return null;
  if (ObjectId.isValid(value)) return new ObjectId(value);
  return value;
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
    if (!email || !EMAIL_RE.test(email))
      return res.status(400).json({ error: "Valid email required" });
    if (!password || password.length < PASSWORD_MIN)
      return res
        .status(400)
        .json({
          error: `Password must be at least ${PASSWORD_MIN} characters`,
        });

    const normalizedEmail = email.toLowerCase();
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
      name: name || email.split("@")[0],
      passwordHash: bcrypt.hashSync(password, 10),
      provider: "email",
      onboardingComplete: false,
      createdAt: new Date(),
    };
    const result = await usersCollection().insertOne(user);
    const saved = { ...user, _id: result.insertedId };
    res.status(201).json({ token: sign(saved), user: publicUser(saved) });
  } catch (err) {
    if (err.code === 11000)
      return res
        .status(409)
        .json({ error: "An account with this email already exists" });
    console.error(err);
    res.status(500).json({ error: "Internal server error", detail: err.message });
  }
});

router.post("/login", async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const user = await usersCollection().findOne(
      { email: (email || "").toLowerCase() },
      { collation: { locale: "en", strength: 2 } },
    );
    if (
      !user ||
      !user.passwordHash ||
      !bcrypt.compareSync(password || "", user.passwordHash)
    )
      return res.status(401).json({ error: "Invalid email or password" });
    res.json({ token: sign(user), user: publicUser(user) });

    // Fire-and-forget: notify the user about the new sign-in
    sendLoginAlert(user, req).catch((err) =>
      console.error("Login alert failed:", err),
    );
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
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
  const { name, email } = req.body || {};
  if (email !== undefined && !EMAIL_RE.test(email))
    return res.status(400).json({ error: "Valid email required" });
  const user = await usersCollection().findOne({ _id: req.user._id });

  if (email !== undefined) {
    const clash = await usersCollection().findOne(
      { email: email.toLowerCase(), _id: { $ne: user._id } },
      { collation: { locale: "en", strength: 2 } },
    );
    if (clash) return res.status(409).json({ error: "Email already in use" });
  }

  const update = {};
  if (name !== undefined) update.name = name;
  if (email !== undefined) update.email = email.toLowerCase();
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

export { auth as authenticateUser, router as authRouter };
