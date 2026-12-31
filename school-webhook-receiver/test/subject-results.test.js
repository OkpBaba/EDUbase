// Class-and-subject results, enrolment, comment bank, ratios and attendance on a real database.
// Uses its own school (kappa) and staff codes, so it can share a database with e2e.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const http = require("node:http");

const url = process.env.TEST_DATABASE_URL;

test("class-and-subject results flow", { skip: !url && "set TEST_DATABASE_URL" }, async () => {
  Object.assign(process.env, {
    DATABASE_URL: url, ADMIN_API_KEY: "platform-key", MONIEPOINT_WEBHOOK_SECRET: "default-secret",
    TENANT_BASE_DOMAIN: "edu.test", NODE_ENV: "test",
  });
  const root = path.join(__dirname, "..");
  execFileSync("node", ["migrate.js"], { cwd: root, env: process.env, stdio: "pipe" });

  const app = require("../server");
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));

  const call = (host, method, route, { key, token, body } = {}) => new Promise((resolve, reject) => {
    const raw = body === undefined ? null : JSON.stringify(body);
    const req = http.request({
      host: "127.0.0.1", port: server.address().port, method, path: route,
      headers: {
        host, ...(raw ? { "content-type": "application/json", "content-length": Buffer.byteLength(raw) } : {}),
        ...(["/api/auth/login"].includes(route) ? { "x-school-slug": host.split(".")[0] } : {}),
        ...(key ? { "x-admin-key": key } : {}), ...(token ? { "x-session-token": token } : {}),
      },
    }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => { let json = {}; try { json = JSON.parse(text); } catch {} resolve({ ...json, status: res.statusCode }); });
    });
    req.on("error", reject);
    req.end(raw);
  });

  const suffix = `${process.pid}-${Date.now().toString(36)}`;
  const schoolSlug = `kappa-${suffix}`;
  const H = `${schoolSlug}.edu.test`;
  try {
    const school = await call(H, "POST", "/platform/schools", { key: "platform-key", body: { slug: schoolSlug, name: "Kappa", webhook_secret: "kappa-secret" } });
    assert.equal(school.status, 201, JSON.stringify(school));
    // The developer creates the first owner with a password, and the owner signs in.
    const ownerStaff = await call(H, "POST", `/platform/schools/${school.school.id}/staff`, { key: "platform-key", body: { staff_code: "KAPPAOWN", first_name: "Kappa", last_name: "Owner", role: "owner", password: "Owner-Pass-1" } });
    assert.equal(ownerStaff.status, 201, JSON.stringify(ownerStaff));
    const ownerLogin = await call(H, "POST", "/api/auth/login", { body: { staff_code: "KAPPAOWN", password: "Owner-Pass-1" } });
    assert.equal(ownerLogin.status, 200, "owner signs in");
    const owner = { token: ownerLogin.token };
    const made = async (code, role) => {
      const created = await call(H, "POST", "/api/dashboard/staff", { ...owner, body: { staff_code: code, first_name: code, last_name: "Test", role } });
      assert.equal(created.status, 201, code);
      assert.equal((await call(H, "POST", `/api/dashboard/staff/${created.staff.id}/password`, { ...owner, body: { password: "password123" } })).status, 200);
      const login = await call(H, "POST", "/api/auth/login", { body: { staff_code: code, password: "password123" } });
      assert.equal(login.status, 200, code);
      return { token: login.token, id: created.staff.id };
    };
    const teacher = await made("sr-teacher", "teacher");
    const bursar = await made("sr-bursar", "bursar");
    const cls = (await call(H, "POST", "/api/dashboard/classes", { ...owner, body: { name: "Basic 1", level: "Primary" } })).class;
    const other = (await call(H, "POST", "/api/dashboard/classes", { ...owner, body: { name: "Basic 2", level: "Primary" } })).class;
    const maths = (await call(H, "POST", "/api/dashboard/subjects", { ...owner, body: { name: "Maths", code: "SRM" } })).subject;
    assert.equal((await call(H, "POST", `/api/classes/${cls.id}/subjects`, { ...owner, body: { subject_ids: [maths.id] } })).status, 200);
    const term = (await call(H, "POST", "/api/dashboard/sessions", { ...owner, body: { session_name: "2026/2027", term: "First Term", is_current: true } })).session;
    const student = async (number, classId) => (await call(H, "POST", "/api/dashboard/students", { ...owner, body: { admission_number: number, first_name: "Pupil", last_name: number, current_class_id: classId } })).student;
    const s1 = await student("SR1", cls.id);
    const s2 = await student("SR2", cls.id);
    const s3 = await student("SR3", cls.id);
    const outsider = await student("SR9", other.id);
    assert.ok(cls && other && maths && term && s1 && s2 && s3 && outsider, "setup");

    const t = { token: teacher.token };
    const ratioPath = "/api/dashboard/score-ratio";
    assert.equal((await call(H, "POST", ratioPath, { ...owner, body: { ca1: 20, ca2: 20, exam: 50 } })).status, 400, "ratio must add to 100");
    assert.equal((await call(H, "POST", ratioPath, { ...owner, body: { ca1: 20, ca2: 20, exam: 60 } })).status, 200);
    assert.equal((await call(H, "POST", ratioPath, { ...t, body: { ca1: 20, ca2: 20, exam: 60 } })).status, 403, "teachers cannot change ratios");
    assert.equal((await call(H, "GET", ratioPath, t)).score_ratio.exam, 60);

    const comments = "/api/dashboard/result-comments";
    assert.equal((await call(H, "POST", comments, { ...owner, body: { comment_text: "Excellent work", min_percentage: 80 } })).status, 201);
    assert.equal((await call(H, "POST", comments, { ...owner, body: { comment_text: "Keep it up", min_percentage: 50 } })).status, 201);
    assert.equal((await call(H, "POST", comments, { ...owner, body: { comment_text: "Needs to work harder" } })).status, 201);
    assert.equal((await call(H, "POST", comments, { ...t, body: { comment_text: "Mine" } })).status, 403);
    assert.equal((await call(H, "GET", comments, t)).comments.length, 3);

    const enrol = "/api/dashboard/subject-enrolments";
    const term0 = { session_id: term.id, class_id: cls.id, subject_id: maths.id };
    assert.equal((await call(H, "POST", enrol, { ...owner, body: { ...term0, student_ids: [s1.id, outsider.id] } })).status, 400, "only class members can be enrolled");
    assert.equal((await call(H, "POST", enrol, { ...owner, body: { ...term0, student_ids: [s1.id, s2.id] } })).status, 200);
    assert.equal((await call(H, "POST", enrol, { ...t, body: { ...term0, student_ids: [] } })).status, 403, "teachers cannot change enrolment");

    const assign = await call(H, "POST", "/api/dashboard/teaching-assignments", { ...owner, body: { staff_id: teacher.id, class_id: cls.id, subject_id: maths.id } });
    assert.equal(assign.status, 201);
    const roster = `/api/dashboard/subject-results?session_id=${term.id}&class_id=${cls.id}&subject_id=${maths.id}`;
    const listed = await call(H, "GET", roster, t);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.students.map((row) => row.student_id), [s1.id, s2.id, s3.id], "class-assigned subjects inherit to every pupil in the class");
    assert.equal(listed.score_ratio.ca1, 20);
    assert.equal(listed.comments.length, 3);

    const save = "/api/dashboard/subject-results";
    const base = { session_id: term.id, class_id: cls.id, subject_id: maths.id };
    assert.equal((await call(H, "POST", save, { ...t, body: { ...base, rows: [{ student_id: s1.id, ca1: 18, ca2: 17, exam: 70 }] } })).status, 400, "exam cannot exceed its ratio");
    const partial = await call(H, "POST", save, { ...t, body: { ...base, rows: [{ student_id: s1.id, ca1: 18, ca2: 17 }] } });
    assert.equal(partial.status, 200, "CA1 and CA2 can be saved before the exam");
    assert.equal(partial.saved[0].total, null, "no total until all three are recorded");
    assert.equal((await call(H, "POST", save, { ...t, body: { ...base, rows: [{ student_id: s3.id, ca1: 10, ca2: 10, exam: 30 }] } })).status, 200, "class-assigned subjects inherit to every pupil");
    const ok = await call(H, "POST", save, { ...t, body: { ...base, rows: [
      { student_id: s1.id, ca1: 18, ca2: 17, exam: 55, comment: "" },
      { student_id: s2.id, ca1: 10, ca2: 12, exam: 30, comment: "Edited by teacher" },
    ] } });
    assert.equal(ok.status, 200);
    const [first, second] = ok.saved;
    assert.equal(Number(first.total), 90);
    assert.equal(first.grade, "A1");
    assert.equal(first.comment, "Excellent work", "suggestion from the comment bank");
    assert.equal(Number(second.total), 52);
    assert.equal(second.comment, "Edited by teacher", "teacher edits are kept");
    assert.equal(second.grade, "C6");

    const other2 = `/api/dashboard/subject-results?session_id=${term.id}&class_id=${other.id}&subject_id=${maths.id}`;
    assert.equal((await call(H, "GET", other2, t)).status, 403, "teacher not assigned to Basic 2");
    assert.equal((await call(H, "GET", roster, { token: bursar.token })).status, 403, "bursar cannot open results");

    const att = "/api/dashboard/attendance";
    assert.equal((await call(H, "GET", `${att}?session_id=${term.id}&class_id=${cls.id}`, t)).status, 403, "subject teachers do not keep attendance");
    // A teacher takes either the whole class or subjects in it: Maths comes off before the whole class is given.
    assert.equal((await call(H, "POST", "/api/dashboard/teaching-assignments", { ...owner, body: { staff_id: teacher.id, class_id: cls.id } })).status, 409, "whole class refused while a subject is held");
    assert.equal((await call(H, "DELETE", `/api/dashboard/teaching-assignments/${assign.assignment.id}`, owner)).status, 200);
    assert.equal((await call(H, "POST", "/api/dashboard/teaching-assignments", { ...owner, body: { staff_id: teacher.id, class_id: cls.id } })).status, 201);
    // Up to six subjects in one class, and never alongside the whole class.
    const capTeacher = await made("sr-cap", "teacher");
    const capClass = (await call(H, "POST", "/api/dashboard/classes", { ...owner, body: { name: "Basic 3", level: "Primary" } })).class;
    const subjectIds = [];
    for (let i = 1; i <= 7; i += 1) {
      subjectIds.push((await call(H, "POST", "/api/dashboard/subjects", { ...owner, body: { name: `Extra ${i}`, code: `EX${i}` } })).subject.id);
    }
    assert.equal((await call(H, "POST", "/api/dashboard/teaching-assignments", { ...owner, body: { staff_id: capTeacher.id, class_id: capClass.id } })).status, 201);
    assert.equal((await call(H, "POST", "/api/dashboard/teaching-assignments", { ...owner, body: { staff_id: capTeacher.id, class_id: capClass.id, subject_id: subjectIds[0] } })).status, 409, "subjects refused alongside the whole class");
    const capWhole = (await call(H, "GET", "/api/dashboard/teaching-assignments", owner)).assignments.find((a) => a.staff_id === capTeacher.id);
    assert.equal((await call(H, "DELETE", `/api/dashboard/teaching-assignments/${capWhole.id}`, owner)).status, 200);
    const capped = [];
    for (const subjectId of subjectIds.slice(0, 6)) {
      const added = await call(H, "POST", "/api/dashboard/teaching-assignments", { ...owner, body: { staff_id: capTeacher.id, class_id: capClass.id, subject_id: subjectId } });
      assert.equal(added.status, 201);
      capped.push(added.assignment.id);
    }
    assert.equal((await call(H, "POST", "/api/dashboard/teaching-assignments", { ...owner, body: { staff_id: capTeacher.id, class_id: capClass.id, subject_id: subjectIds[6] } })).status, 409, "a seventh subject in one class is refused");
    assert.equal((await call(H, "POST", "/api/dashboard/teaching-assignments", { ...owner, body: { staff_id: capTeacher.id, class_id: capClass.id, subject_id: subjectIds[0] } })).status, 409, "the same subject twice is refused");
    assert.equal((await call(H, "DELETE", `/api/dashboard/teaching-assignments/${capped[0]}`, owner)).status, 200);
    assert.equal((await call(H, "POST", "/api/dashboard/teaching-assignments", { ...owner, body: { staff_id: capTeacher.id, class_id: capClass.id, subject_id: subjectIds[6] } })).status, 201, "a freed place takes a new subject");
    assert.equal((await call(H, "POST", att, { ...t, body: { session_id: term.id, class_id: cls.id, rows: [{ student_id: s1.id, times_present: 30, times_school_opened: 20 }] } })).status, 400);
    const saved = await call(H, "POST", att, { ...t, body: { session_id: term.id, class_id: cls.id, rows: [{ student_id: s1.id, times_present: 18, times_school_opened: 20 }] } });
    assert.equal(saved.status, 200);
    const skills = await call(H, "POST", "/api/dashboard/skills", { ...t, body: { student_id: s1.id, session_id: term.id, ratings: { punctuality: { Punctuality: 5 }, spirituality: { "Moral values": 4 } } } });
    assert.equal(skills.status, 200, "punctuality and spirituality are rated");

    const report = await call(H, "GET", `/api/dashboard/term-report?student_id=${s1.id}&session_id=${term.id}`, t);
    assert.equal(report.status, 200);
    assert.equal(report.subjects[0].subject_name, "Maths");
    assert.equal(report.attendance.times_present, 18);
    const outsiderReport = await call(H, "GET", `/api/dashboard/term-report?student_id=${outsider.id}&session_id=${term.id}`, t);
    assert.equal(outsiderReport.status, 403, "teacher cannot open a pupil in a class they do not handle");

    assert.equal((await call(H, "DELETE", `/api/dashboard/result-comments/${(await call(H, "GET", comments, owner)).comments[2].id}`, owner)).status, 200);
  } finally {
    server.close();
  }
});
