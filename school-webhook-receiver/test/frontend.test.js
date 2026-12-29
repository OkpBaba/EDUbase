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
      "/routes.js", "/action-bar.js", "/results-entry.js", "/account.js", "/dashboard/students", "/dashboard/academics/score-entry",
      "/result-print.js", "/results/print/1/2",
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

test("each dashboard section has an address and the action bar is wired", () => {
  const routes = fs.readFileSync(path.join(__dirname, "../../routes.js"), "utf8");
  const context = {};
  require("node:vm").runInNewContext(routes + "\n;this.parse = parseDashboardPath; this.pathFor = dashboardPathFor;", context);
  assert.deepEqual(JSON.parse(JSON.stringify(context.parse("/dashboard/students"))), { section: "students", page: null });
  assert.deepEqual(JSON.parse(JSON.stringify(context.parse("/dashboard/academics/score-entry"))), { section: "academics", page: "score-entry" });
  assert.equal(context.parse("/dashboard/academics/unknown").section, null, "unknown teacher page goes to the menu");
  assert.equal(context.parse("/dashboard/nope").section, null, "unknown section goes to the menu");
  assert.equal(context.pathFor("payments"), "/dashboard/payments");
  const html = fs.readFileSync(path.join(__dirname, "../../index.html"), "utf8");
  for (const id of ["actionBar", "actionBackBtn", "actionSaveBtn", "actionSaveStatus", "actionBarTitle"]) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
  assert.match(html, /Back to previous menu/);
  assert.match(html, /<script src="\/routes.js"><\/script>[\s\S]*<script src="\/action-bar.js"><\/script>[\s\S]*<script src="\/script.js">/);
  assert.match(html, /href="\/styles.css"/, "stylesheet uses an absolute path so nested dashboard addresses load it");
  const script = fs.readFileSync(path.join(__dirname, "../../script.js"), "utf8");
  assert.doesNotMatch(script, /returnToMenu|openDashboardView|openTeacherDashboardSection/, "old in-place menu functions are gone");
});

test("admin sub-pages are addressable and every page in the markup has a menu entry", () => {
  const routes = fs.readFileSync(path.join(__dirname, "../../routes.js"), "utf8");
  const context = {};
  require("node:vm").runInNewContext(routes + "\n;this.parse = parseDashboardPath; this.subPages = SUB_PAGES; this.all = ALL_PAGES;", context);
  const plain = (value) => JSON.parse(JSON.stringify(value));
  assert.deepEqual(plain(context.parse("/dashboard/students/add")), { section: "students", page: "add" });
  assert.deepEqual(plain(context.parse("/dashboard/reports/all")), { section: "reports", page: "all" });
  assert.equal(context.parse("/dashboard/reports/nope").section, null, "unknown admin page goes to the menu");
  const html = fs.readFileSync(path.join(__dirname, "../../index.html"), "utf8");
  const pages = [...html.matchAll(/data-page="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(pages.length >= 20, "pages are marked in the markup");
  const keys = new Set(Object.values(context.subPages).flatMap((group) => Object.keys(group)));
  const teacherKeys = ["evaluations"];
  for (const key of new Set(pages)) {
    assert.ok(keys.has(key) || teacherKeys.includes(key), `page ${key} has a menu entry`);
  }
});
