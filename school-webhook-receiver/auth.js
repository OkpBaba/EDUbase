// Staff logins and role permissions. Every school user signs in with a staff code and their own password.
const crypto = require("crypto");

const SESSION_HOURS = 12;
const MAX_ATTEMPTS = 5;
const LOCK_MS = 15 * 60 * 1000;

const sha256 = (value) => crypto.createHash("sha256").update(value, "utf8").digest("hex");

// Login codes: 3 to 30 letters, numbers or hyphens, starting with a letter or number.
const LOGIN_CODE = /^[A-Za-z0-9][A-Za-z0-9-]{2,29}$/;
// Passwords are typed by their owner: at least 8 characters, at most 200.
const validNewPassword = (value) => typeof value === "string" && value.length >= 8 && value.length <= 200;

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
  ["GET", /^\/dashboard\/(school|portal-page)$/, ALL],
  ["GET", /^\/dashboard\/(tickets|events|deliveries)$/, ["bursar", "storekeeper"]],
  ["POST", /^\/dashboard\/tickets\/\d+\/resend-receipt$/, ["bursar"]],
  ["POST", /^\/tickets\/[^/]+\/details$/, ["bursar"]],
  ["POST", /^\/tickets\/[^/]+\/issue$/, ["bursar", "storekeeper"]],
  ["GET", /^\/dashboard\/ledger$/, ["bursar", "storekeeper"]],
  ["POST", /^\/dashboard\/ledger$/, ["bursar"]],
  ["GET", /^\/dashboard\/inventory-items$/, ["bursar"]],
  ["GET", /^\/dashboard\/purchases$/, ["bursar", "storekeeper"]],
  ["GET", /^\/dashboard\/purchases\/\d+\/lines$/, ["bursar", "storekeeper"]],
  ["POST", /^\/dashboard\/purchases$/, ["bursar"]],
  ["POST", /^\/dashboard\/purchases\/\d+\/allocations$/, ["bursar"]],
  ["POST", /^\/dashboard\/purchases\/\d+\/reservations$/, ["bursar", "storekeeper"]],
  ["POST", /^\/dashboard\/purchases\/\d+\/reservations\/\d+\/release$/, ["bursar", "storekeeper"]],
  ["POST", /^\/dashboard\/purchases\/\d+\/collections$/, ["storekeeper"]],
  ["POST", /^\/dashboard\/store-issuances$/, ["storekeeper"]],
  ["GET", /^\/dashboard\/(students|classes)$/, ALL],
  ["GET", /^\/dashboard\/students\/\d+$/, ["bursar"]],
  ["POST", /^\/dashboard\/students$/, ["bursar"]],
  ["GET", /^\/dashboard\/(sessions|grading-scale|my-assignments|classes|students|subjects|assessments|scores)$/, ["teacher"]],
  ["GET", /^\/dashboard\/class-subjects$/, ["teacher"]],
  ["GET", /^\/dashboard\/staff$/, ["teacher"]],
  ["GET", /^\/dashboard\/students\/\d+\/results$/, ["teacher"]],
  ["POST", /^\/dashboard\/scores$/, ["teacher"]],
  ["GET", /^\/dashboard\/my-assignments$/, ["teacher"]],
  ["GET", /^\/dashboard\/skills$/, ["teacher"]],
  ["POST", /^\/dashboard\/skills$/, ["teacher"]],
  ["GET", /^\/dashboard\/(score-ratio|result-comments|subject-results|attendance|term-report)$/, ["teacher"]],
  ["GET", /^\/dashboard\/class-broadsheet$/, ["teacher"]],
  ["POST", /^\/dashboard\/(subject-results|attendance)$/, ["teacher"]],
  ["POST", /^\/dashboard\/account\/password$/, ALL],
  // Front-desk staff open the dashboard and change their own password; they see nothing else of the school.
  ["GET", /^\/dashboard\/(school|portal-page)$/, ["receptionist", "secretary"]],
  ["POST", /^\/dashboard\/account\/password$/, ["receptionist", "secretary"]],
  // Business records. Front-desk staff enter entries and see only their own day; bursars see everything.
  ["GET", /^\/dashboard\/records\/(terms|my-day)$/, ["receptionist", "secretary", "bursar"]],
  ["POST", /^\/dashboard\/records\/documents$/, ["receptionist", "secretary", "bursar"]],
  ["GET", /^\/dashboard\/records\/items$/, ["receptionist", "secretary", "bursar", "storekeeper"]],
  ["GET", /^\/dashboard\/records\/(documents(\/\d+)?|flags|summary)$/, ["bursar"]],
  ["POST", /^\/dashboard\/records\/documents\/\d+\/reversals$/, ["bursar"]],
  ["GET", /^\/dashboard\/records\/stock$/, ["storekeeper", "bursar"]],
  ["POST", /^\/dashboard\/records\/(stock-in|stock-counts)$/, ["storekeeper", "bursar"]],
];

function roleAllows(role, method, path) {
  if (role === "owner" || role === "admin") return true;
  const verb = method === "HEAD" ? "GET" : method;
  const clean = path.toLowerCase().replace(/\/+$/, "");
  return RULES.some(([m, pattern, roles]) => m === verb && pattern.test(clean) && roles.includes(role));
}

const KEY_ATTEMPTS = 10;

function pruneAttempts(map) {
  if (map.size < 5000) return;
  const now = Date.now();
  for (const [key, record] of map) if (record.until <= now) map.delete(key);
}

function createAuth({ pool, requirePlatformAdminKey }) {
  const attempts = new Map();
  const keyAttempts = new Map();

  async function createSession(kind, schoolId, staffId) {
    const token = crypto.randomBytes(32).toString("hex");
    await pool.query("DELETE FROM staff_sessions WHERE expires_at <= NOW()");
    await pool.query(
      `INSERT INTO staff_sessions (token_hash, kind, school_id, staff_id, expires_at)
       VALUES ($1, $2, $3, $4, NOW() + INTERVAL '${SESSION_HOURS} hours')`,
      [sha256(token), kind, schoolId, staffId]
    );
    return token;
  }

  // Counts a developer-key attempt for this address. Returns false once the limit is reached.
  function allowKeyAttempt(req) {
    const key = req.ip || "unknown";
    const record = keyAttempts.get(key);
    const current = record && record.until > Date.now() ? record : { count: 0, until: Date.now() + LOCK_MS };
    if (current.count >= KEY_ATTEMPTS) return false;
    current.count += 1;
    pruneAttempts(keyAttempts);
    keyAttempts.set(key, current);
    return true;
  }

  async function platformLogin(req, res) {
    try {
      keyAttempts.delete(req.ip || "unknown");
      const token = await createSession("platform", null, null);
      return res.json({ token, area: "platform", actor: { role: "developer", staffId: null, name: "Developer" } });
    } catch (err) {
      console.error("Platform sign-in failed", { code: err.code || "unknown" });
      return res.status(500).json({ error: "Unable to sign in" });
    }
  }

  async function requireAuth(req, res, next) {
    const token = req.header("x-session-token");
    if (!token) return res.status(401).json({ error: "Sign in to continue." });
    try {
      const { rows } = await pool.query(
        `SELECT s.kind, s.school_id, st.id AS staff_id, st.role, st.first_name, st.last_name, st.passport_photo_url
         FROM staff_sessions s
         LEFT JOIN staff st ON st.id = s.staff_id AND st.school_id = s.school_id AND st.status = 'active'
         WHERE s.token_hash = $1 AND s.expires_at > NOW()`,
        [sha256(token)]
      );
      const row = rows[0];
      if (!row || (row.kind === "staff" && !row.staff_id)) {
        return res.status(401).json({ error: "Your session has ended. Sign in again." });
      }
      if (row.kind === "platform") {
        return res.status(403).json({ error: "This sign-in is for the developer area", code: "wrong_area" });
      }
      if (String(row.school_id) !== String(req.schoolId)) {
        return res.status(401).json({ error: "Your session has ended. Sign in again." });
      }
      req.actor = { role: row.role, staffId: row.staff_id, name: `${row.first_name} ${row.last_name}`, passportPhotoUrl: row.passport_photo_url || "" };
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
    pruneAttempts(attempts);
    attempts.set(key, current);
    try {
      const { rows } = await pool.query(
        `SELECT id, role, first_name, last_name, password_hash, passport_photo_url FROM staff
         WHERE school_id = $1 AND lower(staff_code) = lower($2) AND status = 'active'
         ORDER BY (staff_code = $2) DESC, id LIMIT 1`,
        [req.schoolId, code]
      );
      if (!(await checkPassword(password, rows[0]?.password_hash))) {
        return res.status(401).json({ error: "Wrong staff code or password. Check the code and password, and that you are on your school's own sign-in address." });
      }
      attempts.delete(key);
      const token = await createSession("staff", req.schoolId, rows[0].id);
      return res.json({ token, area: "school", actor: { role: rows[0].role, staffId: rows[0].id, name: `${rows[0].first_name} ${rows[0].last_name}`, passportPhotoUrl: rows[0].passport_photo_url || "" } });
    } catch (err) {
      console.error("Login failed", { code: err.code || "unknown" });
      return res.status(500).json({ error: "Unable to sign in" });
    }
  }

  async function parentLogin(req, res) {
    const code = String(req.body?.login_code || "").trim();
    const password = String(req.body?.password || "");
    if (!code || !password || password.length > 200) {
      return res.status(400).json({ error: "Login code and password are required" });
    }
    try {
      const { rows } = await pool.query(
        `SELECT id, login_code, first_name, last_name, password_hash
         FROM parent_accounts
         WHERE school_id = $1 AND lower(login_code) = lower($2) AND status = 'active'
         LIMIT 1`,
        [req.schoolId, code]
      );
      if (!(await checkPassword(password, rows[0]?.password_hash))) {
        return res.status(401).json({ error: "Wrong login code or password" });
      }
      const token = crypto.randomBytes(32).toString("hex");
      await pool.query(
        `INSERT INTO parent_sessions (token_hash, school_id, parent_id, expires_at)
         VALUES ($1, $2, $3, NOW() + INTERVAL '${SESSION_HOURS} hours')`,
        [sha256(token), req.schoolId, rows[0].id]
      );
      return res.json({
        token,
        area: "parent",
        actor: {
          role: "parent",
          parentId: rows[0].id,
          name: `${rows[0].first_name} ${rows[0].last_name}`,
        },
      });
    } catch (err) {
      console.error("Parent login failed", { code: err.code || "unknown" });
      return res.status(500).json({ error: "Unable to sign in" });
    }
  }

  async function requireParent(req, res, next) {
    const token = req.header("x-session-token");
    if (!token) return res.status(401).json({ error: "Sign in to continue." });
    try {
      const { rows } = await pool.query(
        `SELECT ps.parent_id, p.first_name, p.last_name
         FROM parent_sessions ps
         JOIN parent_accounts p ON p.id = ps.parent_id AND p.school_id = ps.school_id
         WHERE ps.token_hash = $1 AND ps.school_id = $2
           AND ps.expires_at > NOW() AND p.status = 'active'`,
        [sha256(token), req.schoolId]
      );
      if (!rows.length) return res.status(401).json({ error: "Your session has ended. Sign in again." });
      req.parentActor = {
        role: "parent",
        parentId: rows[0].parent_id,
        name: `${rows[0].first_name} ${rows[0].last_name}`,
      };
      return next();
    } catch (err) {
      console.error("Parent session check failed", { code: err.code || "unknown" });
      return res.status(500).json({ error: "Unable to check session" });
    }
  }

  async function logout(req, res) {
    const token = req.header("x-session-token");
    try {
      if (token) await pool.query("DELETE FROM staff_sessions WHERE token_hash = $1", [sha256(token)]);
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
      await pool.query("UPDATE staff SET password_hash = $1, updated_at = NOW() WHERE id = $2 AND school_id = $3",
        [await hashPassword(password), req.params.id, req.schoolId]);
      await pool.query("DELETE FROM staff_sessions WHERE staff_id = $1 AND school_id = $2", [req.params.id, req.schoolId]);
      return res.json({ status: "password_set" });
    } catch (err) {
      console.error("Set password failed", { code: err.code || "unknown" });
      return res.status(500).json({ error: "Unable to set password" });
    }
  }

  // Each signed-in person changes their own password. Staff codes are set by the developer only.
  async function changeOwnPassword(req, res) {
    const staffId = req.actor?.staffId;
    if (!staffId) return res.status(403).json({ error: "Only a staff member with their own login can change it here" });
    const { current_password: current, new_password: next } = req.body || {};
    if (typeof current !== "string" || !current) return res.status(400).json({ error: "Enter your current password" });
    if (!validNewPassword(next)) return res.status(400).json({ error: "The new password must be at least 8 characters" });
    try {
      const { rows } = await pool.query("SELECT password_hash FROM staff WHERE id = $1 AND school_id = $2", [staffId, req.schoolId]);
      if (!(await checkPassword(current, rows[0]?.password_hash))) {
        return res.status(401).json({ error: "Your current password is not right" });
      }
      await pool.query("UPDATE staff SET password_hash = $1, updated_at = NOW() WHERE id = $2 AND school_id = $3",
        [await hashPassword(next), staffId, req.schoolId]);
      // Other devices are signed out; this one stays signed in.
      await pool.query("DELETE FROM staff_sessions WHERE staff_id = $1 AND school_id = $2 AND token_hash <> $3",
        [staffId, req.schoolId, sha256(req.header("x-session-token") || "")]);
      return res.json({ status: "password_changed" });
    } catch (err) {
      console.error("Change password failed", { code: err.code || "unknown" });
      return res.status(500).json({ error: "Unable to change your password" });
    }
  }

  // Developer area: a platform session, or the platform key itself for scripts.
  async function requirePlatform(req, res, next) {
    const token = req.header("x-session-token");
    if (!token) return requirePlatformAdminKey(req, res, next);
    try {
      const { rows } = await pool.query(
        "SELECT 1 FROM staff_sessions WHERE token_hash = $1 AND kind = 'platform' AND expires_at > NOW()",
        [sha256(token)]
      );
      if (!rows.length) return res.status(401).json({ error: "Your session has ended. Sign in again." });
      req.actor = { role: "developer", staffId: null, name: "Developer" };
      return next();
    } catch (err) {
      console.error("Platform session check failed", { code: err.code || "unknown" });
      return res.status(500).json({ error: "Unable to check session" });
    }
  }

  return { requireAuth, requirePlatform, login, parentLogin, requireParent, logout, setPassword, changeOwnPassword, allowKeyAttempt, platformLogin };
}

module.exports = { createAuth, roleAllows, hashPassword, checkPassword, LOGIN_CODE, validNewPassword, sha256 };
