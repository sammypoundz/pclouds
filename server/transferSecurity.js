import { createHmac, timingSafeEqual } from "node:crypto";

const transferSecret = process.env.RESOURCE_TRANSFER_SECRET || process.env.JWT_SECRET;

export function hasTransferSecret() {
  return Boolean(
    transferSecret &&
      transferSecret.length >= 32 &&
      !/(replace-with|change-me|placeholder)/i.test(transferSecret),
  );
}

export function transferCodeDigest(challengeId, code) {
  if (!hasTransferSecret()) throw new Error("Resource transfer secret is not configured.");
  return createHmac("sha256", transferSecret)
    .update(`${challengeId}:${code}`)
    .digest();
}

export function isValidTransferCode(challengeId, code, storedDigest) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code) || !hasTransferSecret()) {
    return false;
  }
  const expected = transferCodeDigest(challengeId, code);
  const stored = Buffer.from(storedDigest || "", "hex");
  return stored.length === expected.length && timingSafeEqual(stored, expected);
}

export function isTransferCodeExpired(expiresAt, now = new Date()) {
  const expiry = new Date(expiresAt);
  return Number.isNaN(expiry.getTime()) || expiry.getTime() <= now.getTime();
}

export function hasTransferAttemptsRemaining(attempts, maximum = 5) {
  return Number.isInteger(attempts) && attempts >= 0 && attempts < maximum;
}

export function canResendTransferCode(lastSentAt, now = new Date(), delayMs = 60_000) {
  const lastSent = new Date(lastSentAt);
  return !Number.isNaN(lastSent.getTime()) && now.getTime() - lastSent.getTime() >= delayMs;
}
