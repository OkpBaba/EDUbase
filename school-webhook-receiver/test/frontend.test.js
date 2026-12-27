const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

process.env.DATABASE_URL ||= "postgres://test:test@127.0.0.1:1/test";
const app = require("../server");

test("only the frontend files are served", async () => {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const file of [
      "/", "/login", "/login.js", "/dashboard", "/index.html", "/script.js", "/styles.css",
      "/branding.js", "/school-home.js", "/platform", "/platform.js", "/platform/school",
      "/school.js", "/school/demo", "/school/demo/home",
    ]) {
      assert.equal((await fetch(base + file)).status, 200, file);
    }
    const front = await (await fetch(base + "/")).text();
    assert.match(front, /Sign in/, "the site opens on the sign-in page");
    assert.doesNotMatch(front, /Payment Tickets/, "no dashboard before sign-in");
    const loginScript = fs.readFileSync(path.join(__dirname, "../../login.js"), "utf8");
    assert.match(loginScript, /isDeveloperPage/, "the root login is developer-only");
    assert.match(loginScript, /platform-key-login/, "the developer login uses its own endpoint");
    assert.match(loginScript, /schoolHomeLink/, "school sign-in pages link to their public home");
    const platformScript = fs.readFileSync(path.join(__dirname, "../../platform.js"), "utf8");
    assert.match(platformScript, /\/school\/default/, "default-school links do not point to the developer root");
    for (const file of ["/school-webhook-receiver/server.js", "/school-webhook-receiver/schema.sql", "/school-webhook-receiver/package.json"]) {
      assert.equal((await fetch(base + file)).status, 404, file);
    }
  } finally {
    server.close();
  }
});

test("dashboard escapes payment data before inserting it as HTML", () => {
  const script = fs.readFileSync(path.join(__dirname, "../../script.js"), "utf8");
  for (const raw of ["<td>${t.payer_name", "<code>${t.payment_reference}", "<td>${it.name}", 'value="${item.name']) {
    assert.equal(script.includes(raw), false, raw);
  }
});
