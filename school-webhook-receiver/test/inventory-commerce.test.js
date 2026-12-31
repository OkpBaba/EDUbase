const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { roleAllows } = require("../auth");

test("inventory, purchase, and collection routes have expected role boundaries", () => {
  assert.equal(roleAllows("owner", "POST", "/dashboard/inventory-receipts"), true);
  assert.equal(roleAllows("admin", "POST", "/dashboard/inventory-adjustments"), true);
  assert.equal(roleAllows("bursar", "POST", "/dashboard/purchases"), true);
  assert.equal(roleAllows("teacher", "POST", "/dashboard/purchases"), false);
  assert.equal(roleAllows("storekeeper", "POST", "/dashboard/purchases/1/collections"), true);
  assert.equal(roleAllows("bursar", "POST", "/dashboard/purchases/1/collections"), false);
});

test("commerce migrations are tenant scoped and preserve append-only inventory adjustments", () => {
  const root = path.join(__dirname, "..", "migrations");
  const expected = [
    "021_edubase_inventory_metadata_variations.sql",
    "022_edubase_inventory_receipts_and_adjustments.sql",
    "023_edubase_student_purchases_reservations.sql",
    "024_edubase_collections_and_parent_accounts.sql",
    "025_edubase_financial_reconciliation_records.sql",
    "027_edubase_collection_stock_and_purchase_rules.sql",
    "028_edubase_parent_sessions.sql",
    "029_edubase_support_access_and_reminders.sql",
  ];
  for (const file of expected) {
    const sql = fs.readFileSync(path.join(root, file), "utf8");
    assert.match(sql, /school_id/i, file);
  }
  const appendOnly = fs.readFileSync(path.join(root, "026_edubase_append_only_inventory_audit.sql"), "utf8");
  assert.match(appendOnly, /BEFORE UPDATE/i);
  assert.match(appendOnly, /BEFORE DELETE/i);
  assert.match(appendOnly, /BEFORE TRUNCATE/i);
});

test("inventory API includes receipt, adjustment, purchase, allocation, and collection handlers", () => {
  const ledger = fs.readFileSync(path.join(__dirname, "../ledger.js"), "utf8");
  for (const route of [
    "/api/dashboard/inventory-receipts",
    "/api/dashboard/inventory-adjustments",
    "/api/dashboard/purchases",
    "/api/dashboard/purchases/:id/allocations",
    "/api/dashboard/purchases/:id/collections",
  ]) assert.ok(ledger.includes(route), route);
});
