const assert = require("node:assert/strict");
const { test } = require("node:test");

process.env.DATABASE_URL = "postgres://test:test@127.0.0.1:5432/edubase_render_test";
process.env.NODE_ENV = "production";
process.env.RENDER_EXTERNAL_HOSTNAME = "edubase-dashboard.onrender.com";

const { parseSchoolSlug } = require("../server");

test("Render's public hostname maps to the default school tenant", () => {
  assert.equal(parseSchoolSlug("edubase-dashboard.onrender.com"), "default");
});

test("other production hosts do not resolve to the default school tenant", () => {
  assert.equal(parseSchoolSlug("another-app.onrender.com"), null);
});
