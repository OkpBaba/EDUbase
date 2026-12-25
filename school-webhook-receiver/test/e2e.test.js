// Full flow against a real, EMPTY, disposable database:  TEST_DATABASE_URL=postgres://... npm test
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const http = require("node:http");

const url = process.env.TEST_DATABASE_URL;

test("end to end on a real database", { skip: !url && "set TEST_DATABASE_URL" }, async () => {
  Object.assign(process.env, {
    DATABASE_URL: url, ADMIN_API_KEY: "platform-key", MONIEPOINT_WEBHOOK_SECRET: "default-secret",
    TENANT_BASE_DOMAIN: "edu.test", NODE_ENV: "test",
  });
  const root = path.join(__dirname, "..");
  for (let i = 0; i < 2; i += 1) execFileSync("node", ["migrate.js"], { cwd: root, env: process.env, stdio: "pipe" });

  const app = require("../server");
  const { Pool } = require("pg");
  const pool = new Pool({ connectionString: url });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));

  // http.request lets each call choose the school through the Host header.
  const call = (host, method, route, { key, token, body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const raw = body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body);
    const req = http.request({
      host: "127.0.0.1", port: server.address().port, method, path: route,
      headers: {
        host, ...(raw ? { "content-type": "application/json", "content-length": Buffer.byteLength(raw) } : {}),
        ...(key ? { "x-admin-key": key } : {}), ...(token ? { "x-session-token": token } : {}), ...headers,
      },
    }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => { let json = {}; try { json = JSON.parse(text); } catch {} resolve({ ...json, status: res.statusCode }); });
    });
    req.on("error", reject);
    req.end(raw);
  });
  const platform = { key: "platform-key" };

  try {
    const A = "alpha.edu.test";
    const B = "beta.edu.test";
    const alpha = await call(A, "POST", "/platform/schools", { ...platform, body: { slug: "alpha", name: "Alpha", webhook_secret: "alpha-secret" } });
    const beta = await call(B, "POST", "/platform/schools", { ...platform, body: { slug: "beta", name: "Beta", webhook_secret: "beta-secret" } });
    assert.equal(alpha.status, 201);
    assert.equal(beta.status, 201);
    const owner = { key: alpha.admin_key };
    assert.equal((await call(B, "GET", "/api/dashboard/students", owner)).status, 403, "one school's key on another");

    const pay = JSON.stringify({ eventType: "SUCCESSFUL_TRANSACTION", eventData: { transactionReference: "A-1", amountPaid: 100, paymentStatus: "PAID" } });
    const sign = (secret) => ({ "monnify-signature": crypto.createHmac("sha512", secret).update(pay).digest("hex") });
    for (const wrong of ["default-secret", "beta-secret"]) {
      assert.equal((await call(A, "POST", "/webhooks/moniepoint", { body: pay, headers: sign(wrong) })).status, 401, wrong);
    }
    assert.equal((await call(A, "POST", "/webhooks/moniepoint", { body: pay, headers: sign("alpha-secret") })).status, 200);

    // The same codes must work in two schools.
    for (const [host, key] of [[A, alpha.admin_key], [B, beta.admin_key]]) {
      assert.equal((await call(host, "POST", "/api/dashboard/subjects", { key, body: { name: "Maths", code: "MTH" } })).status, 201);
      assert.equal((await call(host, "POST", "/api/dashboard/students", { key, body: { admission_number: "001", first_name: "Ada", last_name: "Obi" } })).status, 201);
    }
    const student = (await call(A, "GET", "/api/dashboard/students", owner)).students[0];

    const tokens = {};
    for (const role of ["owner", "admin", "bursar", "storekeeper", "teacher"]) {
      const made = await call(A, "POST", "/api/dashboard/staff", { ...owner, body: { staff_code: role, first_name: role, last_name: "Test", role } });
      assert.equal(made.status, 201, role);
      assert.equal((await call(A, "POST", `/api/dashboard/staff/${made.staff.id}/password`, { ...owner, body: { password: "password123" } })).status, 200);
      const login = await call(A, "POST", "/api/auth/login", { body: { staff_code: role, password: "password123" } });
      assert.equal(login.status, 200, role);
      tokens[role] = { token: login.token, id: made.staff.id };
    }
    assert.equal((await call(B, "GET", "/api/dashboard/students", tokens.bursar)).status, 401, "session on another school");

    const status = async (role, method, route, body) => (await call(A, method, route, { token: tokens[role].token, body })).status;
    assert.equal(await status("teacher", "GET", "/api/dashboard/tickets"), 403);
    assert.equal(await status("teacher", "POST", "/api/dashboard/students", {}), 403);
    assert.equal(await status("storekeeper", "POST", "/api/dashboard/ledger", {}), 403);
    assert.equal(await status("bursar", "POST", "/api/dashboard/store-issuances", {}), 403);
    assert.equal(await status("bursar", "POST", `/api/dashboard/staff/${tokens.owner.id}/password`, { password: "hijacked123" }), 403);
    assert.equal(await status("admin", "POST", `/api/dashboard/staff/${tokens.owner.id}/password`, { password: "hijacked123" }), 403);
    assert.equal(await status("admin", "PATCH", "/api/dashboard/staff", { id: tokens.admin.id, role: "owner" }), 403);
    assert.equal(await status("admin", "PATCH", "/api/dashboard/staff", { id: tokens.owner.id, status: "inactive" }), 404);

    // Sign-in by key: developer, school owner, and the separation between them.
    const keyLogin = (host, key) => call(host, "POST", "/api/auth/key-login", { body: { key } });
    const dev = await keyLogin(A, "platform-key");
    assert.equal(dev.status, 200);
    assert.equal(dev.area, "platform");
    assert.equal((await call(A, "GET", "/platform/schools", { token: dev.token })).status, 200);
    assert.equal((await call(A, "GET", "/platform/me", { token: dev.token })).status, 200);
    assert.equal((await call(A, "GET", "/api/dashboard/students", { token: dev.token })).status, 403, "developer session is not a school session");
    const ownerKey = await keyLogin(A, alpha.admin_key);
    assert.equal(ownerKey.area, "school");
    assert.equal((await call(A, "GET", "/api/auth/me", { token: ownerKey.token })).role, undefined);
    assert.equal((await call(A, "GET", "/api/dashboard/students", { token: ownerKey.token })).status, 200);
    assert.equal((await call(B, "GET", "/api/dashboard/students", { token: ownerKey.token })).status, 401, "owner session on another school");
    assert.equal((await call(A, "GET", "/platform/schools", { token: ownerKey.token })).status, 401, "school session is not a developer session");
    assert.equal((await call(A, "GET", "/platform/schools", { token: tokens.bursar.token })).status, 401, "staff session is not a developer session");
    assert.equal((await keyLogin(A, beta.admin_key)).status, 403, "another school's key");
    assert.equal((await keyLogin(A, "nonsense")).status, 403);
    assert.equal((await call(A, "POST", "/api/auth/logout", { token: dev.token })).status, 200);
    assert.equal((await call(A, "GET", "/platform/schools", { token: dev.token })).status, 401);
    const rotated = await call(A, "POST", `/platform/schools/${alpha.school.id}/admin-key`, { ...platform, body: {} });
    assert.equal(rotated.status, 200);
    assert.equal((await call(A, "GET", "/api/dashboard/students", { token: ownerKey.token })).status, 401, "old key session ends when the key is replaced");
    assert.equal((await keyLogin(A, alpha.admin_key)).status, 403, "old key");
    owner.key = rotated.admin_key;

    const bursar = { token: tokens.bursar.token };
    const line = (quantity, unit_amount) => ({ payment_reference: "A-1", student_id: student.id, items: [{ item_name: "Uniform", quantity, unit_amount }] });
    assert.equal((await call(A, "POST", "/api/dashboard/ledger", { ...bursar, body: line(3, 50) })).status, 409, "over the payment");
    const race = await Promise.all([1, 2].map(() => call(A, "POST", "/api/dashboard/ledger", { ...bursar, body: line(2, 40) })));
    assert.deepEqual(race.map((r) => r.status).sort(), [201, 409], "money cannot be allocated twice");
    const entry = (await call(A, "GET", "/api/dashboard/ledger", bursar)).entries[0];
    const store = { token: tokens.storekeeper.token };
    const issue = (quantity) => call(A, "POST", "/api/dashboard/store-issuances", { ...store, body: { ledger_entry_id: Number(entry.id), quantity } });
    assert.equal((await issue(1)).status, 201);
    assert.equal((await issue(2)).status, 409);
    assert.equal((await call(B, "POST", "/api/dashboard/store-issuances", { key: beta.admin_key, body: { ledger_entry_id: Number(entry.id), quantity: 1 } })).status, 404);

    // Developer creates a school together with its owner, then the rest of the staff.
    const G = "gamma.edu.test";
    const gamma = await call(G, "POST", "/platform/schools", { ...platform, body: { slug: "gamma", name: "Gamma", owner: { first_name: "Ife", last_name: "Ade" } } });
    assert.equal(gamma.status, 201);
    assert.equal(gamma.owner_login.role, "owner");
    assert.match(gamma.owner_login.password, /^[a-km-zA-HJ-NP-Z2-9]{10}$/, "readable generated password");
    assert.equal((await call(G, "POST", "/api/auth/login", { body: { staff_code: gamma.owner_login.staff_code, password: gamma.owner_login.password } })).status, 200, "owner can sign in");
    assert.equal((await call(G, "POST", "/api/auth/login", { body: { staff_code: gamma.owner_login.staff_code, password: "wrong" } })).status, 401);
    assert.equal((await call("gamma2.edu.test", "POST", "/platform/schools", { ...platform, body: { slug: "gamma2", name: "G2", owner: { first_name: "", last_name: "X" } } })).status, 400, "owner needs a name");
    assert.equal((await call(G, "GET", "/api/dashboard/students", { key: gamma.admin_key })).status, 200);
    const stored = await pool.query("SELECT password_hash FROM staff WHERE school_id = $1", [gamma.school.id]);
    assert.ok(stored.rows.every((r) => r.password_hash.startsWith("scrypt$") && !r.password_hash.includes(gamma.owner_login.password)), "password is stored scrambled");

    const staffUrl = `/platform/schools/${gamma.school.id}/staff`;
    const added = await call(G, "POST", staffUrl, { ...platform, body: { first_name: "Bayo", last_name: "Tella", role: "teacher" } });
    assert.equal(added.status, 201);
    assert.equal(added.login.staff_code, "TCH01");
    assert.equal((await call(G, "POST", staffUrl, { ...platform, body: { first_name: "Dup", last_name: "Code", role: "bursar", staff_code: "tch01" } })).status, 409, "code already used");
    assert.equal((await call(G, "POST", staffUrl, { ...platform, body: { first_name: "X", last_name: "Y", role: "janitor" } })).status, 400);
    // A school owner adds staff without logins; the developer then makes them all at once.
    const ownerSession = (await call(G, "POST", "/api/auth/login", { body: { staff_code: gamma.owner_login.staff_code, password: gamma.owner_login.password } })).token;
    for (const [code, role] of [["B1", "bursar"], ["S1", "storekeeper"]]) {
      assert.equal((await call(G, "POST", "/api/dashboard/staff", { token: ownerSession, body: { staff_code: code, first_name: code, last_name: "Staff", role } })).status, 201);
    }
    const bulk = await call(G, "POST", `/platform/schools/${gamma.school.id}/staff-logins`, { ...platform, body: {} });
    assert.deepEqual(bulk.logins.map((l) => l.staff_code).sort(), ["B1", "S1"], "only people without a login");
    for (const login of bulk.logins) {
      assert.equal((await call(G, "POST", "/api/auth/login", { body: { staff_code: login.staff_code, password: login.password } })).status, 200, login.staff_code);
    }
    assert.deepEqual((await call(G, "POST", `/platform/schools/${gamma.school.id}/staff-logins`, { ...platform, body: {} })).logins, [], "nothing left to make");
    // Reset: old password and old sessions stop working.
    const reset = await call(G, "POST", `${staffUrl}/${added.login.id}/password`, { ...platform, body: {} });
    assert.equal(reset.status, 200);
    assert.equal((await call(G, "POST", "/api/auth/login", { body: { staff_code: "TCH01", password: added.login.password } })).status, 401, "old password");
    assert.equal((await call(G, "POST", "/api/auth/login", { body: { staff_code: "TCH01", password: reset.login.password } })).status, 200, "new password");
    assert.equal((await call(G, "POST", "/api/auth/login", { body: { staff_code: "tch01", password: reset.login.password } })).status, 200, "staff code ignores capital letters");
    assert.equal((await call(G, "POST", `/platform/schools/${gamma.school.id}/staff/999999/password`, { ...platform, body: {} })).status, 404);
    // Nobody inside a school can reach the developer tools.
    for (const token of [ownerSession, bulk.logins[0] && (await call(G, "POST", "/api/auth/login", { body: { staff_code: "B1", password: bulk.logins[0].password } })).token]) {
      assert.equal((await call(G, "GET", staffUrl, { token })).status, 401);
      assert.equal((await call(G, "POST", "/platform/schools", { token, body: { slug: "sneaky", name: "S" } })).status, 401);
    }
    assert.equal((await call(G, "GET", staffUrl, { key: gamma.admin_key })).status, 403, "a school key is not the platform key");

    for (const route of ["/api/dashboard/tickets", "/api/dashboard/overview", "/api/dashboard/reconciliation", "/api/dashboard/deliveries"]) {
      assert.equal((await call(A, "GET", route, owner)).status, 200, route);
    }
    assert.equal((await call(A, "POST", "/api/tickets/A-1/issue", store)).status, 200);
    assert.equal((await call(A, "POST", "/api/auth/logout", bursar)).status, 200);
    assert.equal((await call(A, "GET", "/api/dashboard/ledger", bursar)).status, 401);
    for (let i = 0; i < 10; i += 1) await keyLogin(A, "guess");
    assert.equal((await keyLogin(A, rotated.admin_key)).status, 429, "too many key guesses");
    for (let i = 0; i < 5; i += 1) await call(A, "POST", "/api/auth/login", { body: { staff_code: "teacher", password: "nope" } });
    assert.equal((await call(A, "POST", "/api/auth/login", { body: { staff_code: "teacher", password: "password123" } })).status, 429);
  } finally {
    server.close();
    server.closeAllConnections();
    await pool.end();
  }
});
