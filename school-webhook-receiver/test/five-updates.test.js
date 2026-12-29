const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { roleAllows } = require("../auth");
const { parsePhoto } = require("../photo-store");

test("class subject and profile photo routes keep admin-only authorization", () => {
  assert.equal(roleAllows("owner", "POST", "/classes/1/subjects"), true);
  assert.equal(roleAllows("admin", "DELETE", "/classes/1/subjects/2"), true);
  assert.equal(roleAllows("bursar", "POST", "/classes/1/subjects"), false);
  assert.equal(roleAllows("teacher", "POST", "/classes/1/subjects"), false);
  assert.equal(roleAllows("teacher", "PATCH", "/dashboard/students"), false);
  assert.equal(roleAllows("bursar", "PATCH", "/dashboard/staff"), false);
});

test("photo validation accepts supported images and rejects oversize or mismatched content", () => {
  const png = `data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]).toString("base64")}`;
  assert.equal(parsePhoto(png).error, undefined);
  assert.match(parsePhoto("data:image/gif;base64,R0lGODlhAQABAIAAAAUEBA==").error, /JPG, PNG or WebP/);
  const huge = `data:image/png;base64,${Buffer.alloc(2 * 1024 * 1024 + 1).toString("base64")}`;
  assert.match(parsePhoto(huge).error, /no larger than 2 MB/);
});

test("class subject, profile, photo, and print SQL remains school scoped", () => {
  const server = fs.readFileSync(path.join(__dirname, "../server.js"), "utf8");
  for (const fragment of [
    "WHERE cs.school_id = $1 AND cs.class_id = $2",
    "DELETE FROM class_subjects WHERE school_id = $1 AND class_id = $2",
    "WHERE id = $1 AND school_id = $2",
    "WHERE s.id = $1 AND s.school_id = ${school}",
  ]) assert.ok(server.includes(fragment), fragment);
  assert.match(server, /\/api\/students\/:id\/photo/);
  assert.match(server, /\/api\/staff\/:id\/photo/);
  assert.ok(server.includes('app.get(/^\\/results\\/print(?:\\/class)?\\/[^/]+\\/[^/]+$/'));
});

test("score inputs and report print CSS include requested sizing and A4 rules", () => {
  const css = fs.readFileSync(path.join(__dirname, "../../styles.css"), "utf8");
  assert.match(css, /width:\s*4\.5rem/);
  assert.match(css, /min-width:\s*64px/);
  assert.match(css, /appearance:\s*textfield/);
  assert.match(css, /page-break-after:\s*always/);
  assert.match(css, /210mm/);
});
