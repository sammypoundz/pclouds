import test from "node:test";
import assert from "node:assert/strict";

process.env.CLUSTER_ADMIN_EMAIL = "sagbo1035@gmail.com";
process.env.RESOURCE_TRANSFER_SECRET = "test-only-resource-transfer-secret";

const { isClusterAdmin } = await import("../server/clusterAccess.js");
const {
  canResendTransferCode,
  hasTransferAttemptsRemaining,
  isTransferCodeExpired,
  isValidTransferCode,
  transferCodeDigest,
} = await import("../server/transferSecurity.js");

test("cluster administrator access requires the configured verified email", () => {
  assert.equal(isClusterAdmin({ email: "SAGBO1035@gmail.com", emailVerified: true }), true);
  assert.equal(isClusterAdmin({ email: "sagbo1035@gmail.com", emailVerified: false }), false);
  assert.equal(isClusterAdmin({ email: "ordinary@example.com", emailVerified: true }), false);
  assert.equal(isClusterAdmin({ email: "sagbo1035@gmail.com", emailVerified: true, isAdmin: false }), true);
});

test("transfer verification stores a keyed digest and compares codes safely", () => {
  const digest = transferCodeDigest("challenge-1", "123456");
  assert.equal(digest.length, 32);
  assert.equal(digest.toString("hex").includes("123456"), false);
  assert.equal(isValidTransferCode("challenge-1", "123456", digest.toString("hex")), true);
  assert.equal(isValidTransferCode("challenge-1", "123457", digest.toString("hex")), false);
  assert.equal(isValidTransferCode("challenge-2", "123456", digest.toString("hex")), false);
  assert.equal(isValidTransferCode("challenge-1", "12345", digest.toString("hex")), false);
});

test("transfer verification expires and limits attempts and resends", () => {
  const now = new Date("2026-12-14T12:00:00Z");
  assert.equal(isTransferCodeExpired(new Date(now.getTime() + 1), now), false);
  assert.equal(isTransferCodeExpired(now, now), true);
  assert.equal(hasTransferAttemptsRemaining(4, 5), true);
  assert.equal(hasTransferAttemptsRemaining(5, 5), false);
  assert.equal(canResendTransferCode(new Date(now.getTime() - 60_000), now), true);
  assert.equal(canResendTransferCode(new Date(now.getTime() - 59_999), now), false);
});
