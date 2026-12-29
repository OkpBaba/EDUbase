const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { Pool } = require("pg");
const { DEFAULT_GRADING_SCALE } = require("../grading");

const originalQuery = Pool.prototype.query;
const originalDatabaseUrl = process.env.DATABASE_URL;
const originalAdminKey = process.env.ADMIN_API_KEY;
process.env.DATABASE_URL = "postgres://test:test@127.0.0.1:5432/edubase_academics_test";
process.env.ADMIN_API_KEY = "academics-test-admin-key";

const app = require("../server");
const classes = [{ id: 1, name: "Primary 1", level: "Primary", section: "A" }];
const sessions = [];
const subjects = [];
const students = [
  { id: 1, admission_number: "EDU-1", first_name: "Ada", last_name: "Okafor", current_class_id: 1 },
  { id: 2, admission_number: "EDU-2", first_name: "Tola", last_name: "Ade", current_class_id: 2 },
];
const staff = [{ id: 1, staff_code: "ST-1", first_name: "Tola", last_name: "Ade" }];
const assessments = [];
const scores = [];
const questions = [];
let gradingScale = DEFAULT_GRADING_SCALE;

// A signed-in owner of the local default school, so the routes can be tested through the normal session check.
const TEST_SESSION = "academics-test-owner-session";
const sessionHash = (token) => require("node:crypto").createHash("sha256").update(token).digest("hex");
function sessionRow(values) {
  return values[0] === sessionHash(TEST_SESSION)
    ? { rows: [{ kind: "staff", school_id: "1", staff_id: 1, role: "owner", first_name: "Test", last_name: "Owner" }] }
    : { rows: [] };
}

function fakeQuery(sql, values = []) {
  if (sql.replace(/\s+/g, " ").includes("FROM staff_sessions s")) return Promise.resolve(sessionRow(values));
  const query = sql.replace(/\s+/g, " ").trim();
  if (query.startsWith("SELECT id, name, level, section, created_at FROM classes")) {
    return Promise.resolve({ rows: classes });
  }
  if (query.startsWith("SELECT id, session_name, term, is_current, created_at FROM academic_sessions")) {
    return Promise.resolve({ rows: sessions });
  }
  if (query.startsWith("SELECT grading_scale FROM schools")) {
    return Promise.resolve({ rows: [{ grading_scale: gradingScale }] });
  }
  if (query.startsWith("UPDATE schools SET grading_scale")) {
    gradingScale = typeof values[0] === "string" ? JSON.parse(values[0]) : values[0];
    return Promise.resolve({ rows: [{ grading_scale: gradingScale }] });
  }
  if (query.startsWith("INSERT INTO academic_sessions")) {
    const row = { id: sessions.length + 1, session_name: values[0], term: values[1], is_current: values[2] };
    sessions.push(row);
    return Promise.resolve({ rows: [row] });
  }
  if (query.startsWith("SELECT id, name, code, created_at FROM subjects")) {
    return Promise.resolve({ rows: subjects });
  }
  if (query.startsWith("INSERT INTO subjects")) {
    if (subjects.some((item) => item.code === values[1])) {
      return Promise.reject(Object.assign(new Error("duplicate"), { code: "23505" }));
    }
    const row = { id: subjects.length + 1, name: values[0], code: values[1] };
    subjects.push(row);
    return Promise.resolve({ rows: [row] });
  }
  if (query.startsWith("SELECT id, staff_code, first_name, last_name, role, email, phone, status, created_at, updated_at FROM staff")) {
    return Promise.resolve({ rows: staff });
  }
  if (query.startsWith("SELECT s.*, c.name AS current_class_name")) {
    return Promise.resolve({ rows: students.map((student) => ({ ...student, current_class_name: "Primary 1" })) });
  }
  if (query.startsWith("SELECT a.id, a.class_id, c.name AS class_name")) {
    return Promise.resolve({
      rows: assessments.map((assessment) => ({
        ...assessment,
        class_name: "Primary 1",
        subject_name: subjects.find((subject) => subject.id === assessment.subject_id).name,
        session_name: sessions.find((session) => session.id === assessment.session_id).session_name,
        term: sessions.find((session) => session.id === assessment.session_id).term,
      })),
    });
  }
  if (query.startsWith("INSERT INTO assessments")) {
    const row = {
      id: assessments.length + 1,
      class_id: values[0],
      subject_id: values[1],
      session_id: values[2],
      created_by_staff_id: values[3],
      title: values[4],
      type: values[5],
      max_score: values[6],
    };
    assessments.push(row);
    return Promise.resolve({ rows: [row] });
  }
  if (query.startsWith("SELECT id, class_id, subject_id, max_score FROM assessments WHERE id = $1")) {
    const row = assessments.find((assessment) => assessment.id === values[0]);
    return Promise.resolve({ rows: row ? [row] : [] });
  }
  if (query.startsWith("SELECT id, current_class_id FROM students WHERE id = $1")) {
    const row = students.find((student) => student.id === values[0]);
    return Promise.resolve({ rows: row ? [row] : [] });
  }
  if (query.startsWith("INSERT INTO student_scores")) {
    const existing = scores.find((item) => item.assessment_id === values[0] && item.student_id === values[1]);
    const row = existing || { id: scores.length + 1, assessment_id: values[0], student_id: values[1], created_at: new Date().toISOString() };
    Object.assign(row, {
      score: values[2],
      remark: values[3],
      grade_override: values[4],
      recorded_by_staff_id: values[5],
      updated_at: new Date().toISOString(),
    });
    if (!existing) scores.push(row);
    return Promise.resolve({ rows: [row] });
  }
  if (query.startsWith("SELECT ss.*, st.admission_number")) {
    const filtered = scores.filter((score) =>
      (!query.includes("ss.assessment_id =") || score.assessment_id === values[0]) &&
      (!query.includes("ss.student_id =") || score.student_id === values[query.includes("ss.assessment_id =") ? 1 : 0])
    );
    return Promise.resolve({
      rows: filtered.map((score) => ({
        ...score,
        ...students.find((student) => student.id === score.student_id),
        assessment_title: assessments.find((item) => item.id === score.assessment_id).title,
        assessment_type: assessments.find((item) => item.id === score.assessment_id).type,
        max_score: assessments.find((item) => item.id === score.assessment_id).max_score,
        session_id: assessments.find((item) => item.id === score.assessment_id).session_id,
        session_name: sessions.find((item) => item.id === assessments.find((assessment) => assessment.id === score.assessment_id).session_id).session_name,
        term: sessions.find((item) => item.id === assessments.find((assessment) => assessment.id === score.assessment_id).session_id).term,
      })),
    });
  }
  if (query.startsWith("SELECT id, admission_number, first_name, last_name, current_class_id FROM students WHERE id = $1")) {
    const row = students.find((student) => student.id === values[0]);
    return Promise.resolve({ rows: row ? [row] : [] });
  }
  if (query.startsWith("SELECT ss.id AS student_score_id")) {
    const studentId = values[0];
    const sessionId = values[1];
    const rows = scores
      .filter((score) => score.student_id === studentId)
      .filter((score) => !sessionId || assessments.find((item) => item.id === score.assessment_id).session_id === sessionId)
      .map((score) => {
        const assessment = assessments.find((item) => item.id === score.assessment_id);
        const subject = subjects.find((item) => item.id === assessment.subject_id);
        const session = sessions.find((item) => item.id === assessment.session_id);
        return {
          student_score_id: score.id,
          assessment_id: assessment.id,
          assessment_title: assessment.title,
          assessment_type: assessment.type,
          max_score: assessment.max_score,
          score: score.score,
          remark: score.remark,
          grade_override: score.grade_override,
          subject_id: subject.id,
          subject_name: subject.name,
          subject_code: subject.code,
          session_id: session.id,
          session_name: session.session_name,
          term: session.term,
        };
      });
    return Promise.resolve({ rows });
  }
  if (query.startsWith("SELECT q.*, c.name AS class_name")) {
    return Promise.resolve({ rows: questions });
  }
  if (query.startsWith("INSERT INTO question_bank")) {
    const row = {
      id: questions.length + 1,
      class_id: values[0],
      subject_id: values[1],
      session_id: values[2],
      assessment_type: values[3],
      question_text: values[4],
      options_json: JSON.parse(values[5]),
      correct_answer: values[6],
      created_by_staff_id: values[7],
    };
    questions.push(row);
    return Promise.resolve({ rows: [row] });
  }
  return Promise.reject(new Error(`Unexpected test query: ${query}`));
}

Pool.prototype.query = fakeQuery;

test("admin academic routes validate, create, score, summarize, and manage questions", async () => {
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
    assert.equal((await request("/subjects", { authenticated: false })).response.status, 401);
    assert.equal((await request("/subjects", { method: "POST", body: { name: "Math" } })).response.status, 400);
    assert.equal((await request("/subjects", { method: "POST", body: { name: "Mathematics", code: "MATH" } })).response.status, 201);
    assert.equal((await request("/subjects", { method: "POST", body: { name: "Duplicate", code: "MATH" } })).response.status, 409);

    assert.equal((await request("/sessions", { method: "POST", body: { session_name: "2026/2027", term: "First Term", is_current: true } })).response.status, 201);
    assert.equal((await request("/sessions", { method: "POST", body: { session_name: "Bad", term: "Term", is_current: "yes" } })).response.status, 400);

    const invalidAssessment = await request("/assessments", {
      method: "POST",
      body: { class_id: 1, subject_id: 1, session_id: 1, created_by_staff_id: 1, title: "Test", type: "quiz", max_score: 10 },
    });
    assert.equal(invalidAssessment.response.status, 400);
    const createAssessment = (title, maxScore) => request("/assessments", {
      method: "POST",
      body: { class_id: 1, subject_id: 1, session_id: 1, created_by_staff_id: 1, title, type: "test", max_score: maxScore },
    });
    assert.equal((await createAssessment("Midterm", 10)).response.status, 201);
    assert.equal((await createAssessment("Final", 20)).response.status, 201);

    const outOfRange = await request("/scores", {
      method: "POST",
      body: { assessment_id: 1, student_id: 1, recorded_by_staff_id: 1, score: 11 },
    });
    assert.equal(outOfRange.response.status, 400);
    const wrongClass = await request("/scores", {
      method: "POST",
      body: { assessment_id: 1, student_id: 2, recorded_by_staff_id: 1, score: 8 },
    });
    assert.equal(wrongClass.response.status, 400);
    const firstScore = await request("/scores", {
      method: "POST",
      body: { assessment_id: 1, student_id: 1, recorded_by_staff_id: 1, score: 8 },
    });
    assert.equal(firstScore.response.status, 200);
    assert.equal(firstScore.data.score.grade, "A1");
    assert.equal(firstScore.data.score.remark, "Excellent");
    assert.equal(scores[0].remark, null, "automatic comments are recalculated instead of being stored as overrides");
    const recalculatedScore = await request("/scores", {
      method: "POST",
      body: { assessment_id: 1, student_id: 1, recorded_by_staff_id: 1, score: 3 },
    });
    assert.equal(recalculatedScore.data.score.grade, "F9");
    assert.equal(recalculatedScore.data.score.remark, "Needs improvement");
    await request("/scores", {
      method: "POST",
      body: { assessment_id: 2, student_id: 1, recorded_by_staff_id: 1, score: 15 },
    });
    const updatedScore = await request("/scores", {
      method: "POST",
      body: { assessment_id: 1, student_id: 1, recorded_by_staff_id: 1, score: 9, remark: "Improved", grade_override: "B1" },
    });
    assert.equal(updatedScore.response.status, 200);
    assert.equal(scores.length, 2, "one score row remains per assessment/student");
    assert.equal(updatedScore.data.score.score, 9);
    assert.equal(updatedScore.data.score.grade, "B1");
    assert.equal(updatedScore.data.score.remark, "Improved");

    const customScale = await request("/grading-scale", {
      method: "POST",
      body: {
        mode: "custom",
        bands: [
          { minimum_percentage: 80, grade: "H", comment: "High achievement" },
          { minimum_percentage: 0, grade: "L", comment: "Keep practising" },
        ],
      },
    });
    assert.equal(customScale.response.status, 200);
    assert.equal((await request("/grading-scale")).data.grading_scale.mode, "custom");
    assert.equal((await request("/scores")).data.scores.find((item) => item.assessment_id === 1).grade, "B1", "teacher grade overrides remain visible");
    assert.equal((await request("/students/1/results")).data.results.find((item) => item.assessment_id === 2).grade, "L");

    const results = await request("/students/1/results");
    assert.equal(results.response.status, 200);
    assert.equal(results.data.summary.assessment_count, 2);
    assert.equal(results.data.summary.total_score, 24);
    assert.equal(results.data.summary.total_max_score, 30);
    assert.equal(results.data.summary.percentage, 80);

    const badQuestion = await request("/questions", {
      method: "POST",
      body: { class_id: 1, subject_id: 1, session_id: 1, created_by_staff_id: 1, assessment_type: "ca", question_text: "Q?", options_json: "not-an-array", correct_answer: "A" },
    });
    assert.equal(badQuestion.response.status, 400);
    const goodQuestion = await request("/questions", {
      method: "POST",
      body: { class_id: 1, subject_id: 1, session_id: 1, created_by_staff_id: 1, assessment_type: "ca", question_text: "Q?", options_json: ["A", "B"], correct_answer: "A" },
    });
    assert.equal(goodQuestion.response.status, 201);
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

test("academic migration leaves payment, ledger, and issuance immutability triggers untouched", () => {
  const migration = fs.readFileSync(
    path.join(__dirname, "..", "migrations", "005_edubase_academics.sql"),
    "utf8"
  );
  assert.match(migration, /CREATE TABLE IF NOT EXISTS subjects/i);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS assessments/i);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS student_scores/i);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS question_bank/i);
  assert.match(migration, /UNIQUE \(assessment_id, student_id\)/i);
  assert.doesNotMatch(migration, /\b(?:ALTER|DROP|CREATE)\s+(?:TABLE|TRIGGER)\s+(?:payment_tickets|ledger_entries|store_issuances)\b/i);
});
