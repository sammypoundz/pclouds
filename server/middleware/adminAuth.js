export function requireAdminApiKey(req, res, next) {
  const key = process.env.ADMIN_API_KEY;
  const provided = (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!key || provided !== key) {
    return res.status(401).json({ error: "Unauthorized — invalid API key" });
  }
  next();
}
