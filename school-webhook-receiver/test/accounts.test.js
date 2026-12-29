// Passwords and login codes: the developer, owners and admins, and each person's own changes. Uses school "omega".
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const http = require("node:http");

const url = process.env.TEST_DATABASE_URL;

test("passwords and login codes", { skip: !url && "set TEST_DATABASE_URL" }, async () => {
  Object.assign(process.env, {
    DATABASE_URL: url, ADMIN_API_KEY: "platform-key", MONIEPOINT_WEBHOOK_SECRET: "default-secret",
    TENANT_BASE_DOMAIN: "edu.test", NODE_ENV: "test",
  });
  execFileSync("node", ["migrate.js"], { cwd: path.join(__dirname, ".."), env: process.env, stdio: "pipe" });
  const app = require("../server");
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));

  const call = (host, method, route, { key, token, body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const raw = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      host: "127.0.0.1", port: server.address().port, method, path: route,
      headers: {
        host, ...(raw ? { "content-type": "application/json", "content-length": Buffer.byteLength(raw) } : {}),
        ...(["/api/auth/login"].includes(route) && !("x-school-slug" in headers)
          ? { "x-school-slug": host.split(".")[0] } : {}),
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

  const H = "omega.edu.test";
  const dev = { key: "platform-key" };
  try {
    const school = await call(H, "POST", "/platform/schools", { ...dev, body: { slug: "omega", name: "Omega", webhook_secret: "omega-secret" } });
    assert.equal(school.status, 201);
    assert.ok(!school.owner_login, "no generated owner password is returned");
    const id = school.school.id;

    // The developer creates the owner, admin and bursar with chosen passwords.
    const addStaff = (body) => call(H, "POST", `/platform/schools/${id}/staff`, { ...dev, body });
    const owner = await addStaff({ staff_code: "OMOWN", first_name: "Ola", last_name: "Owner", role: "owner", password: "Owner-Pass-1" });
    const admin = await addStaff({ staff_code: "OMADM", first_name: "Ada", last_name: "Admin", role: "admin", password: "Admin-Pass-1" });
    const bursar = await addStaff({ staff_code: "OMBUR", first_name: "Bayo", last_name: "Bursar", role: "bursar", password: "Bursar-Pass-1" });
    assert.equal(owner.status, 201);
    assert.equal(admin.status, 201);
    assert.equal(bursar.status, 201);
    const ownerId = owner.login.id;
    const adminId = admin.login.id;
    const bursarId = bursar.login.id;

    const signIn = (code, password) => call(H, "POST", "/api/auth/login", { body: { staff_code: code, password } });
    const ownerSession = await signIn("OMOWN", "Owner-Pass-1");
    const adminSession = await signIn("OMADM", "Admin-Pass-1");
    const bursarSession = await signIn("OMBUR", "Bursar-Pass-1");
    assert.equal(adminSession.status, 200);
    assert.equal(bursarSession.status, 200);

    // Owners and admins: only the developer resets an owner or admin password.
    const reset = (token, staffId, password) => call(H, "POST", `/api/dashboard/staff/${staffId}/password`, { token, body: { password } });
    assert.equal((await reset(ownerSession.token, adminId, "Hijack-123")).status, 403, "an owner cannot reset an admin");
    assert.equal((await reset(adminSession.token, ownerId, "Hijack-123")).status, 403, "an admin cannot reset an owner");
    assert.equal((await reset(ownerSession.token, bursarId, "New-Bursar-1")).status, 200, "an owner resets a bursar");
    assert.equal((await signIn("OMBUR", "New-Bursar-1")).status, 200, "the reset password works");
    assert.equal((await call(H, "POST", `/platform/schools/${id}/staff/${adminId}/password`, { ...dev, body: { password: "Admin-Reset-1" } })).status, 200, "the developer resets an admin");
    assert.equal((await signIn("OMADM", "Admin-Reset-1")).status, 200);

    // Each person changes their own password; the old one stops working.
    const newBursar = await signIn("OMBUR", "New-Bursar-1");
    assert.equal((await call(H, "POST", "/api/dashboard/account/password", { token: newBursar.token, body: { current_password: "wrong", new_password: "Bursar-Mine-1" } })).status, 401);
    assert.equal((await call(H, "POST", "/api/dashboard/account/password", { token: newBursar.token, body: { current_password: "New-Bursar-1", new_password: "short" } })).status, 400);
    assert.equal((await call(H, "POST", "/api/dashboard/account/password", { token: newBursar.token, body: { current_password: "New-Bursar-1", new_password: "Bursar-Mine-1" } })).status, 200);
    assert.equal((await signIn("OMBUR", "New-Bursar-1")).status, 401, "the old password no longer works");
    assert.equal((await signIn("OMBUR", "Bursar-Mine-1")).status, 200, "the new password works");

    // Each person changes their own login code; codes stay unique in the school.
    const mine = (await signIn("OMBUR", "Bursar-Mine-1")).token;
    assert.equal((await call(H, "POST", "/api/dashboard/account/login", { token: mine, body: { current_password: "Bursar-Mine-1", staff_code: "omown" } })).status, 409, "taken code, any case");
    assert.equal((await call(H, "POST", "/api/dashboard/account/login", { token: mine, body: { current_password: "Bursar-Mine-1", staff_code: "x!" } })).status, 400, "invalid code");
    assert.equal((await call(H, "POST", "/api/dashboard/account/login", { token: mine, body: { current_password: "bad", staff_code: "OMBURSAR" } })).status, 401);
    assert.equal((await call(H, "POST", "/api/dashboard/account/login", { token: mine, body: { current_password: "Bursar-Mine-1", staff_code: "OMBURSAR" } })).status, 200);
    assert.equal((await signIn("OMBUR", "Bursar-Mine-1")).status, 401, "the old code no longer works");
    assert.equal((await signIn("OMBURSAR", "Bursar-Mine-1")).status, 200, "the new code works");

    // Admins cannot change an owner's login; the developer can.
    const adminToken = (await signIn("OMADM", "Admin-Reset-1")).token;
    assert.equal((await call(H, "PATCH", "/api/dashboard/staff", { token: adminToken, body: { id: ownerId, staff_code: "OWNERX" } })).status, 403, "admin cannot change an owner's code");
    assert.equal((await call(H, "POST", `/platform/schools/${id}/staff/${ownerId}/login`, { ...dev, body: { staff_code: "OMOWNER" } })).status, 200, "developer sets the owner's code");
    assert.equal((await signIn("OMOWNER", "Owner-Pass-1")).status, 200, "owner signs in with the new code");

  } finally {
    server.close();
  }
});
