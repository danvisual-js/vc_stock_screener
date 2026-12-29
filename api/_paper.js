/**
 * api/_paper.js — saves/loads a person's paper-trading account, keyed by their access code.
 * Served as POST /api/subscribe?kind=paper  { action: "load" }  or  { action: "save", data: {...} }
 * Without a valid access code the app keeps the account on the device only.
 */
const db = require("./_db");
const access = require("./_access");

module.exports = async function paper(req, res) {
  const corsOk = access.cors(req, res, "POST, OPTIONS");
  if (req.method === "OPTIONS") return res.status(corsOk ? 200 : 403).end();
  res.setHeader("Cache-Control", "no-store");
  if (!corsOk) return res.status(403).json({ error: "forbidden" });
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  let body = req.body;
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { body = null; } }
  body = body || {};

  const who = await access.whoIs(req);
  if (who.tier === "free") return res.status(401).json({ error: "code_required" });
  if (!db.configured()) return res.status(503).json({ error: "db_not_configured" });
  const lim = await db.take(`rl:paper:${who.id}`, 90, 60);
  if (!lim.ok) return res.status(429).json({ error: "slow_down" });

  try {
    if (body.action === "load") {
      const rows = await db.rest(`paper_accounts?id=eq.${encodeURIComponent(who.id)}&select=data,updated_at`);
      return res.status(200).json({ data: rows && rows[0] ? rows[0].data : null, updatedAt: rows && rows[0] ? rows[0].updated_at : null });
    }
    if (body.action === "save") {
      const d = body.data;
      if (!d || typeof d !== "object" || typeof d.cash !== "number" || typeof d.pos !== "object") return res.status(400).json({ error: "bad_data" });
      const size = JSON.stringify(d).length;
      if (size > 150000) return res.status(413).json({ error: "too_large" });
      await db.rest("paper_accounts?on_conflict=id", {
        method: "POST",
        prefer: "resolution=merge-duplicates,return=minimal",
        body: { id: who.id, data: d, updated_at: new Date().toISOString() },
      });
      return res.status(200).json({ ok: true });
    }
    return res.status(400).json({ error: "unknown action" });
  } catch (e) {
    return res.status(500).json({ error: "save_failed" });
  }
};
