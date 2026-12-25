// Platform routes (ADMIN_API_KEY): add schools, set webhook secrets, issue new school keys.
const crypto = require("crypto");

const SLUG = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const COLUMNS = `id, slug, name, status, created_at,
  (admin_api_key_hash IS NOT NULL AND admin_api_key_hash <> '') AS has_admin_key,
  (webhook_secret IS NOT NULL AND webhook_secret <> '') AS has_webhook_secret`;

function newKey() {
  const key = crypto.randomBytes(32).toString("hex");
  return { key, hash: `sha256:${crypto.createHash("sha256").update(key).digest("hex")}` };
}

function registerSchoolRoutes(app, { pool, requirePlatformAdminKey }) {
  const fail = (res, err) => {
    if (err.code === "23505") return res.status(409).json({ error: "That school address is already taken" });
    console.error("School admin request failed", { code: err.code || "unknown" });
    return res.status(500).json({ error: "School request failed" });
  };

  app.get("/platform/schools", requirePlatformAdminKey, async (req, res) => {
    try {
      const { rows } = await pool.query(`SELECT ${COLUMNS} FROM schools ORDER BY id`);
      res.json({ schools: rows, base_domain: process.env.TENANT_BASE_DOMAIN || "" });
    } catch (err) { fail(res, err); }
  });

  app.post("/platform/schools", requirePlatformAdminKey, async (req, res) => {
    const slug = String(req.body?.slug || "").trim().toLowerCase();
    const name = String(req.body?.name || "").trim();
    const secret = String(req.body?.webhook_secret || "").trim();
    if (!SLUG.test(slug) || !name) {
      return res.status(400).json({ error: "A name and an address (lowercase letters, numbers, hyphens) are required" });
    }
    try {
      const { key, hash } = newKey();
      const { rows } = await pool.query(
        `INSERT INTO schools (slug, name, admin_api_key_hash, webhook_secret) VALUES ($1, $2, $3, $4) RETURNING ${COLUMNS}`,
        [slug, name, hash, secret || null]
      );
      res.status(201).json({ school: rows[0], admin_key: key });
    } catch (err) { fail(res, err); }
  });

  app.post("/platform/schools/:id/admin-key", requirePlatformAdminKey, async (req, res) => {
    if (!/^[1-9]\d*$/.test(req.params.id)) return res.status(400).json({ error: "Invalid school id" });
    try {
      const { key, hash } = newKey();
      const { rows } = await pool.query(
        `UPDATE schools SET admin_api_key_hash = $1, updated_at = NOW() WHERE id = $2 RETURNING ${COLUMNS}`,
        [hash, req.params.id]
      );
      if (!rows.length) return res.status(404).json({ error: "School not found" });
      // Anyone signed in with the old key is signed out.
      await pool.query("DELETE FROM staff_sessions WHERE kind = 'school_key' AND school_id = $1", [req.params.id]);
      res.json({ school: rows[0], admin_key: key });
    } catch (err) { fail(res, err); }
  });

  app.post("/platform/schools/:id/webhook-secret", requirePlatformAdminKey, async (req, res) => {
    const secret = String(req.body?.webhook_secret || "").trim();
    if (!/^[1-9]\d*$/.test(req.params.id) || !secret) return res.status(400).json({ error: "A webhook secret is required" });
    try {
      const { rows } = await pool.query(
        `UPDATE schools SET webhook_secret = $1, updated_at = NOW() WHERE id = $2 RETURNING ${COLUMNS}`,
        [secret, req.params.id]
      );
      if (!rows.length) return res.status(404).json({ error: "School not found" });
      res.json({ school: rows[0] });
    } catch (err) { fail(res, err); }
  });
}

module.exports = { registerSchoolRoutes };
