// Staff logins and role permissions. The school admin key keeps owner-level access.
const crypto = require("crypto");

const SESSION_HOURS = 12;
const MAX_ATTEMPTS = 5;
const LOCK_MS = 15 * 60 * 1000;

const sha256 = (value) => crypto.createHash("sha256").update(value, "utf8").digest("hex");

function scrypt(password, salt) {
  return new Promise((resolve, reject) =>
    crypto.scrypt(password, salt, 64, (err, key) => (err ? reject(err) : resolve(key))));
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString("hex")}$${(await scrypt(password, salt)).toString("hex")}`;
}

async function checkPassword(password, stored) {
  const [scheme, salt, hash] = String(stored || "").split("$");
  // Hash even when there is no account, so response time does not reveal which codes exist.
  const actual = await scrypt(password, Buffer.from(salt || "00", "hex"));
  if (scheme !== "scrypt" || !hash) return false;
  const expected = Buffer.from(hash, "hex");
  return expected.length === actual.length && crypto.timingSafeEqual(actual, expected);
}

// What each role may do on top of owner/admin, who may do everything. Anything not listed is refused.
const ALL = ["bursar", "storekeeper", "teacher"];
const RULES = [
  ["GET", /^\/dashboard\/school$/, ALL],
  ["GET", /^\/dashboard\/(tickets|events|deliveries)$/, ["bursar", "storekeeper"]],
  ["POST", /^\/dashboard\/tickets\/\d+\/resend-receipt$/, ["bursar"]],
  ["POST", /^\/tickets\/[^/]+\/details$/, ["bursar"]],
  ["POST", /^\/tickets\/[^/]+\/issue$/, ["bursar", "storekeeper"]],
  ["GET", /^\/dashboard\/ledger$/, ["bursar", "storekeeper"]],
  ["POST", /^\/dashboard\/ledger$/, ["bursar"]],
  ["POST", /^\/dashboard\/store-issuances$/, ["storekeeper"]],
  ["GET", /^\/dashboard\/(students|classes)$/, ALL],
  ["GET", /^\/dashboard\/students\/\d+$/, ["bursar"]],
  ["POST", /^\/dashboard\/students$/, ["bursar"]],
  ["GET", /^\/dashboard\/(overview|reconciliation)$/, ["bursar"]],
  ["GET", /^\/dashboard\/sessions$/, ["bursar", "teacher"]],
  ["GET", /^\/dashboard\/(subjects|assessments|scores|questions|staff)$/, ["teacher"]],
  ["GET", /^\/dashboard\/students\/\d+\/results$/, ["teacher"]],
  ["POST", /^\/dashboard\/(assessments|scores|questions)$/, ["teacher"]],
];

function roleAllows(role, method, path) {
  if (role === "owner" || role === "admin") return true;
  const verb = method === "HEAD" ? "GET" : method;
  const clean = path.toLowerCase().replace(/\/+$/, "");
  return RULES.some(([m, pattern, roles]) => m === verb && pattern.test(clean) && roles.includes(role));
}

function createAuth({ pool, requireAdminKey }) {
  const attempts = new Map();

  async function requireAuth(req, res, next) {
    const token = req.header("x-session-token");
    if (!token) {
      return requireAdminKey(req, res, () => {
        req.actor = { role: "owner", staffId: null, name: "Admin key" };
        next();
      });
    }
    try {
      const { rows } = await pool.query(
        `SELECT st.id, st.role, st.first_name, st.last_name
         FROM staff_sessions s JOIN staff st ON st.id = s.staff_id AND st.school_id = s.school_id
         WHERE s.token_hash = $1 AND s.school_id = $2 AND s.expires_at > NOW() AND st.status = 'active'`,
        [sha256(token), req.schoolId]
      );
      if (!rows.length) return res.status(401).json({ error: "Your session has ended. Sign in again." });
      req.actor = { role: rows[0].role, staffId: rows[0].id, name: `${rows[0].first_name} ${rows[0].last_name}` };
      // originalUrl without the query string and the /api prefix.
      const path = req.originalUrl.split("?")[0].replace(/^\/api/i, "");
      if (!roleAllows(req.actor.role, req.method, path)) {
        return res.status(403).json({ error: "Your role does not allow this", code: "role_forbidden" });
      }
      // Teachers can only record work under their own name.
      if (req.actor.role === "teacher" && req.method === "POST" && req.body) {
        if (/\/(assessments|questions)\/?$/i.test(path)) req.body.created_by_staff_id = req.actor.staffId;
        if (/\/scores\/?$/i.test(path)) req.body.recorded_by_staff_id = req.actor.staffId;
      }
      return next();
    } catch (err) {
      console.error("Session check failed", { code: err.code || "unknown" });
      return res.status(500).json({ error: "Unable to check session" });
    }
  }

  async function login(req, res) {
    const code = String(req.body?.staff_code || "").trim();
    const password = String(req.body?.password || "");
    if (!code || !password || password.length > 200) {
      return res.status(400).json({ error: "Staff code and password are required" });
    }
    const key = `${req.schoolId}:${code.toLowerCase()}`;
    const record = attempts.get(key);
    if (record && record.until > Date.now() && record.count >= MAX_ATTEMPTS) {
      return res.status(429).json({ error: "Too many attempts. Try again in 15 minutes." });
    }
    // Count before the slow password check so parallel guesses cannot slip past the limit.
    const current = record && record.until > Date.now() ? record : { count: 0, until: Date.now() + LOCK_MS };
    current.count += 1;
    attempts.set(key, current);
    try {
      const { rows } = await pool.query(
        "SELECT id, role, first_name, last_name, password_hash FROM staff WHERE school_id = $1 AND staff_code = $2 AND status = 'active'",
        [req.schoolId, code]
      );
      if (!(await checkPassword(password, rows[0]?.password_hash))) {
        return res.status(401).json({ error: "Wrong staff code or password" });
      }
      attempts.delete(key);
      const token = crypto.randomBytes(32).toString("hex");
      await pool.query("DELETE FROM staff_sessions WHERE expires_at <= NOW()");
      await pool.query(
        `INSERT INTO staff_sessions (token_hash, school_id, staff_id, expires_at)
         VALUES ($1, $2, $3, NOW() + INTERVAL '${SESSION_HOURS} hours')`,
        [sha256(token), req.schoolId, rows[0].id]
      );
      return res.json({ token, actor: { role: rows[0].role, staffId: rows[0].id, name: `${rows[0].first_name} ${rows[0].last_name}` } });
    } catch (err) {
      console.error("Login failed", { code: err.code || "unknown" });
      return res.status(500).json({ error: "Unable to sign in" });
    }
  }

  async function logout(req, res) {
    const token = req.header("x-session-token");
    try {
      if (token) await pool.query("DELETE FROM staff_sessions WHERE token_hash = $1 AND school_id = $2", [sha256(token), req.schoolId]);
      return res.json({ status: "signed_out" });
    } catch (err) {
      console.error("Logout failed", { code: err.code || "unknown" });
      return res.status(500).json({ error: "Unable to sign out" });
    }
  }

  async function setPassword(req, res) {
    const password = req.body?.password;
    if (typeof password !== "string" || password.length < 8 || password.length > 200) {
      return res.status(400).json({ error: "Password must be at least 8 characters" });
    }
    if (!/^[1-9]\d*$/.test(req.params.id)) return res.status(400).json({ error: "Invalid staff id" });
    try {
      const { rows } = await pool.query("SELECT role FROM staff WHERE id = $1 AND school_id = $2", [req.params.id, req.schoolId]);
      if (!rows.length) return res.status(404).json({ error: "Staff profile not found" });
      if (rows[0].role === "owner" && req.actor.role !== "owner") {
        return res.status(403).json({ error: "Only an owner can change an owner's password", code: "role_forbidden" });
      }
      await pool.query("UPDATE staff SET password_hash = $1, updated_at = NOW() WHERE id = $2 AND school_id = $3",
        [await hashPassword(password), req.params.id, req.schoolId]);
      await pool.query("DELETE FROM staff_sessions WHERE staff_id = $1 AND school_id = $2", [req.params.id, req.schoolId]);
      return res.json({ status: "password_set" });
    } catch (err) {
      console.error("Set password failed", { code: err.code || "unknown" });
      return res.status(500).json({ error: "Unable to set password" });
    }
  }

  return { requireAuth, login, logout, setPassword };
}

module.exports = { createAuth, roleAllows, hashPassword, checkPassword };
