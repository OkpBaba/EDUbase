const assert = require("node:assert/strict");
const test = require("node:test");
const { roleAllows } = require("../auth");

test("reports and report exports are restricted to owners and admins", () => {
  for (const path of ["/dashboard/overview", "/dashboard/overview?format=csv", "/dashboard/reconciliation?format=csv"]) {
    assert.equal(roleAllows("owner", "GET", path), true);
    assert.equal(roleAllows("admin", "GET", path), true);
    assert.equal(roleAllows("bursar", "GET", path), false);
    assert.equal(roleAllows("teacher", "GET", path), false);
  }
});

test("teachers can record scores and view their terms but cannot create assessments or questions", () => {
  assert.equal(roleAllows("teacher", "GET", "/dashboard/sessions"), true);
  assert.equal(roleAllows("teacher", "GET", "/dashboard/grading-scale"), true);
  assert.equal(roleAllows("teacher", "POST", "/dashboard/scores"), true);
  assert.equal(roleAllows("teacher", "POST", "/dashboard/assessments"), false);
  assert.equal(roleAllows("teacher", "POST", "/dashboard/questions"), false);
});
