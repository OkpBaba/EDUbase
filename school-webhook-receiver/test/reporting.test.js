const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { Pool } = require("pg");

const originalQuery = Pool.prototype.query;
const originalDatabaseUrl = process.env.DATABASE_URL;
const originalAdminKey = process.env.ADMIN_API_KEY;
process.env.DATABASE_URL = "postgres://test:test@127.0.0.1:5432/edubase_reporting_test";
process.env.ADMIN_API_KEY = "reporting-test-admin-key";

const app = require("../server");
const calls = [];

// A signed-in owner of the local default school, so the routes can be tested through the normal session check.
const TEST_SESSION = "reporting-test-owner-session";
const sessionHash = (token) => require("node:crypto").createHash("sha256").update(token).digest("hex");
function sessionRow(values) {
  return values[0] === sessionHash(TEST_SESSION)
    ? { rows: [{ kind: "staff", school_id: "1", staff_id: 1, role: "owner", first_name: "Test", last_name: "Owner" }] }
    : { rows: [] };
}

function fakeQuery(sql, values = []) {
  if (sql.replace(/\s+/g, " ").includes("FROM staff_sessions s")) return Promise.resolve(sessionRow(values));
  const query = sql.replace(/\s+/g, " ").trim();
  calls.push({ query, values: [...values] });

  if (query.startsWith("SELECT COUNT(*)::bigint AS total") && query.includes("FROM students")) {
    return Promise.resolve({ rows: [{ total: "5", active: "3" }] });
  }
  if (query.includes("FROM classes c") && query.includes("UNION ALL")) {
    return Promise.resolve({
      rows: [
        { class_id: 1, name: "Primary 1", level: "Primary", section: "A", total: "4", active: "3" },
        { class_id: null, name: "Unassigned", level: null, section: null, total: "1", active: "0" },
      ],
    });
  }
  if (query.startsWith("SELECT role, COUNT(*)::bigint AS total")) {
    return Promise.resolve({ rows: [{ role: "owner", total: "1", active: "1" }, { role: "teacher", total: "3", active: "2" }] });
  }
  if (query.includes("WITH grouped AS") && query.includes("FROM payment_tickets t")) {
    return Promise.resolve({
      rows: [
        { currency: "NGN", status: "PAID", status_count: "2", status_amount: "100.00", currency_count: "3", currency_total: "150.00" },
        { currency: "NGN", status: "PENDING", status_count: "1", status_amount: "50.00", currency_count: "3", currency_total: "150.00" },
      ],
    });
  }
  if (query.startsWith("SELECT currency, COUNT(*)::bigint AS entry_count")) {
    return Promise.resolve({ rows: [{ currency: "NGN", entry_count: "2", total_amount: "80.00" }] });
  }
  if (query.startsWith("WITH ledger_items AS")) {
    return Promise.resolve({
      rows: [{
        item_count: "2",
        pending: "1",
        partial: "0",
        issued: "1",
        quantity_sold: "3.000",
        quantity_issued: "1.000",
      }],
    });
  }
  if (query.startsWith("SELECT COUNT(*)::bigint AS issuance_count")) {
    return Promise.resolve({ rows: [{ issuance_count: "1", quantity_issued: "1.000" }] });
  }
  if (query.startsWith("SELECT channel, status, COUNT(*)::bigint AS dispatch_count")) {
    return Promise.resolve({
      rows: [
        { channel: "email", status: "pending", dispatch_count: "1", dry_run_count: "1", provider_attempt_count: "0" },
        { channel: "email", status: "sent", dispatch_count: "1", dry_run_count: "0", provider_attempt_count: "1" },
      ],
    });
  }
  if (query.startsWith("SELECT COUNT(*)::bigint AS subject_count")) {
    return Promise.resolve({ rows: [{ subject_count: "4" }] });
  }
  if (query.startsWith("SELECT type, COUNT(*)::bigint AS assessment_count")) {
    return Promise.resolve({ rows: [{ type: "exam", assessment_count: "2" }, { type: "test", assessment_count: "3" }] });
  }
  if (query.startsWith("SELECT COUNT(*)::bigint AS recorded_score_count")) {
    return Promise.resolve({
      rows: [{
        recorded_score_count: "4",
        average_score_percentage: 75.5,
        weighted_score_percentage: 80,
        total_score: "60.00",
        total_possible_score: "75.00",
      }],
    });
  }
  if (query.startsWith("SELECT t.id AS ticket_id")) {
    return Promise.resolve({
      rows: [{ ticket_id: "11", payment_reference: "PAY-11", status: "PAID_UNISSUED", created_at: "2026-12-01T10:00:00.000Z" }],
    });
  }
  if (query.startsWith("SELECT id, payment_reference, receipt_reference, student_id")) {
    return Promise.resolve({
      rows: [{ id: "21", payment_reference: "PAY-11", receipt_reference: "RCT-11", student_id: null, recorded_by_staff_id: "7" }],
    });
  }
  if (query.startsWith("SELECT id, ledger_entry_id, item_name")) {
    return Promise.resolve({
      rows: [{ id: "31", ledger_entry_id: "21", item_name: "Uniform", student_id: "5", recorded_by_staff_id: null }],
    });
  }
  if (query.startsWith("SELECT st.id AS student_id")) {
    return Promise.resolve({
      rows: [{
        student_id: "5",
        admission_number: "EDU-5",
        first_name: "Ada",
        last_name: "Okafor",
        assessment_id: "41",
        assessment_title: "Current term exam",
        session_name: "2026/2027",
        term: "First Term",
      }],
    });
  }
  return Promise.reject(new Error(`Unexpected reporting test query: ${query}`));
}

Pool.prototype.query = fakeQuery;

test("admin reporting routes aggregate filtered data and expose reconciliation flags read-only", async () => {
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/dashboard`;
  const request = async (route, session = TEST_SESSION) => {
    const headers = {};
    if (session) headers["x-session-token"] = session;
    const response = await fetch(`${baseUrl}${route}`, { headers });
    return { response, text: await response.text() };
  };

  try {
    const missingOverviewKey = await request("/overview", false);
    assert.equal(missingOverviewKey.response.status, 401);
    const missingReconciliationKey = await request("/reconciliation", false);
    assert.equal(missingReconciliationKey.response.status, 401);
    const invalidKey = await request("/overview", "invalid-reporting-key");
    assert.equal(invalidKey.response.status, 401);

    const invalidDate = await request("/overview?from=2026-02-30");
    assert.equal(invalidDate.response.status, 400);
    const reversedDates = await request("/overview?from=2026-12-20&to=2026-12-01");
    assert.equal(reversedDates.response.status, 400);
    const invalidSession = await request("/overview?session_id=zero");
    assert.equal(invalidSession.response.status, 400);

    calls.length = 0;
    const overviewResponse = await request("/overview?session_id=3&from=2026-12-01&to=2026-12-31");
    assert.equal(overviewResponse.response.status, 200);
    const overview = JSON.parse(overviewResponse.text);
    assert.equal(overview.students.total, 5);
    assert.equal(overview.students.active, 3);
    assert.equal(overview.students.by_class[1].name, "Unassigned");
    assert.equal(overview.staff.total, 4);
    // Every staff role is listed, including empty ones: owner, admin, bursar, storekeeper, teacher, receptionist, secretary.
    assert.equal(overview.staff.by_role.length, 7);
    assert.equal(overview.staff.by_role.find((row) => row.role === "admin").total, 0);
    assert.equal(overview.payments.ticket_count, 3);
    assert.equal(overview.payments.total_amount_by_currency[0].amount, "150.00");
    assert.deepEqual(overview.payments.by_status, { PAID: 2, PENDING: 1 });
    assert.equal(overview.ledger.entry_count, 2);
    assert.equal(overview.store.ledger_items_by_status.pending, 1);
    assert.equal(overview.store.ledger_items_by_status.issued, 1);
    assert.deepEqual(overview.receipts.by_status, { pending: 1, sent: 1, failed: 0 });
    assert.equal(overview.receipts.dry_run_count, 1);
    assert.equal(overview.receipts.provider_attempt_count, 1);
    assert.equal(overview.academics.assessment_count, 5);
    assert.equal(overview.academics.recorded_score_count, 4);
    assert.equal(overview.academics.average_score_percentage, 75.5);
    assert.equal(overview.academics.weighted_score_percentage, 80);

    const assessmentCall = calls.find((call) => call.query.includes("FROM assessments a") && call.query.includes("GROUP BY type"));
    const scoreCall = calls.find((call) => call.query.includes("FROM student_scores ss"));
    const paymentCall = calls.find((call) => call.query.includes("FROM payment_tickets t"));
    const ledgerCall = calls.find((call) => call.query.includes("FROM ledger_entries le") && call.query.includes("GROUP BY currency"));
    const rosterCall = calls.find((call) => call.query.startsWith("SELECT COUNT(*)::bigint AS total"));
    assert.deepEqual(assessmentCall.values, ["2026-12-01", "2026-12-31", 3]);
    assert.deepEqual(scoreCall.values, ["2026-12-01", "2026-12-31", 3]);
    assert.deepEqual(paymentCall.values, ["2026-12-01", "2026-12-31"]);
    assert.deepEqual(ledgerCall.values, ["2026-12-01", "2026-12-31"]);
    assert.deepEqual(rosterCall.values, []);
    assert.ok(calls.every((call) => /^(SELECT|WITH)\b/i.test(call.query)), "reporting issues read-only SQL only");

    const csvResponse = await request("/overview?format=csv");
    assert.equal(csvResponse.response.status, 200);
    assert.match(csvResponse.response.headers.get("content-type"), /text\/csv/i);
    assert.match(csvResponse.text, /"section","metric","dimension","value"/);

    const reconciliationResponse = await request("/reconciliation");
    assert.equal(reconciliationResponse.response.status, 200);
    const reconciliation = JSON.parse(reconciliationResponse.text);
    assert.deepEqual(reconciliation.summary, {
      tickets_missing_receipt_dispatches: 1,
      ledger_rows_missing_links: 1,
      store_issuance_rows_missing_links: 1,
      students_missing_active_assessment_scores: 1,
      total: 4,
    });
    assert.equal(reconciliation.flags.students_missing_active_assessment_scores[0].assessment_id, "41");
    const reconciliationCsv = await request("/reconciliation?format=csv");
    assert.equal(reconciliationCsv.response.status, 200);
    assert.match(reconciliationCsv.text, /active_assessment_score_missing/);
    assert.ok(calls.every((call) => /^(SELECT|WITH)\b/i.test(call.query)), "reconciliation issues read-only SQL only");
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    Pool.prototype.query = originalQuery;
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
    if (originalAdminKey === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = originalAdminKey;
  }
});

test("reporting changes leave payment-ticket immutability triggers defined", () => {
  const migration = fs.readFileSync(
    path.join(__dirname, "..", "migrations", "002_edubase_ledger_and_store.sql"),
    "utf8"
  );
  assert.match(migration, /CREATE TRIGGER trg_payment_tickets_no_update/i);
  assert.match(migration, /CREATE TRIGGER trg_payment_tickets_no_delete/i);
  assert.match(migration, /CREATE TRIGGER trg_payment_tickets_no_truncate/i);
});
