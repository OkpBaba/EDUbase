const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { Pool } = require("pg");

const originalQuery = Pool.prototype.query;
const originalConnect = Pool.prototype.connect;
const originalDatabaseUrl = process.env.DATABASE_URL;
const originalAdminKey = process.env.ADMIN_API_KEY;
process.env.DATABASE_URL = "postgres://test:test@127.0.0.1:5432/edubase_test";
process.env.ADMIN_API_KEY = "profile-test-admin-key";

const app = require("../server");
const classes = [];
const students = [];
const staff = [];
const ledgerEntries = [{ id: 21, student_id: 1, payment_reference: "PAY-1", student_class: "Primary 1", item_name: "Tuition", quantity: 1, amount: "100.00" }];
const storeIssuances = [{ id: 31, student_id: 1, item_name: "Uniform", issued_quantity: 1, issued_by: "Test staff" }];

// A signed-in owner of the local default school, so the routes can be tested through the normal session check.
const TEST_SESSION = "student-staff-test-owner-session";
const sessionHash = (token) => require("node:crypto").createHash("sha256").update(token).digest("hex");
function sessionRow(values) {
  return values[0] === sessionHash(TEST_SESSION)
    ? { rows: [{ kind: "staff", school_id: "1", staff_id: 1, role: "owner", first_name: "Test", last_name: "Owner" }] }
    : { rows: [] };
}

function fakeQuery(sql, values = []) {
  if (sql.replace(/\s+/g, " ").includes("FROM staff_sessions s")) return Promise.resolve(sessionRow(values));
  const query = sql.replace(/\s+/g, " ").trim();
  if (["BEGIN", "COMMIT", "ROLLBACK"].includes(query)) return Promise.resolve({ rows: [] });
  if (query.startsWith("SELECT id, name, level, section, created_at FROM classes")) {
    return Promise.resolve({ rows: [...classes] });
  }
  if (query.startsWith("SELECT id FROM classes WHERE school_id")) {
    return Promise.resolve({ rows: classes.filter((item) => values[1].includes(item.id)) });
  }
  if (query.startsWith("INSERT INTO classes")) {
    const row = { id: classes.length + 1, name: values[0], level: values[1], section: values[2], created_at: new Date().toISOString() };
    classes.push(row);
    return Promise.resolve({ rows: [row] });
  }
  if (query.startsWith("SELECT s.*, c.name AS current_class_name") && query.includes("WHERE s.id = $1")) {
    const student = students.find((item) => item.id === values[0]);
    return Promise.resolve({ rows: student ? [{ ...student, current_class_name: classes.find((item) => item.id === student.current_class_id)?.name || null }] : [] });
  }
  if (query.startsWith("SELECT s.*, c.name AS current_class_name")) {
    return Promise.resolve({ rows: students.map((student) => ({
      ...student,
      current_class_name: classes.find((item) => item.id === student.current_class_id)?.name || null,
      current_class_level: classes.find((item) => item.id === student.current_class_id)?.level || null,
      current_class_section: classes.find((item) => item.id === student.current_class_id)?.section || null,
    })) });
  }
  if (query.startsWith("INSERT INTO students")) {
    if (students.some((student) => student.admission_number === values[0])) {
      return Promise.reject(Object.assign(new Error("duplicate"), { code: "23505" }));
    }
    if (values[3] !== null && !classes.some((item) => item.id === values[3])) {
      return Promise.reject(Object.assign(new Error("foreign key"), { code: "23503" }));
    }
    const row = {
      id: students.length + 1,
      admission_number: values[0],
      first_name: values[1],
      last_name: values[2],
      current_class_id: values[3],
      guardian_name: values[4],
      guardian_phone: values[5],
      guardian_email: values[6],
      status: values[7],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    students.push(row);
    return Promise.resolve({ rows: [row] });
  }
  if (query.startsWith("UPDATE students SET")) {
    const id = values[values.length - 1];
    const row = students.find((student) => student.id === id);
    if (!row) return Promise.resolve({ rows: [] });
    const setClause = query.split(" SET ")[1].split(", updated_at = NOW()")[0];
    for (const assignment of setClause.split(", ")) {
      const [, column, parameter] = assignment.match(/^([a-z_]+) = \$(\d+)$/);
      row[column] = values[Number(parameter) - 1];
    }
    row.updated_at = new Date().toISOString();
    return Promise.resolve({ rows: [row] });
  }
  if (query.startsWith("SELECT * FROM ledger_entries WHERE student_id")) {
    return Promise.resolve({ rows: ledgerEntries.filter((entry) => entry.student_id === values[0]) });
  }
  if (query.startsWith("SELECT * FROM store_issuances WHERE student_id")) {
    return Promise.resolve({ rows: storeIssuances.filter((entry) => entry.student_id === values[0]) });
  }
  if (query.startsWith("SELECT id, staff_code, first_name, last_name, role, email, phone, status, created_at, updated_at FROM staff")) {
    return Promise.resolve({ rows: [...staff] });
  }
  if (query.startsWith("SELECT 1 FROM staff WHERE school_id")) {
    return Promise.resolve({ rows: staff.filter((person) => person.staff_code.toLowerCase() === String(values[1]).toLowerCase()) });
  }
  if (query.startsWith("INSERT INTO teaching_assignments")) {
    return Promise.resolve({ rows: [] });
  }
  if (query.startsWith("INSERT INTO staff")) {
    if (staff.some((person) => person.staff_code === values[0])) {
      return Promise.reject(Object.assign(new Error("duplicate"), { code: "23505" }));
    }
    const row = {
      id: staff.length + 1,
      staff_code: values[0],
      first_name: values[1],
      last_name: values[2],
      role: values[3],
      email: values[4],
      phone: values[5],
      status: values[6],
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    staff.push(row);
    return Promise.resolve({ rows: [row] });
  }
  if (query.startsWith("UPDATE staff SET")) {
    const id = values[values.length - 1];
    const row = staff.find((person) => person.id === id);
    if (!row) return Promise.resolve({ rows: [] });
    const setClause = query.split(" SET ")[1].split(", updated_at = NOW()")[0];
    for (const assignment of setClause.split(", ")) {
      const [, column, parameter] = assignment.match(/^([a-z_]+) = \$(\d+)$/);
      row[column] = values[Number(parameter) - 1];
    }
    row.updated_at = new Date().toISOString();
    return Promise.resolve({ rows: [row] });
  }
  return Promise.reject(new Error(`Unexpected test query: ${query}`));
}

Pool.prototype.query = fakeQuery;
Pool.prototype.connect = async () => ({ query: fakeQuery, release() {} });

test("admin profile routes create and validate classes, students, and staff", async (t) => {
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/dashboard`;
  const request = async (route, { method = "GET", body, authenticated = true } = {}) => {
    const headers = {};
    if (authenticated) headers["x-session-token"] = TEST_SESSION;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(`${baseUrl}${route}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { response, data: await response.json() };
  };

  try {
    const unauthorized = await request("/classes", { authenticated: false });
    assert.equal(unauthorized.response.status, 401);

    const invalidClass = await request("/classes", { method: "POST", body: { name: "Primary 1" } });
    assert.equal(invalidClass.response.status, 400);
    const createdClass = await request("/classes", {
      method: "POST",
      body: { name: "Primary 1", level: "Primary", section: "A" },
    });
    assert.equal(createdClass.response.status, 201);
    assert.equal(createdClass.data.class.id, 1);

    const missingStudentFields = await request("/students", {
      method: "POST",
      body: { admission_number: "EDU-1", first_name: "Ada" },
    });
    assert.equal(missingStudentFields.response.status, 400);
    const invalidStudentEmail = await request("/students", {
      method: "POST",
      body: { admission_number: "EDU-1", first_name: "Ada", last_name: "Okafor", guardian_email: "not-an-email" },
    });
    assert.equal(invalidStudentEmail.response.status, 400);

    const createdStudent = await request("/students", {
      method: "POST",
      body: {
        admission_number: "EDU-1",
        first_name: "Ada",
        last_name: "Okafor",
        current_class_id: 1,
        guardian_email: "guardian@example.invalid",
      },
    });
    assert.equal(createdStudent.response.status, 201);
    assert.equal(createdStudent.data.student.status, "active");

    const duplicateStudent = await request("/students", {
      method: "POST",
      body: { admission_number: "EDU-1", first_name: "Ada", last_name: "Okafor" },
    });
    assert.equal(duplicateStudent.response.status, 409);

    const studentDetail = await request("/students/1");
    assert.equal(studentDetail.response.status, 200);
    assert.equal(studentDetail.data.ledger_entries.length, 1);
    assert.equal(studentDetail.data.store_issuances.length, 1);

    const invalidStudentPatch = await request("/students", {
      method: "PATCH",
      body: { id: 1, guardian_email: "bad-address" },
    });
    assert.equal(invalidStudentPatch.response.status, 400);
    const studentPatch = await request("/students", {
      method: "PATCH",
      body: { id: 1, first_name: "Ada-Marie" },
    });
    assert.equal(studentPatch.response.status, 200);
    assert.equal(studentPatch.data.student.first_name, "Ada-Marie");

    const invalidStaffRole = await request("/staff", {
      method: "POST",
      body: { staff_code: "ST-1", first_name: "Tola", last_name: "Ade", role: "principal" },
    });
    assert.equal(invalidStaffRole.response.status, 400);
    const createdStaff = await request("/staff", {
      method: "POST",
      body: { staff_code: "ST-1", first_name: "Tola", last_name: "Ade", role: "teacher", class_ids: [1] },
    });
    assert.equal(createdStaff.response.status, 201);
    assert.equal(createdStaff.data.staff.status, "active");
    assert.equal(createdStaff.data.assigned_class_count, 1);
    const invalidClassAssignment = await request("/staff", {
      method: "POST",
      body: { staff_code: "ST-2", first_name: "Mina", last_name: "Ade", role: "teacher", class_ids: [999] },
    });
    assert.equal(invalidClassAssignment.response.status, 400);

    const invalidStaffPatch = await request("/staff", {
      method: "PATCH",
      body: { id: 1, role: "principal" },
    });
    assert.equal(invalidStaffPatch.response.status, 400);
    const staffPatch = await request("/staff", {
      method: "PATCH",
      body: { id: 1, role: "storekeeper" },
    });
    assert.equal(staffPatch.response.status, 200);
    assert.equal(staffPatch.data.staff.role, "storekeeper");
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    Pool.prototype.query = originalQuery;
    Pool.prototype.connect = originalConnect;
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
    if (originalAdminKey === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = originalAdminKey;
  }
});

test("student/staff migration does not modify payment ticket immutability", () => {
  const migration = fs.readFileSync(
    path.join(__dirname, "..", "migrations", "004_edubase_students_and_staff.sql"),
    "utf8"
  );
  assert.doesNotMatch(migration, /\b(?:ALTER|DROP|CREATE)\s+(?:TABLE|TRIGGER)\s+payment_tickets\b/i);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS student_id BIGINT/i);
  assert.match(migration, /ADD COLUMN IF NOT EXISTS recorded_by_staff_id BIGINT/i);
});
