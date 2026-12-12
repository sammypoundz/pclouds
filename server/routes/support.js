// server/routes/support.js — customer support tickets
import { Router } from "express";
import { ObjectId } from "mongodb";
import { getDb } from "../db.js";
import { authenticateUser } from "./auth.js";

const router = Router();

const TICKET_STATUSES = new Set(["open", "pending", "closed"]);
const SUBJECT_MAX = 120;
const MESSAGE_MAX = 4000;

const publicTicket = (t) => ({
  _id: t._id,
  subject: t.subject,
  message: t.message,
  status: t.status,
  replies: (t.replies || []).map((r) => ({
    message: r.message,
    by: r.by,
    at: r.at,
  })),
  createdAt: t.createdAt,
  updatedAt: t.updatedAt,
});

// GET /api/support/tickets — list the signed-in user's tickets
router.get("/support/tickets", authenticateUser, async (req, res) => {
  try {
    const tickets = await getDb()
      .collection("supportTickets")
      .find({ userId: req.user._id })
      .sort({ createdAt: -1 })
      .limit(100)
      .toArray();
    res.json({ tickets: tickets.map(publicTicket) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Could not load tickets" });
  }
});

// POST /api/support/tickets — open a ticket
// Body: { subject, message }
router.post("/support/tickets", authenticateUser, async (req, res) => {
  try {
    const { subject, message } = req.body || {};
    if (
      typeof subject !== "string" ||
      !subject.trim() ||
      subject.length > SUBJECT_MAX
    ) {
      return res
        .status(400)
        .json({ error: `Subject is required (max ${SUBJECT_MAX} characters)` });
    }
    if (
      typeof message !== "string" ||
      !message.trim() ||
      message.length > MESSAGE_MAX
    ) {
      return res
        .status(400)
        .json({ error: `Message is required (max ${MESSAGE_MAX} characters)` });
    }

    const now = new Date();
    const doc = {
      userId: req.user._id,
      userEmail: req.user.email,
      subject: subject.trim(),
      message: message.trim(),
      status: "open",
      replies: [],
      createdAt: now,
      updatedAt: now,
    };
    const result = await getDb().collection("supportTickets").insertOne(doc);
    res
      .status(201)
      .json({ ticket: publicTicket({ ...doc, _id: result.insertedId }) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Could not create ticket" });
  }
});

// POST /api/support/tickets/:id/reply — add a user reply and reopen pending tickets
// Body: { message }
router.post(
  "/support/tickets/:id/reply",
  authenticateUser,
  async (req, res) => {
    try {
      const { message } = req.body || {};
      if (
        typeof message !== "string" ||
        !message.trim() ||
        message.length > MESSAGE_MAX
      ) {
        return res
          .status(400)
          .json({
            error: `Reply message is required (max ${MESSAGE_MAX} characters)`,
          });
      }

      if (!ObjectId.isValid(req.params.id)) {
        return res.status(404).json({ error: "Ticket not found" });
      }
      const db = getDb();
      const ticket = await db.collection("supportTickets").findOne({
        _id: new ObjectId(req.params.id),
        userId: req.user._id,
      });
      if (!ticket) return res.status(404).json({ error: "Ticket not found" });
      if (ticket.status === "closed") {
        return res
          .status(409)
          .json({ error: "This ticket is closed. Open a new ticket instead." });
      }

      const reply = { message: message.trim(), by: "user", at: new Date() };
      await db.collection("supportTickets").updateOne(
        { _id: ticket._id },
        {
          $set: {
            status: "open",
            updatedAt: new Date(),
          },
          $push: { replies: reply },
        },
      );
      res.json({ ok: true });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: "Could not add reply" });
    }
  },
);

export { router as supportRouter };
