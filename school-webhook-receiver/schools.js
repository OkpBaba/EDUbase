// Platform routes (ADMIN_API_KEY): add schools, set webhook secrets, issue new school keys.
const crypto = require("crypto");
const { hashPassword } = require("./auth");

const SLUG = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const COLUMNS = `id, slug, name, status, created_at,
  (admin_api_key_hash IS NOT NULL AND admin_api_key_hash <> '') AS has_admin_key,
  (webhook_secret IS NOT NULL AND webhook_secret <> '') AS has_webhook_secret`;

function newKey() {
  const key = crypto.randomBytes(32).toString("hex");
  return { key, hash: `sha256:${crypto.createHash("sha256").update(key).digest("hex")}` };
}

const ROLES = ["owner", "admin", "bursar", "storekeeper", "teacher"];
const PREFIX = { owner: "OWN", admin: "ADM", bursar: "BUR", storekeeper: "STR", teacher: "TCH" };
// No 0/O/1/l/I, so a password read out or copied by hand is not misread.
const PASSWORD_CHARS = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function newPassword() {
  return Array.from({ length: 10 }, () => PASSWORD_CHARS[crypto.randomInt(PASSWORD_CHARS.length)]).join("");
}

const clean = (value, max = 100) => String(value ?? "").trim().slice(0, max);
const isId = (value) => /^[1-9]\d*$/.test(String(value));

// Picks the next free code for a role in this school, e.g. BUR01, BUR02.
async function nextStaffCode(db, schoolId, role) {
  const { rows } = await db.query("SELECT staff_code FROM staff WHERE school_id = $1", [schoolId]);
  const taken = new Set(rows.map((r) => r.staff_code.toLowerCase()));
  for (let n = 1; n < 1000; n += 1) {
    const code = `${PREFIX[role]}${String(n).padStart(2, "0")}`;
    if (!taken.has(code.toLowerCase())) return code;
  }
  throw new Error("No free staff code");
}

async function insertStaff(db, schoolId, { code, first, last, role, email, phone }) {
  const password = newPassword();
  const staffCode = code || (await nextStaffCode(db, schoolId, role));
  // TCH01 and tch01 are the same code.
  if ((await db.query("SELECT 1 FROM staff WHERE school_id = $1 AND lower(staff_code) = lower($2)", [schoolId, staffCode])).rows.length) {
    const err = new Error("duplicate staff code");
    err.code = "23505";
    throw err;
  }
  const { rows } = await db.query(
    `INSERT INTO staff (school_id, staff_code, first_name, last_name, role, email, phone, password_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id, staff_code, first_name, last_name, role`,
    [schoolId, staffCode, first, last, role, email || null, phone || null, await hashPassword(password)]
  );
  return { ...rows[0], password };
}

function registerSchoolRoutes(app, { pool, requirePlatformAdminKey }) {
  const fail = (res, err, duplicate = "That school address is already taken") => {
    if (err.code === "23505") return res.status(409).json({ error: duplicate });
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
    const owner = req.body?.owner;
    if (!SLUG.test(slug) || !name) {
      return res.status(400).json({ error: "A name and an address (lowercase letters, numbers, hyphens) are required" });
    }
    if (owner && (!clean(owner.first_name) || !clean(owner.last_name))) {
      return res.status(400).json({ error: "The owner needs a first and last name" });
    }
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      const { key, hash } = newKey();
      const { rows } = await db.query(
        `INSERT INTO schools (slug, name, admin_api_key_hash, webhook_secret) VALUES ($1, $2, $3, $4) RETURNING ${COLUMNS}`,
        [slug, name, hash, secret || null]
      );
      // The school's first owner gets a login straight away, so someone can sign in and add the rest.
      const ownerLogin = owner
        ? await insertStaff(db, rows[0].id, {
            code: clean(owner.staff_code, 30), first: clean(owner.first_name), last: clean(owner.last_name),
            role: "owner", email: clean(owner.email, 200), phone: clean(owner.phone, 40),
          })
        : null;
      await db.query("COMMIT");
      res.status(201).json({ school: rows[0], admin_key: key, owner_login: ownerLogin });
    } catch (err) {
      await db.query("ROLLBACK").catch(() => {});
      fail(res, err);
    } finally {
      db.release();
    }
  });

  app.get("/platform/schools/:id/staff", requirePlatformAdminKey, async (req, res) => {
    if (!isId(req.params.id)) return res.status(400).json({ error: "Invalid school id" });
    try {
      const { rows } = await pool.query(
        `SELECT id, staff_code, first_name, last_name, role, email, phone, status, (password_hash IS NOT NULL) AS has_login
         FROM staff WHERE school_id = $1 ORDER BY id`, [req.params.id]);
      res.json({ staff: rows });
    } catch (err) { fail(res, err); }
  });

  app.post("/platform/schools/:id/staff", requirePlatformAdminKey, async (req, res) => {
    const body = req.body || {};
    const role = clean(body.role, 20);
    if (!isId(req.params.id) || !ROLES.includes(role) || !clean(body.first_name) || !clean(body.last_name)) {
      return res.status(400).json({ error: "First name, last name and a role are required" });
    }
    try {
      if (!(await pool.query("SELECT 1 FROM schools WHERE id = $1", [req.params.id])).rows.length) {
        return res.status(404).json({ error: "School not found" });
      }
      const login = await insertStaff(pool, req.params.id, {
        code: clean(body.staff_code, 30), first: clean(body.first_name), last: clean(body.last_name), role,
        email: clean(body.email, 200), phone: clean(body.phone, 40),
      });
      res.status(201).json({ login });
    } catch (err) { fail(res, err, "That staff code is already used in this school"); }
  });

  // Passwords are made here and shown once. Only a scrambled copy is stored.
  async function issuePasswords(db, schoolId, where, params) {
    const { rows } = await db.query(
      `SELECT id, staff_code, first_name, last_name, role FROM staff
       WHERE school_id = $1 AND status = 'active' AND ${where} ORDER BY id`, [schoolId, ...params]);
    const logins = [];
    for (const person of rows) {
      const password = newPassword();
      await db.query("UPDATE staff SET password_hash = $1, updated_at = NOW() WHERE id = $2 AND school_id = $3",
        [await hashPassword(password), person.id, schoolId]);
      await db.query("DELETE FROM staff_sessions WHERE staff_id = $1 AND school_id = $2", [person.id, schoolId]);
      logins.push({ ...person, password });
    }
    return logins;
  }

  app.post("/platform/schools/:id/staff/:staffId/password", requirePlatformAdminKey, async (req, res) => {
    if (!isId(req.params.id) || !isId(req.params.staffId)) return res.status(400).json({ error: "Invalid id" });
    try {
      const [login] = await issuePasswords(pool, req.params.id, "id = $2", [req.params.staffId]);
      if (!login) return res.status(404).json({ error: "Active staff member not found" });
      res.json({ login });
    } catch (err) { fail(res, err); }
  });

  // Gives a login to every active staff member who does not have one yet.
  app.post("/platform/schools/:id/staff-logins", requirePlatformAdminKey, async (req, res) => {
    if (!isId(req.params.id)) return res.status(400).json({ error: "Invalid school id" });
    try {
      res.json({ logins: await issuePasswords(pool, req.params.id, "password_hash IS NULL", []) });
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
