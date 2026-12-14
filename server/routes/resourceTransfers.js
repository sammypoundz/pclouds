import { Router } from "express";
import { randomBytes, randomInt } from "node:crypto";
import { ObjectId } from "mongodb";
import { getDb, getMongoClient } from "../db.js";
import { authenticateUser } from "./auth.js";
import {
  sendResourceTransferCode,
  sendResourceTransferNotice,
} from "../sendMail.js";
import {
  canResendTransferCode,
  hasTransferAttemptsRemaining,
  hasTransferSecret,
  isTransferCodeExpired,
  isValidTransferCode,
  transferCodeDigest,
} from "../transferSecurity.js";

const router = Router();
const CODE_TTL_MS = 10 * 60 * 1000;
const CODE_RESEND_MS = 60 * 1000;
const CODE_MAX_ATTEMPTS = 5;
const CODE_MAX_RESENDS = 3;
const MAX_TRANSFER_ITEMS = 50;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const parseSelectionId = (value) => {
  if (typeof value !== "string") return null;
  const splitAt = value.indexOf(":");
  if (splitAt < 1) return null;
  const kind = value.slice(0, splitAt);
  const id = value.slice(splitAt + 1);
  if (!ObjectId.isValid(id)) return null;
  return { kind, id: new ObjectId(id) };
};

const publicResource = ({ id, kind, name, type, status, parentClusterId, monthlyCostUSD }) => ({
  id,
  kind,
  name,
  type,
  status,
  ...(parentClusterId ? { parentClusterId: String(parentClusterId) } : {}),
  ...(typeof monthlyCostUSD === "number" ? { monthlyCostUSD } : {}),
});

async function loadTransferableResources(userId) {
  const db = getDb();
  const [services, clusters] = await Promise.all([
    db.collection("services")
      .find({ userId, "details.clusterId": { $exists: false } })
      .sort({ createdAt: -1 })
      .toArray(),
    db.collection("clusters").find({ ownerId: userId, deletedAt: { $exists: false } })
      .sort({ updatedAt: -1 }).toArray(),
  ]);
  const clusterIds = clusters.map((cluster) => cluster._id);
  const clusterResources = clusterIds.length
    ? await db.collection("clusterResources")
      .find({ clusterId: { $in: clusterIds }, deletedAt: { $exists: false } })
      .sort({ createdAt: -1 }).toArray()
    : [];
  const clusterById = new Map(clusters.map((cluster) => [String(cluster._id), cluster]));
  return [
    ...services.map((service) => publicResource({
      id: `service:${service._id}`,
      kind: "service",
      name: service.name,
      type: service.type,
      status: service.status,
    })),
    ...clusters.map((cluster) => publicResource({
      id: `cluster:${cluster._id}`,
      kind: "cluster",
      name: cluster.name,
      type: "cluster",
      status: cluster.status,
      monthlyCostUSD: cluster.monthlyCostUSD,
    })),
    ...clusterResources.map((resource) => publicResource({
      id: `clusterResource:${resource._id}`,
      kind: "clusterResource",
      name: resource.name,
      type: resource.type,
      status: resource.status,
      parentClusterId: clusterById.get(String(resource.clusterId))?._id,
      monthlyCostUSD: resource.monthlyCostUSD,
    })),
  ];
}

async function makeChallenge(transfer, recipient, sender, resendCount = 0) {
  const db = getDb();
  const now = new Date();
  const recent = await db.collection("resourceTransferChallenges").findOne({
    senderId: sender._id,
    recipientId: recipient._id,
    createdAt: { $gt: new Date(now.getTime() - CODE_RESEND_MS) },
  });
  if (recent) {
    const error = new Error("A verification code was sent recently. Try again in a minute.");
    error.status = 429;
    throw error;
  }
  const challengeId = randomBytes(32).toString("hex");
  const code = String(randomInt(100000, 1000000));
  const expiresAt = new Date(now.getTime() + CODE_TTL_MS);
  await db.collection("resourceTransferChallenges").insertOne({
    _id: challengeId,
    transferId: transfer._id,
    senderId: sender._id,
    recipientId: recipient._id,
    recipientEmail: recipient.email,
    codeDigest: transferCodeDigest(challengeId, code).toString("hex"),
    attempts: 0,
    resendCount,
    createdAt: now,
    expiresAt,
  });
  try {
    const delivery = await sendResourceTransferCode({
      to: recipient.email,
      recipientName: recipient.name,
      senderName: sender.name,
      senderEmail: sender.email,
      resources: transfer.resources,
      code,
    });
    if (!delivery.success) throw new Error("Transfer verification email delivery failed");
  } catch {
    await db.collection("resourceTransferChallenges").deleteOne({ _id: challengeId });
    const error = new Error("Unable to send the recipient verification email right now.");
    error.status = 502;
    throw error;
  }
  return { challengeId, expiresAt };
}

router.get("/resource-transfers/resources", authenticateUser, async (req, res) => {
  if (req.user.emailVerified !== true) {
    return res.status(403).json({ error: "Verify your account email before transferring resources." });
  }
  res.json({ resources: await loadTransferableResources(req.user._id) });
});

router.get("/resource-transfers/history", authenticateUser, async (req, res) => {
  const transfers = await getDb().collection("resourceTransfers")
    .find({ $or: [{ fromUserId: req.user._id }, { toUserId: req.user._id }] })
    .sort({ createdAt: -1 })
    .limit(100)
    .toArray();
  res.json({ transfers });
});

router.get("/resource-transfers/pending", authenticateUser, async (req, res) => {
  const [incomingTransfers, awaitingConfirmation] = await Promise.all([
    getDb().collection("resourceTransfers").find({
      toUserId: req.user._id,
      status: "verifying_recipient",
    }).sort({ createdAt: -1 }).toArray(),
    getDb().collection("resourceTransfers").find({
      fromUserId: req.user._id,
      status: "awaiting_confirmation",
    }).sort({ createdAt: -1 }).toArray(),
  ]);
  const incomingIds = incomingTransfers.map((transfer) => transfer._id);
  const challenges = incomingIds.length
    ? await getDb().collection("resourceTransferChallenges").find({
      transferId: { $in: incomingIds },
      recipientId: req.user._id,
    }).sort({ createdAt: -1 }).toArray()
    : [];
  const latestChallenges = new Map();
  for (const challenge of challenges) {
    if (!latestChallenges.has(String(challenge.transferId))) {
      latestChallenges.set(String(challenge.transferId), challenge);
    }
  }
  const incoming = incomingTransfers.map((transfer) => {
    const challenge = latestChallenges.get(String(transfer._id));
    return {
      ...transfer,
      challengeId: challenge?._id,
      codeExpiresAt: challenge?.expiresAt,
    };
  });
  res.json({ incoming, awaitingConfirmation });
});

router.post("/resource-transfers", authenticateUser, async (req, res) => {
  if (!hasTransferSecret()) {
    return res.status(503).json({ error: "Resource transfer verification is not configured." });
  }
  if (req.user.emailVerified !== true) {
    return res.status(403).json({ error: "Verify your account email before transferring resources." });
  }
  const { recipientEmail, resourceIds } = req.body || {};
  if (typeof recipientEmail !== "string" || !EMAIL_RE.test(recipientEmail.trim())) {
    return res.status(400).json({ error: "Enter a valid recipient email address." });
  }
  if (!Array.isArray(resourceIds) || resourceIds.length < 1 || resourceIds.length > MAX_TRANSFER_ITEMS) {
    return res.status(400).json({ error: `Select between 1 and ${MAX_TRANSFER_ITEMS} resources.` });
  }
  const normalizedEmail = recipientEmail.trim().toLowerCase();
  if (normalizedEmail === req.user.email.trim().toLowerCase()) {
    return res.status(400).json({ error: "You cannot transfer resources to your own account." });
  }
  const recipient = await getDb().collection("users").findOne(
    { email: normalizedEmail, emailVerified: true },
    { collation: { locale: "en", strength: 2 }, projection: { passwordHash: 0 } },
  );
  if (!recipient) {
    return res.status(404).json({ error: "No account with a verified email address was found for that recipient." });
  }
  const recentRequest = await getDb().collection("resourceTransfers").findOne({
    fromUserId: req.user._id,
    toUserId: recipient._id,
    createdAt: { $gt: new Date(Date.now() - CODE_RESEND_MS) },
  });
  if (recentRequest) {
    return res.status(429).json({ error: "A transfer verification was requested recently. Wait one minute before trying again." });
  }

  const selectedIds = resourceIds.map(parseSelectionId);
  if (selectedIds.some((entry) => !entry || !["service", "cluster"].includes(entry.kind))) {
    return res.status(400).json({
      error: "Connected resources must be transferred with their cluster. Select the cluster to include its resources.",
    });
  }
  const keys = selectedIds.map(({ kind, id }) => `${kind}:${id}`);
  if (new Set(keys).size !== keys.length) {
    return res.status(400).json({ error: "A resource was selected more than once." });
  }
  const db = getDb();
  const serviceIds = selectedIds.filter((entry) => entry.kind === "service").map((entry) => entry.id);
  const clusterIds = selectedIds.filter((entry) => entry.kind === "cluster").map((entry) => entry.id);
  const [services, clusters] = await Promise.all([
    serviceIds.length
      ? db.collection("services").find({ _id: { $in: serviceIds }, userId: req.user._id }).toArray()
      : [],
    clusterIds.length
      ? db.collection("clusters").find({
        _id: { $in: clusterIds },
        ownerId: req.user._id,
        deletedAt: { $exists: false },
      }).toArray()
      : [],
  ]);
  if (services.length !== serviceIds.length || clusters.length !== clusterIds.length) {
    return res.status(404).json({ error: "One or more selected resources are no longer available to your account." });
  }
  const childResources = clusterIds.length
    ? await db.collection("clusterResources")
      .find({ clusterId: { $in: clusterIds }, deletedAt: { $exists: false } })
      .toArray()
    : [];
  const resources = [
    ...services.map((service) => publicResource({
      id: `service:${service._id}`,
      kind: "service",
      name: service.name,
      type: service.type,
      status: service.status,
    })),
    ...clusters.map((cluster) => publicResource({
      id: `cluster:${cluster._id}`,
      kind: "cluster",
      name: cluster.name,
      type: "cluster",
      status: cluster.status,
      monthlyCostUSD: cluster.monthlyCostUSD,
    })),
    ...childResources.map((resource) => publicResource({
      id: `clusterResource:${resource._id}`,
      kind: "clusterResource",
      name: resource.name,
      type: resource.type,
      status: resource.status,
      parentClusterId: resource.clusterId,
      monthlyCostUSD: resource.monthlyCostUSD,
    })),
  ];
  const now = new Date();
  const transfer = {
    fromUserId: req.user._id,
    fromEmail: req.user.email,
    fromName: req.user.name || req.user.email,
    toUserId: recipient._id,
    toEmail: recipient.email,
    toName: recipient.name || recipient.email,
    resources,
    status: "verifying_recipient",
    resendCount: 0,
    lastCodeSentAt: now,
    createdAt: now,
    updatedAt: now,
  };
  const inserted = await db.collection("resourceTransfers").insertOne(transfer);
  transfer._id = inserted.insertedId;
  try {
    const challenge = await makeChallenge(transfer, recipient, req.user);
    res.status(201).json({
      transferId: String(transfer._id),
      challengeId: challenge.challengeId,
      expiresAt: challenge.expiresAt,
      recipientEmail: recipient.email,
      resources,
    });
  } catch (error) {
    await db.collection("resourceTransfers").updateOne(
      { _id: transfer._id, status: "verifying_recipient" },
      { $set: { status: "email_failed", updatedAt: new Date() } },
    );
    res.status(error.status || 502).json({ error: error.message || "Unable to send verification email." });
  }
});

router.post("/resource-transfers/:id/resend", authenticateUser, async (req, res) => {
  if (req.user.emailVerified !== true) {
    return res.status(403).json({ error: "Verify your account email before managing a transfer." });
  }
  if (!hasTransferSecret()) {
    return res.status(503).json({ error: "Resource transfer verification is not configured." });
  }
  if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid transfer id." });
  const db = getDb();
  const transferId = new ObjectId(req.params.id);
  const transfer = await db.collection("resourceTransfers").findOne({
    _id: transferId,
    $or: [{ fromUserId: req.user._id }, { toUserId: req.user._id }],
    status: "verifying_recipient",
  });
  if (!transfer) return res.status(404).json({ error: "Pending transfer not found." });
  if (transfer.resendCount >= CODE_MAX_RESENDS) {
    return res.status(429).json({ error: "The maximum number of code resends has been reached." });
  }
  if (!canResendTransferCode(transfer.lastCodeSentAt || transfer.createdAt, new Date(), CODE_RESEND_MS)) {
    return res.status(429).json({ error: "Wait one minute before requesting another code." });
  }
  const recipient = await db.collection("users").findOne({
    _id: transfer.toUserId,
    email: transfer.toEmail,
    emailVerified: true,
  });
  if (!recipient) return res.status(409).json({ error: "Recipient email is no longer verified." });
  const sender = await db.collection("users").findOne(
    { _id: transfer.fromUserId },
    { projection: { _id: 1, name: 1, email: 1 } },
  );
  if (!sender) return res.status(409).json({ error: "Transfer sender account is unavailable." });
  const updated = await db.collection("resourceTransfers").findOneAndUpdate(
    {
      _id: transferId,
      $or: [{ fromUserId: req.user._id }, { toUserId: req.user._id }],
      status: "verifying_recipient",
      resendCount: transfer.resendCount,
    },
    { $inc: { resendCount: 1 }, $set: { updatedAt: new Date(), lastCodeSentAt: new Date() } },
    { returnDocument: "after" },
  );
  const currentTransfer = updated?.value || updated;
  if (!currentTransfer) return res.status(409).json({ error: "Transfer changed. Refresh and try again." });
  await db.collection("resourceTransferChallenges").deleteMany({ transferId });
  try {
    const challenge = await makeChallenge(
      currentTransfer,
      recipient,
      sender,
      currentTransfer.resendCount,
    );
    res.json({ ok: true, challengeId: challenge.challengeId, expiresAt: challenge.expiresAt });
  } catch (error) {
    res.status(error.status || 502).json({ error: error.message || "Unable to resend verification email." });
  }
});

router.post("/resource-transfers/:id/verify", authenticateUser, async (req, res) => {
  if (req.user.emailVerified !== true) {
    return res.status(403).json({ error: "Verify your account email before accepting a transfer." });
  }
  if (!hasTransferSecret()) {
    return res.status(503).json({ error: "Resource transfer verification is not configured." });
  }
  if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid transfer id." });
  const { challengeId, code } = req.body || {};
  if (typeof challengeId !== "string" || !/^[a-f0-9]{64}$/.test(challengeId)) {
    return res.status(400).json({ error: "Verification code is invalid or expired." });
  }
  const db = getDb();
  const transferId = new ObjectId(req.params.id);
  const challenge = await db.collection("resourceTransferChallenges").findOne({
    _id: challengeId,
    transferId,
    recipientId: req.user._id,
  });
  if (!challenge || isTransferCodeExpired(challenge.expiresAt)) {
    return res.status(400).json({ error: "Verification code is invalid or expired." });
  }
  if (!hasTransferAttemptsRemaining(challenge.attempts, CODE_MAX_ATTEMPTS)) {
    await db.collection("resourceTransferChallenges").deleteOne({ _id: challengeId });
    return res.status(429).json({ error: "Too many incorrect attempts. Request a new code." });
  }
  if (!isValidTransferCode(challengeId, code, challenge.codeDigest)) {
    const attempt = await db.collection("resourceTransferChallenges").updateOne(
      { _id: challengeId, attempts: challenge.attempts },
      { $inc: { attempts: 1 } },
    );
    if (!attempt.modifiedCount) return res.status(429).json({ error: "Too many incorrect attempts. Request a new code." });
    if (challenge.attempts + 1 >= CODE_MAX_ATTEMPTS) {
      await db.collection("resourceTransferChallenges").deleteOne({
        _id: challengeId,
        attempts: CODE_MAX_ATTEMPTS,
      });
      return res.status(429).json({ error: "Too many incorrect attempts. Request a new code." });
    }
    return res.status(400).json({ error: "The verification code is incorrect." });
  }
  const recipient = await db.collection("users").findOne({
    _id: req.user._id,
    email: challenge.recipientEmail,
    emailVerified: true,
  });
  if (!recipient) return res.status(409).json({ error: "Recipient email is no longer verified." });
  const consumed = await db.collection("resourceTransferChallenges").deleteOne({
    _id: challengeId,
    codeDigest: challenge.codeDigest,
    expiresAt: { $gt: new Date() },
  });
  if (consumed.deletedCount !== 1) return res.status(400).json({ error: "Verification code is invalid or expired." });
  const updated = await db.collection("resourceTransfers").updateOne(
    { _id: transferId, toUserId: req.user._id, status: "verifying_recipient" },
    { $set: { status: "awaiting_confirmation", recipientVerifiedAt: new Date(), updatedAt: new Date() } },
  );
  if (!updated.modifiedCount) return res.status(409).json({ error: "Transfer is no longer pending." });
  const transfer = await db.collection("resourceTransfers").findOne({ _id: transferId });
  res.json({
    transfer: {
      id: String(transfer._id),
      fromName: transfer.fromName,
      fromEmail: transfer.fromEmail,
      toName: transfer.toName,
      toEmail: transfer.toEmail,
      resources: transfer.resources,
      status: transfer.status,
    },
  });
});

router.post("/resource-transfers/:id/confirm", authenticateUser, async (req, res) => {
  if (req.user.emailVerified !== true) {
    return res.status(403).json({ error: "Verify your account email before confirming a transfer." });
  }
  if (!ObjectId.isValid(req.params.id)) return res.status(400).json({ error: "Invalid transfer id." });
  if (req.body?.confirm !== true) return res.status(400).json({ error: "Explicit transfer confirmation is required." });
  const db = getDb();
  const transferId = new ObjectId(req.params.id);
  const session = getMongoClient().startSession();
  let completedTransfer;
  try {
    await session.withTransaction(async () => {
      const transfer = await db.collection("resourceTransfers").findOne(
        { _id: transferId, fromUserId: req.user._id, status: "awaiting_confirmation" },
        { session },
      );
      if (!transfer) {
        const error = new Error("Confirmed transfer not found. Verify the recipient email again.");
        error.status = 409;
        throw error;
      }
      const recipient = await db.collection("users").findOne(
        { _id: transfer.toUserId, email: transfer.toEmail, emailVerified: true },
        { session, projection: { _id: 1, email: 1, name: 1 } },
      );
      if (!recipient) {
        const error = new Error("Recipient email is no longer verified.");
        error.status = 409;
        throw error;
      }
      for (const resource of transfer.resources) {
        if (resource.kind === "service") {
          const resourceId = new ObjectId(resource.id.slice("service:".length));
          const result = await db.collection("services").updateOne(
            { _id: resourceId, userId: transfer.fromUserId, status: resource.status },
            { $set: { userId: transfer.toUserId, updatedAt: new Date() } },
            { session },
          );
          if (result.modifiedCount !== 1) {
            const error = new Error("A selected service changed ownership. No resources were transferred.");
            error.status = 409;
            throw error;
          }
        } else if (resource.kind === "cluster") {
          const clusterId = new ObjectId(resource.id.slice("cluster:".length));
          const currentChildren = await db.collection("clusterResources").find(
            { clusterId, deletedAt: { $exists: false } },
            { session },
          ).toArray();
          const expectedChildren = transfer.resources.filter(
            (child) => child.kind === "clusterResource" && child.parentClusterId === String(clusterId),
          );
          const currentChildState = currentChildren
            .map((child) => `${child._id}:${child.name}:${child.type}:${child.status}`)
            .sort();
          const expectedChildState = expectedChildren
            .map((child) => `${child.id.slice("clusterResource:".length)}:${child.name}:${child.type}:${child.status}`)
            .sort();
          if (
            currentChildState.length !== expectedChildState.length ||
            currentChildState.some((state, index) => state !== expectedChildState[index])
          ) {
            const error = new Error("Cluster resources changed after the transfer was requested. No resources were transferred.");
            error.status = 409;
            throw error;
          }
          const result = await db.collection("clusters").updateOne(
            {
              _id: clusterId,
              ownerId: transfer.fromUserId,
              status: resource.status,
              deletedAt: { $exists: false },
            },
            { $set: { ownerId: transfer.toUserId, updatedAt: new Date() } },
            { session },
          );
          if (result.modifiedCount !== 1) {
            const error = new Error("A selected cluster changed ownership. No resources were transferred.");
            error.status = 409;
            throw error;
          }
          await db.collection("clusterResources").updateMany(
            { clusterId, deletedAt: { $exists: false } },
            { $set: { ownerId: transfer.toUserId, updatedAt: new Date() } },
            { session },
          );
          const linkedServiceIds = currentChildren
            .map((child) => child.serviceId)
            .filter(Boolean);
          if (linkedServiceIds.length) {
            await db.collection("services").updateMany(
              { _id: { $in: linkedServiceIds }, userId: transfer.fromUserId },
              { $set: { userId: transfer.toUserId, updatedAt: new Date() } },
              { session },
            );
          }
        }
      }
      const completedAt = new Date();
      const marked = await db.collection("resourceTransfers").updateOne(
        { _id: transferId, fromUserId: req.user._id, status: "awaiting_confirmation" },
        { $set: { status: "completed", completedAt, updatedAt: completedAt } },
        { session },
      );
      if (marked.modifiedCount !== 1) {
        const error = new Error("Transfer state changed. No resources were transferred.");
        error.status = 409;
        throw error;
      }
      await db.collection("resourceTransferAudit").insertOne({
        transferId,
        fromUserId: transfer.fromUserId,
        toUserId: transfer.toUserId,
        resources: transfer.resources,
        action: "resource_transfer.completed",
        createdAt: completedAt,
      }, { session });
      completedTransfer = { ...transfer, status: "completed", completedAt };
    });
  } catch (error) {
    if (error.status) return res.status(error.status).json({ error: error.message });
    console.error("Resource transfer transaction failed; transaction rolled back.");
    return res.status(503).json({
      error: "The transfer could not be completed atomically. No ownership changes were applied.",
    });
  } finally {
    await session.endSession();
  }

  const notices = await Promise.allSettled([
    sendResourceTransferNotice({
      to: completedTransfer.fromEmail,
      recipientName: completedTransfer.fromName,
      subject: "Your PKLUSTERs resource transfer is complete",
      title: "Transfer completed",
      body: `Your resources were transferred to ${completedTransfer.toName} (${completedTransfer.toEmail}). Historical invoices and payment records remain with the account that originally incurred them.`,
    }),
    sendResourceTransferNotice({
      to: completedTransfer.toEmail,
      recipientName: completedTransfer.toName,
      subject: "Resources were transferred to your PKLUSTERs account",
      title: "Resources are now in your account",
      body: `${completedTransfer.fromName} (${completedTransfer.fromEmail}) transferred ${completedTransfer.resources.length} selected resource records to your account.`,
    }),
  ]);
  const notificationsSent = notices.every(
    (result) => result.status === "fulfilled" && result.value?.success === true,
  );
  await db.collection("resourceTransfers").updateOne(
    { _id: transferId, status: "completed" },
    { $set: { notificationsSent, notificationsUpdatedAt: new Date() } },
  );
  res.json({
    transfer: { ...completedTransfer, notificationsSent },
    message: "Resource ownership was transferred.",
  });
});

export { router as resourceTransfersRouter };
