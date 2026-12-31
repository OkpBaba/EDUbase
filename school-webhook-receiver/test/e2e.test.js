// Full flow against a real, EMPTY, disposable database:  TEST_DATABASE_URL=postgres://... npm test
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const http = require("node:http");

const url = process.env.TEST_DATABASE_URL;

test("end to end on a real database", { skip: !url && "set TEST_DATABASE_URL" }, async () => {
  Object.assign(process.env, {
    DATABASE_URL: url, ADMIN_API_KEY: "platform-key", MONIEPOINT_WEBHOOK_SECRET: "default-secret",
    TENANT_BASE_DOMAIN: "edu.test", NODE_ENV: "test",
  });
  const root = path.join(__dirname, "..");
  for (let i = 0; i < 2; i += 1) execFileSync("node", ["migrate.js"], { cwd: root, env: process.env, stdio: "pipe" });

  const app = require("../server");
  const { Pool } = require("pg");
  const pool = new Pool({ connectionString: url });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));

  // http.request lets each call choose the school through the Host header.
  const call = (host, method, route, { key, token, body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const raw = body === undefined ? null : typeof body === "string" ? body : JSON.stringify(body);
    const req = http.request({
      host: "127.0.0.1", port: server.address().port, method, path: route,
      headers: {
        host, ...(raw ? { "content-type": "application/json", "content-length": Buffer.byteLength(raw) } : {}),
        ...(
          !Object.prototype.hasOwnProperty.call(headers, "x-school-slug")
            ? { "x-school-slug": host.split(".")[0] }
            : {}
        ),
        ...(key ? { "x-admin-key": key } : {}), ...(token ? { "x-session-token": token } : {}), ...headers,
      },
    }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => { let json = {}; try { json = JSON.parse(text); } catch {} resolve({ ...json, status: res.statusCode }); });
    });
    req.on("error", reject);
    req.end(raw);
  });
  const platform = { key: "platform-key" };

  try {
    const suffix = `${process.pid}-${Date.now().toString(36)}`;
    const alphaSlug = `alpha-${suffix}`;
    const betaSlug = `beta-${suffix}`;
    const A = `${alphaSlug}.edu.test`;
    const B = `${betaSlug}.edu.test`;
    const paymentRef = `A-${suffix}-1`;
    const raceRef = `A-${suffix}-RACE`;
    const alpha = await call(A, "POST", "/platform/schools", { ...platform, body: { slug: alphaSlug, name: "Alpha", webhook_secret: "alpha-secret" } });
    const beta = await call(B, "POST", "/platform/schools", { ...platform, body: { slug: betaSlug, name: "Beta", webhook_secret: "beta-secret" } });
    assert.equal(alpha.status, 201);
    assert.equal(beta.status, 201);
    // The developer creates each school's first owner with a password; that owner then signs in.
    const bootstrapOwner = async (host, schoolId, code) => {
      const made = await call(host, "POST", `/platform/schools/${schoolId}/staff`, { ...platform, body: { staff_code: code, first_name: "Owner", last_name: code, role: "owner", password: "Owner-Pass-1" } });
      assert.equal(made.status, 201, JSON.stringify(made));
      const login = await call(host, "POST", "/api/auth/login", { body: { staff_code: code, password: "Owner-Pass-1" } });
      assert.equal(login.status, 200, code);
      return { token: login.token };
    };
    assert.equal((await call(A, "GET", "/", {})).status, 302, "a school subdomain root goes to that school's sign-in page");
    assert.equal((await call("127.0.0.1", "GET", "/", {})).status, 200, "the local root remains the developer sign-in page");
    const owner = await bootstrapOwner(A, alpha.school.id, "ALPHAOWN");
    const betaOwner = await bootstrapOwner(B, beta.school.id, "BETAOWN");
    assert.equal((await call(B, "GET", "/api/dashboard/students", owner)).status, 401, "one school's session on another");

    const pay = JSON.stringify({ eventType: "SUCCESSFUL_TRANSACTION", eventData: { transactionReference: paymentRef, amountPaid: 100, paymentStatus: "PAID" } });
    const sign = (secret) => ({ "monnify-signature": crypto.createHmac("sha512", secret).update(pay).digest("hex") });
    for (const wrong of ["default-secret", "beta-secret"]) {
      assert.equal((await call(A, "POST", "/webhooks/moniepoint", { body: pay, headers: sign(wrong) })).status, 401, wrong);
    }
    assert.equal((await call(A, "POST", "/webhooks/moniepoint", { body: pay, headers: sign("alpha-secret") })).status, 200);

    const racePayload = JSON.stringify({
      eventType: "SUCCESSFUL_TRANSACTION",
      eventData: { transactionReference: raceRef, amountPaid: 250, paymentStatus: "PAID" },
    });
    const raceSign = (secret) => ({ "monnify-signature": crypto.createHmac("sha512", secret).update(racePayload).digest("hex") });
    const raceResponses = await Promise.all([
      call(A, "POST", "/webhooks/moniepoint", { body: racePayload, headers: raceSign("alpha-secret") }),
      call(A, "POST", "/webhooks/moniepoint", { body: racePayload, headers: raceSign("alpha-secret") }),
    ]);
    assert.deepEqual(raceResponses.map((response) => response.status), [200, 200]);
    const raceTickets = await pool.query(
      "SELECT payment_reference FROM payment_tickets WHERE school_id = $1 AND payment_reference = $2",
      [alpha.school.id, raceRef]
    );
    assert.equal(raceTickets.rows.length, 1, "concurrent webhook replay creates exactly one ticket");

    await assert.rejects(pool.query(
      "UPDATE payment_tickets SET amount_paid = 999 WHERE school_id = $1 AND payment_reference = $2",
      [alpha.school.id, paymentRef]
    ), /immutable/i);
    await assert.rejects(pool.query(
      "DELETE FROM payment_tickets WHERE school_id = $1 AND payment_reference = $2",
      [alpha.school.id, paymentRef]
    ), /immutable/i);
    await assert.rejects(pool.query("TRUNCATE payment_tickets"), /immutable|foreign key/i);

    const immutableLedgerReference = `${paymentRef}-ledger-trigger`;
    await pool.query(
      `INSERT INTO payment_tickets
         (school_id, payment_reference, amount_paid, currency, status, raw_payload)
       VALUES ($1, $2, 100, 'NGN', 'PAID_UNISSUED', '{}'::jsonb)`,
      [alpha.school.id, immutableLedgerReference]
    );
    const ledgerInsert = await pool.query(
      `INSERT INTO ledger_entries (
         school_id, school_owner_id, payment_reference, student_class, receipt_reference,
         item_name, quantity, unit_amount, amount, currency
       ) VALUES ($1, $2, $3, 'Primary 1', 'PILOT-RCP', 'Books', 1, 100, 100, 'NGN')
       RETURNING id`,
      [alpha.school.id, String(alpha.school.id), immutableLedgerReference]
    );
    await assert.rejects(pool.query("UPDATE ledger_entries SET amount = 999 WHERE id = $1", [ledgerInsert.rows[0].id]), /append-only/i);
    await assert.rejects(pool.query("DELETE FROM ledger_entries WHERE id = $1", [ledgerInsert.rows[0].id]), /append-only/i);
    await assert.rejects(pool.query("TRUNCATE ledger_entries"), /append-only|foreign key/i);

    // The same codes must work in two schools.
    for (const [host, session] of [[A, owner], [B, betaOwner]]) {
      assert.equal((await call(host, "POST", "/api/dashboard/subjects", { ...session, body: { name: "Maths", code: "MTH" } })).status, 201);
      assert.equal((await call(host, "POST", "/api/dashboard/students", { ...session, body: { admission_number: "001", first_name: "Ada", last_name: "Obi" } })).status, 201);
    }
    const student = (await call(A, "GET", "/api/dashboard/students", owner)).students[0];

    const classRow = await pool.query(
      "INSERT INTO classes (school_id, name, level) VALUES ($1, 'Constraint Class', 'Test') RETURNING id",
      [alpha.school.id]
    );
    const subjectRow = await pool.query(
      "INSERT INTO subjects (school_id, name, code) VALUES ($1, 'Constraint Subject', 'CON') RETURNING id",
      [alpha.school.id]
    );
    await pool.query(
      "INSERT INTO class_subjects (school_id, class_id, subject_id) VALUES ($1, $2, $3)",
      [alpha.school.id, classRow.rows[0].id, subjectRow.rows[0].id]
    );
    await assert.rejects(pool.query(
      "INSERT INTO class_subjects (school_id, class_id, subject_id) VALUES ($1, $2, $3)",
      [alpha.school.id, classRow.rows[0].id, subjectRow.rows[0].id]
    ), /duplicate key/i);
    await assert.rejects(pool.query(
      "INSERT INTO class_subjects (school_id, class_id, subject_id) VALUES ($1, $2, $3)",
      [alpha.school.id, classRow.rows[0].id, 999999999]
    ), /violates foreign key/i);
    assert.equal((await call(B, "PATCH", "/api/dashboard/students", {
      ...betaOwner,
      body: { id: student.id, first_name: "CrossTenant" },
    })).status, 404, "cross-tenant student patch is rejected");
    assert.equal((await call(B, "POST", `/api/students/${student.id}/photo`, {
      ...betaOwner,
      body: { passport_photo_url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB" },
    })).status, 404, "cross-tenant photo upload is rejected");
    assert.equal((await call(B, "GET", `/api/classes/${classRow.rows[0].id}/subjects`, betaOwner)).status, 404, "cross-tenant class subject lookup is rejected");

    const tokens = {};
    for (const role of ["owner", "admin", "bursar", "storekeeper", "teacher"]) {
      const made = await call(A, "POST", "/api/dashboard/staff", { ...owner, body: { staff_code: role, first_name: role, last_name: "Test", role } });
      assert.equal(made.status, 201, role);
      // Owner and admin passwords are set by the developer; the school sets everyone else's.
      const setter = ["owner", "admin"].includes(role)
        ? call(A, "POST", `/platform/schools/${alpha.school.id}/staff/${made.staff.id}/password`, { ...platform, body: { password: "password123" } })
        : call(A, "POST", `/api/dashboard/staff/${made.staff.id}/password`, { ...owner, body: { password: "password123" } });
      assert.equal((await setter).status, 200, role);
      const login = await call(A, "POST", "/api/auth/login", { body: { staff_code: role, password: "password123" } });
      assert.equal(login.status, 200, role);
      tokens[role] = { token: login.token, id: made.staff.id };
    }
    assert.equal((await call(B, "GET", "/api/dashboard/students", tokens.bursar)).status, 401, "session on another school");

    const status = async (role, method, route, body) => (await call(A, method, route, { token: tokens[role].token, body })).status;
    assert.equal(await status("teacher", "GET", "/api/dashboard/tickets"), 403);
    assert.equal(await status("teacher", "POST", "/api/dashboard/students", {}), 403);
    assert.equal(await status("teacher", "GET", "/api/dashboard/inventory-items"), 403);
    assert.equal(await status("bursar", "GET", "/api/dashboard/inventory-items"), 200);
    assert.equal(await status("bursar", "POST", "/api/dashboard/inventory-items", {}), 403);
    assert.equal(await status("storekeeper", "POST", "/api/dashboard/ledger", {}), 403);
    assert.equal(await status("bursar", "POST", "/api/dashboard/store-issuances", {}), 403);
    assert.equal(await status("bursar", "POST", `/api/dashboard/staff/${tokens.owner.id}/password`, { password: "hijacked123" }), 403);
    assert.equal(await status("admin", "POST", `/api/dashboard/staff/${tokens.owner.id}/password`, { password: "password123" }), 200, "an admin can reset an owner's password");
    // Resetting a password signs that person out, so the owner signs in again.
    tokens.owner.token = (await call(A, "POST", "/api/auth/login", { body: { staff_code: "owner", password: "password123" } })).token;
    assert.equal(await status("admin", "PATCH", "/api/dashboard/staff", { id: tokens.admin.id, role: "owner" }), 403);
    assert.equal(await status("admin", "PATCH", "/api/dashboard/staff", { id: tokens.owner.id, status: "inactive" }), 404);

    // Teachers: only the classes and subjects they are assigned; skills only for their own form class.
    {
      const post = (who, route, body) => call(A, "POST", route, { ...who, body });
      const get = (who, route) => call(A, "GET", route, who);
      const cls = async (name, level) => Number((await post(owner, "/api/dashboard/classes", { name, level })).class.id);
      const primary = await cls("Primary 3", "Primary");
      const ss1 = await cls("SS1 A", "Senior Secondary");
      const ss2 = await cls("SS2 B", "Senior Secondary");
      const sub = async (name, code) => (await post(owner, "/api/dashboard/subjects", { name, code })).subject.id;
      const english = await sub("English", "ENG");
      const physics = await sub("Physics", "PHY");
      const ses = (await post(owner, "/api/dashboard/sessions", { session_name: "2026/2027", term: "First", is_current: true })).session.id;
      const kid = async (adm, classId, guardian) => (await post(owner, "/api/dashboard/students", { admission_number: adm, first_name: adm, last_name: "Kid", current_class_id: classId, guardian_name: guardian })).student.id;
      const kPrimary = await kid("P3-1", primary, "Mrs Secret");
      const kSs1 = await kid("S1-1", ss1, "Mr Hidden");
      const kSs2 = await kid("S2-1", ss2, "Dr Private");

      const mkTeacher = async (code, classIds = []) => {
        const made = await post(owner, "/api/dashboard/staff", { staff_code: code, first_name: code, last_name: "Teach", role: "teacher", class_ids: classIds });
        await post(owner, `/api/dashboard/staff/${made.staff.id}/password`, { password: "password123" });
        const login = await call(A, "POST", "/api/auth/login", { body: { staff_code: code, password: "password123" } });
        return { id: made.staff.id, token: login.token };
      };
      const tForm = await mkTeacher("tform", [primary]);   // class teacher of Primary 3
      const tSub = await mkTeacher("tsub");     // teaches Physics in SS1 only, not a form teacher
      const tNone = await mkTeacher("tnone");   // no assignment yet
      const assign = (t, classId, subjectId) => post(owner, "/api/dashboard/teaching-assignments", { staff_id: t.id, class_id: classId, subject_id: subjectId });
      assert.equal((await assign(tForm, primary, null)).status, 409, "class assignment was added during staff creation");
      assert.equal((await assign(tSub, ss1, physics)).status, 201);
      assert.equal((await post({ token: tokens.bursar.token }, "/api/dashboard/teaching-assignments", { staff_id: tForm.id, class_id: primary, subject_id: null })).status, 403, "bursar cannot assign");
      assert.equal((await post({ token: tForm.token }, "/api/dashboard/teaching-assignments", { staff_id: tForm.id, class_id: ss1, subject_id: null })).status, 403, "teacher cannot assign themselves");
      assert.equal((await assign({ id: tokens.bursar.id }, primary, null)).status, 404, "only teachers can be assigned");

      const mine = (t) => ({ token: t.token });
      const subjectNames = async (t) => (await get(mine(t), "/api/dashboard/my-assignments")).assignments.map((a) => `${a.class_name}/${a.subject_name || "ALL"}`);
      assert.deepEqual(await subjectNames(tForm), ["Primary 3/ALL"]);
      assert.deepEqual(await subjectNames(tSub), ["SS1 A/Physics"]);
      assert.deepEqual(await subjectNames(tNone), []);

      // They only see their own classes and students, without guardian details.
      assert.deepEqual((await get(mine(tForm), "/api/dashboard/classes")).classes.map((c) => c.name), ["Primary 3"]);
      assert.deepEqual((await get(mine(tSub), "/api/dashboard/classes")).classes.map((c) => c.name), ["SS1 A"]);
      assert.equal((await get(mine(tNone), "/api/dashboard/classes")).classes.length, 0);
      const seen = (await get(mine(tForm), "/api/dashboard/students")).students;
      assert.deepEqual(seen.map((x) => x.admission_number), ["P3-1"]);
      assert.equal(seen[0].guardian_name, undefined);

      // The admin creates assessments and questions. Teachers only enter scores for them.
      const assessment = (classId, subjectId, title = "Test 1") => post(owner, "/api/dashboard/assessments", { class_id: classId, subject_id: subjectId, session_id: ses, created_by_staff_id: tokens.owner.id, title, type: "ca", max_score: 20 });
      const teacherTries = (t, classId, subjectId) => post({ token: t.token }, "/api/dashboard/assessments", { class_id: classId, subject_id: subjectId, session_id: ses, created_by_staff_id: t.id, title: "Mine", type: "ca", max_score: 20 });
      const formA = await assessment(primary, english);
      assert.equal(formA.status, 201);
      assert.equal((await assessment(primary, physics, "Sci")).status, 201);
      assert.equal((await assessment(ss1, english, "Eng")).status, 201);
      assert.equal((await teacherTries(tForm, primary, english)).status, 403, "a form teacher cannot create assessments");
      assert.equal((await teacherTries(tNone, primary, english)).status, 403, "unassigned teacher cannot create assessments");
      // The subject teacher handles only Physics in SS1.
      const phyA = await assessment(ss1, physics);
      assert.equal(phyA.status, 201);
      assert.equal((await post({ token: tSub.token }, "/api/dashboard/questions", { class_id: ss1, subject_id: physics, session_id: ses, assessment_type: "ca", question_text: "Q?", correct_answer: "A", created_by_staff_id: tSub.id })).status, 403, "teachers cannot write questions");

      // Scores: own assessments only, and they stay under the teacher's name.
      const score = (t, assessmentId, studentId, value) => post({ token: t.token }, "/api/dashboard/scores", { assessment_id: assessmentId, student_id: studentId, score: value, recorded_by_staff_id: 999999 });
      const defaultScale = await get(owner, "/api/dashboard/grading-scale");
      assert.equal(defaultScale.grading_scale.mode, "waec");
      assert.equal((await post({ token: tSub.token }, "/api/dashboard/grading-scale", { mode: "waec" })).status, 403);
      const customScale = await post(owner, "/api/dashboard/grading-scale", {
        mode: "custom",
        bands: [
          { minimum_percentage: 80, grade: "H", comment: "High achievement" },
          { minimum_percentage: 0, grade: "L", comment: "Keep practising" },
        ],
      });
      assert.equal(customScale.status, 200);
      assert.equal((await post(owner, "/api/dashboard/grading-scale", {
        mode: "custom",
        bands: [{ minimum_percentage: 80, grade: "H", comment: "High achievement" }],
      })).status, 400);
      const ownerEnglish = (await post(owner, "/api/dashboard/assessments", { class_id: ss1, subject_id: english, session_id: ses, created_by_staff_id: tokens.owner.id, title: "Owner eng", type: "ca", max_score: 20 })).assessment;
      const savedScore = await score(tSub, phyA.assessment.id, kSs1, 15);
      assert.equal(savedScore.status, 200);
      assert.equal(savedScore.score.grade, "L");
      assert.equal(savedScore.score.remark, "Keep practising");
      assert.equal((await score(tSub, ownerEnglish.id, kSs1, 10)).status, 403, "assessment of a subject they do not teach");
      assert.equal((await score(tForm, formA.assessment.id, kPrimary, 18)).status, 200);
      assert.equal((await score(tForm, phyA.assessment.id, kSs1, 5)).status, 403, "another teacher's class");
      assert.equal((await get(mine(tSub), "/api/dashboard/scores")).scores.length, 1);
      const gradeOverride = await score(tSub, phyA.assessment.id, kSs1, 16);
      assert.equal(gradeOverride.score.grade, "H");
      assert.equal(gradeOverride.score.remark, "High achievement");
      assert.equal((await get(mine(tForm), "/api/dashboard/scores")).scores[0].recorded_by_staff_id, String(tForm.id));
      assert.deepEqual((await get(mine(tSub), "/api/dashboard/assessments")).assessments.map((a) => a.title), ["Test 1"]);
      assert.equal((await get(mine(tSub), "/api/dashboard/assessments")).assessments.length, 1);
      assert.equal((await get(mine(tNone), "/api/dashboard/assessments")).assessments.length, 0);
      assert.ok((await get(owner, "/api/dashboard/assessments")).assessments.length >= 4, "owner sees everything");
      assert.equal((await get(mine(tForm), `/api/dashboard/students/${kPrimary}/results`)).status, 200);
      assert.equal((await get(mine(tSub), `/api/dashboard/students/${kSs1}/results`)).status, 403, "results are for the form teacher");

      // Skills and conduct: class teachers only, for students in their own class.
      const skills = { student_id: kPrimary, session_id: ses, ratings: { psychomotor: { Handwriting: 4 }, punctuality: { Punctuality: 5 }, physical_health: { "Physical fitness": 3 } }, strengths: "Great at drawing" };
      assert.equal((await post(mine(tForm), "/api/dashboard/skills", skills)).status, 200);
      const back = await get(mine(tForm), `/api/dashboard/skills?student_id=${kPrimary}&session_id=${ses}`);
      assert.equal(back.ratings.length, 3);
      assert.equal(back.strengths, "Great at drawing");
      assert.equal((await post(mine(tForm), "/api/dashboard/skills", { ...skills, ratings: { psychomotor: { Handwriting: 2 } } })).status, 200);
      assert.equal((await get(mine(tForm), `/api/dashboard/skills?student_id=${kPrimary}&session_id=${ses}`)).ratings.find((r) => r.trait === "Handwriting").rating, 2, "updates in place");
      assert.equal((await post(mine(tForm), "/api/dashboard/skills", { ...skills, ratings: { psychomotor: { Handwriting: 9 } } })).status, 400);
      assert.equal((await post(mine(tForm), "/api/dashboard/skills", { ...skills, ratings: { psychomotor: { Juggling: 3 } } })).status, 400);
      assert.equal((await post(mine(tSub), "/api/dashboard/skills", { ...skills, student_id: kSs1 })).status, 403, "subject teacher is not the form teacher");
      assert.equal((await post(mine(tForm), "/api/dashboard/skills", { ...skills, student_id: kSs1 })).status, 403, "other class");
      assert.equal((await post({ token: tokens.bursar.token }, "/api/dashboard/skills", skills)).status, 403);
      assert.equal((await post(owner, "/api/dashboard/skills", { ...skills, student_id: kSs2 })).status, 200, "owner can record for any class");

      // Removing an assignment takes the access away at once; another school's data is untouched.
      const list = (await get(owner, "/api/dashboard/teaching-assignments")).assignments;
      const phyAssign = list.find((a) => String(a.staff_id) === String(tSub.id));
      assert.equal((await call(A, "DELETE", `/api/dashboard/teaching-assignments/${phyAssign.id}`, { token: tSub.token })).status, 403);
      assert.equal((await call(B, "DELETE", `/api/dashboard/teaching-assignments/${phyAssign.id}`, { ...betaOwner })).status, 404);
      assert.equal((await call(A, "DELETE", `/api/dashboard/teaching-assignments/${phyAssign.id}`, owner)).status, 200);
      assert.equal((await teacherTries(tSub, ss1, physics)).status, 403);
    }

    // Each school's own sign-in page: public display settings only, editable by owner and admin.
    {
      const pageOf = (host) => call(host, "GET", "/api/school-page", {});
      const before = await pageOf(A);
      assert.equal(before.status, 200);
      assert.equal(before.name, "Alpha");
      assert.equal(before.primary_color, "#d4af37", "default colour");
      assert.equal(
        (await call("127.0.0.1", "GET", "/api/school-page", { headers: { "x-school-slug": "alpha" } })).name,
        "Alpha",
        "path-based school links resolve branding from their explicit slug"
      );
      const saved = await call(A, "POST", "/api/dashboard/sign-in-page", { ...owner, body: { title: "Alpha Portal", tagline: "Welcome, parents and staff", logo_url: "https://alpha.example.org/logo.png", primary_color: "#00aa55", background_color: "#101820", footer_note: "Call the bursar on 0800 000" } });
      assert.equal(saved.status, 200);
      assert.equal(saved.settings.primary_color, "#00aa55");
      const after = await pageOf(A);
      assert.equal(after.title, "Alpha Portal");
      assert.equal(after.logo_url, "https://alpha.example.org/logo.png");
      assert.deepEqual(Object.keys(after).filter((k) => k !== "status").sort(), ["background_color", "font_family", "footer_note", "logo_url", "name", "primary_color", "slug", "tagline", "text_color", "title"], "nothing secret is shared");
      const other = await pageOf(B);
      assert.equal(other.name, "Beta");
      assert.equal(other.title, "", "another school's page is untouched");
      assert.equal(other.primary_color, "#d4af37");
      assert.equal((await pageOf("nowhere.edu.test")).status, 404, "unknown school address");
      assert.equal((await call(A, "GET", "/api/dashboard/sign-in-page", owner)).settings.title, "Alpha Portal");

      const bad = (body) => call(A, "POST", "/api/dashboard/sign-in-page", { ...owner, body: { title: "", ...body } });
      assert.equal((await bad({ logo_url: "javascript:alert(1)" })).status, 400, "javascript logo");
      assert.equal((await bad({ logo_url: "http://plain.example.org/logo.png" })).status, 400, "plain http logo");
      assert.equal((await bad({ primary_color: "red" })).status, 400, "colour name");
      assert.equal((await bad({ background_color: "#12345" })).status, 400, "short colour");
      assert.equal((await bad({ title: "x".repeat(81) })).status, 400, "long title");
      assert.equal((await bad({ admin_api_key_hash: "x" })).status, 400, "unknown setting");
      assert.equal((await bad({ primary_color: "#112233" })).status, 200, "valid colour accepted");
      assert.equal((await call(A, "POST", "/api/dashboard/sign-in-page", { token: tokens.teacher.token, body: { title: "Hacked" } })).status, 403, "teacher cannot edit");
      assert.equal((await call(A, "POST", "/api/dashboard/sign-in-page", { token: tokens.bursar.token, body: { title: "Hacked" } })).status, 403, "bursar cannot edit");
      assert.equal((await pageOf(A)).title, "", "failed edits changed nothing");
      assert.equal((await call(A, "POST", "/api/dashboard/sign-in-page", { token: tokens.admin.token, body: { title: "Alpha Portal" } })).status, 200, "admin can edit");
    }

    // Public home and signed-in portal branding are school-specific and editable by owners/admins.
    {
      const publicHome = () => call("127.0.0.1", "GET", "/api/school-home", { headers: { "x-school-slug": alphaSlug } });
      const initialHome = await publicHome();
      assert.equal(initialHome.name, "Alpha");
      assert.equal(initialHome.intro_text, "");
      const home = await call(A, "POST", "/api/dashboard/home-page", {
        ...owner,
        body: {
          title: "Welcome to Alpha",
          tagline: "Learning together",
          intro_text: "Families: school opens at 8am.",
          font_family: "georgia",
          primary_color: "#123456",
          background_color: "#f0f0f0",
          text_color: "#111111",
        },
      });
      assert.equal(home.status, 200);
      assert.equal((await publicHome()).intro_text, "Families: school opens at 8am.");
      assert.equal((await call(A, "GET", "/api/dashboard/home-page", owner)).settings.font_family, "georgia");

      const portal = await call(A, "POST", "/api/dashboard/portal-page", {
        ...owner,
        body: { title: "Alpha School Portal", tagline: "Your school dashboard", font_family: "verdana" },
      });
      assert.equal(portal.status, 200);
      assert.equal((await call(A, "GET", "/api/dashboard/portal-page", owner)).settings.title, "Alpha School Portal");
      assert.equal((await call(A, "POST", "/api/dashboard/home-page", { token: tokens.teacher.token, body: { title: "Hacked" } })).status, 403);
      assert.equal((await call(A, "POST", "/api/dashboard/portal-page", { token: tokens.bursar.token, body: { title: "Hacked" } })).status, 403);
      assert.equal((await call(B, "GET", "/api/school-home", {})).title, "");
      assert.equal((await call(A, "GET", "/school/beta/home", {})).status, 200);
    }

    // Path links: /school/<slug> names the school. Credentials are still checked against that school only.
    {
      assert.equal((await call(A, "GET", `/school/${betaSlug}`, {})).status, 200, "beta's sign-in page");
      assert.equal((await call(A, "GET", `/school/${betaSlug}/home`, {})).status, 200, "beta's public home page");
      assert.equal((await call(A, "GET", "/school/Not_Valid", {})).status, 404, "bad slug");
      const bOwner = await call(B, "POST", "/api/dashboard/staff", { ...betaOwner, body: { staff_code: "BOWN", first_name: "Bea", last_name: "Owner", role: "owner" } });
      assert.equal(bOwner.status, 201);
      assert.equal((await call(B, "POST", `/platform/schools/${beta.school.id}/staff/${bOwner.staff.id}/password`, { key: "platform-key", body: { password: "Beta-Pass-1" } })).status, 200, "the developer sets an owner's password");
      const viaPath = await call(A, "POST", "/api/auth/login", { headers: { "x-school-slug": betaSlug }, body: { staff_code: "BOWN", password: "Beta-Pass-1" } });
      assert.equal(viaPath.status, 200, "beta's owner signs in on beta's path");
      assert.equal(viaPath.actor.role, "owner");
      assert.equal((await call(A, "GET", "/api/dashboard/students", { headers: { "x-school-slug": betaSlug }, token: viaPath.token })).status, 200);
      assert.equal((await call(A, "GET", "/api/dashboard/students", { token: viaPath.token })).status, 401, "without the path, the session is alpha's and is refused");
      assert.equal((await call(A, "POST", "/api/auth/login", { headers: { "x-school-slug": betaSlug }, body: { staff_code: "owner", password: "password123" } })).status, 401, "alpha's staff cannot sign in to beta");
      assert.equal((await call(A, "POST", "/api/auth/login", { headers: { "x-school-slug": "nowhere" }, body: { staff_code: "BOWN", password: "Beta-Pass-1" } })).status, 404, "unknown school");
    }

    // Sign-in by key: developer, school owner, and the separation between them.
    const dev = await call(A, "POST", "/api/auth/platform-key-login", { body: { key: "platform-key" } });
    assert.equal(dev.status, 200);
    assert.equal(dev.area, "platform");
    assert.equal((await call(A, "GET", "/platform/schools", { token: dev.token })).status, 200);
    assert.equal((await call(A, "GET", "/platform/me", { token: dev.token })).status, 200);
    assert.equal((await call(A, "GET", "/api/dashboard/students", { token: dev.token })).status, 403, "developer session is not a school session");
    const ownerKey = { token: tokens.owner.token };
    assert.equal((await call(A, "GET", "/api/dashboard/students", { token: ownerKey.token })).status, 200);
    assert.equal((await call(B, "GET", "/api/dashboard/students", { token: ownerKey.token })).status, 401, "owner session on another school");
    assert.equal((await call(A, "GET", "/platform/schools", { token: ownerKey.token })).status, 401, "school session is not a developer session");
    assert.equal((await call(A, "GET", "/platform/schools", { token: tokens.bursar.token })).status, 401, "staff session is not a developer session");
    assert.equal((await call(A, "POST", "/api/auth/logout", { token: dev.token })).status, 200);
    assert.equal((await call(A, "GET", "/platform/schools", { token: dev.token })).status, 401);

    const bursar = { token: tokens.bursar.token };
    const line = (quantity, unit_amount) => ({ payment_reference: paymentRef, student_id: student.id, items: [{ item_name: "Uniform", quantity, unit_amount }] });
    assert.equal((await call(A, "POST", "/api/dashboard/ledger", { ...bursar, body: line(3, 50) })).status, 409, "over the payment");
    const race = await Promise.all([1, 2].map(() => call(A, "POST", "/api/dashboard/ledger", { ...bursar, body: line(2, 40) })));
    assert.deepEqual(race.map((r) => r.status).sort(), [201, 409], `money cannot be allocated twice: ${JSON.stringify(race)}`);
    const entry = (await call(A, "GET", "/api/dashboard/ledger", bursar)).entries[0];
    const store = { token: tokens.storekeeper.token };
    const issue = (quantity) => call(A, "POST", "/api/dashboard/store-issuances", { ...store, body: { ledger_entry_id: Number(entry.id), quantity } });
    assert.equal((await issue(1)).status, 201);
    assert.equal((await issue(2)).status, 409);
    assert.equal((await call(B, "POST", "/api/dashboard/store-issuances", { ...betaOwner, body: { ledger_entry_id: Number(entry.id), quantity: 1 } })).status, 404);

    const inventoryItem = await call(A, "POST", "/api/dashboard/inventory-items", {
      ...owner, body: { name: "Uniform", unit_price: 5, opening_quantity: 1 },
    });
    assert.equal(inventoryItem.status, 201);
    assert.equal((await call(A, "POST", "/api/dashboard/inventory-items", {
      ...tokens.admin, body: { name: "Notebook", unit_price: 2.5, opening_quantity: 0 },
    })).status, 201, "admins can add inventory items");
    assert.equal((await call(A, "POST", "/api/dashboard/inventory-items", {
      ...owner, body: { name: "uniform", unit_price: 5, opening_quantity: 1 },
    })).status, 409, "duplicate names are rejected case-insensitively");
    assert.deepEqual((await call(B, "GET", "/api/dashboard/inventory-items", { ...betaOwner })).items, [], "inventory is school-scoped");

    const catalogLine = {
      payment_reference: paymentRef,
      student_id: student.id,
      items: [{ inventory_item_id: inventoryItem.item.id, quantity: 4, unit_amount: 999 }],
    };
    assert.equal((await call(A, "POST", "/api/dashboard/ledger", { ...bursar, body: catalogLine })).status, 201);
    let inventory = (await call(A, "GET", "/api/dashboard/inventory-items", { ...owner })).items;
    assert.equal(Number(inventory.find((item) => Number(item.id) === Number(inventoryItem.item.id)).quantity_on_hand), 1, "purchase allocation does not deduct stock before handover");
    const catalogEntry = (await call(A, "GET", "/api/dashboard/ledger", bursar)).entries
      .find((item) => Number(item.inventory_item_id) === Number(inventoryItem.item.id));
    assert.ok(catalogEntry);
    assert.equal(Number(catalogEntry.unit_amount), 5, "the catalog price overrides a client-supplied price");
    const studentRecords = await call(A, "GET", `/api/dashboard/students/${student.id}`, owner);
    assert.ok(studentRecords.ledger_entries.some((item) => item.id === catalogEntry.id), "catalog purchase is recorded on the student profile");

    const issueCatalog = (quantity) => call(A, "POST", "/api/dashboard/store-issuances", {
      ...store, body: { ledger_entry_id: Number(catalogEntry.id), quantity },
    });
    assert.equal((await issueCatalog(1)).status, 201);
    assert.equal((await issueCatalog(1)).status, 409, "handover cannot reduce inventory below zero");
    assert.equal((await call(A, "POST", `/api/dashboard/inventory-items/${inventoryItem.item.id}/restock`, {
      ...owner, body: { quantity: 3 },
    })).status, 201);
    assert.equal((await issueCatalog(2)).status, 201);
    inventory = (await call(A, "GET", "/api/dashboard/inventory-items", { ...owner })).items;
    assert.equal(Number(inventory.find((item) => Number(item.id) === Number(inventoryItem.item.id)).quantity_on_hand), 1);
    const updatedStudentRecords = await call(A, "GET", `/api/dashboard/students/${student.id}`, owner);
    assert.equal(
      updatedStudentRecords.store_issuances.filter((item) => Number(item.ledger_entry_id) === Number(catalogEntry.id))
        .reduce((sum, item) => sum + Number(item.issued_quantity), 0),
      3,
      "store handovers are recorded on the student profile"
    );

    // Developer creates a school with an owner whose password the developer chooses.
    const gammaSlug = `gamma-${suffix}`;
    const G = `${gammaSlug}.edu.test`;
    const weak = await call(G, "POST", "/platform/schools", { ...platform, body: { slug: gammaSlug, name: "Gamma", owner: { first_name: "Ife", last_name: "Ade", password: "short" } } });
    assert.equal(weak.status, 400, "short password refused");
    const missing = await call(G, "POST", "/platform/schools", { ...platform, body: { slug: gammaSlug, name: "Gamma", owner: { first_name: "Ife", last_name: "Ade" } } });
    assert.equal(missing.status, 400, "owner password required");
    const gamma = await call(G, "POST", "/platform/schools", { ...platform, body: { slug: gammaSlug, name: "Gamma", owner: { first_name: "Ife", last_name: "Ade", password: "Owner-Pass-1" } } });
    assert.equal(gamma.status, 201);
    assert.equal(gamma.owner_login.role, "owner");
    assert.equal(gamma.owner_login.password, undefined, "the developer's own password is never sent back");
    assert.equal((await call(G, "POST", "/api/auth/login", { body: { staff_code: gamma.owner_login.staff_code, password: "Owner-Pass-1" } })).status, 200, "owner signs in with the chosen password");
    const wrong = await call(G, "POST", "/api/auth/login", { body: { staff_code: gamma.owner_login.staff_code, password: "wrong" } });
    assert.equal(wrong.status, 401);
    assert.match(wrong.error, /own sign-in address/, "the error points at the school address");
    assert.equal((await call("gamma2.edu.test", "POST", "/platform/schools", { ...platform, body: { slug: "gamma2", name: "G2", owner: { first_name: "", last_name: "X", password: "Owner-Pass-1" } } })).status, 400, "owner needs a name");
    const stored = await pool.query("SELECT password_hash FROM staff WHERE school_id = $1", [gamma.school.id]);
    assert.ok(stored.rows.every((r) => r.password_hash.startsWith("scrypt$") && !r.password_hash.includes("Owner-Pass-1")), "password is stored scrambled");

    const staffUrl = `/platform/schools/${gamma.school.id}/staff`;
    assert.equal((await call(G, "POST", staffUrl, { ...platform, body: { first_name: "Bayo", last_name: "Tella", role: "teacher" } })).status, 400, "password required for new staff");
    const added = await call(G, "POST", staffUrl, { ...platform, body: { first_name: "Bayo", last_name: "Tella", role: "teacher", password: "Teach-Pass-1" } });
    assert.equal(added.status, 201);
    assert.equal(added.login.staff_code, "TCH01");
    assert.equal(added.login.password, undefined);
    assert.equal((await call(G, "POST", "/api/auth/login", { body: { staff_code: "TCH01", password: "Teach-Pass-1" } })).status, 200, "chosen password works");
    assert.equal((await call(G, "POST", "/api/auth/login", { body: { staff_code: "tch01", password: " Teach-Pass-1" } })).status, 401, "passwords are exact");
    assert.equal((await call(G, "POST", staffUrl, { ...platform, body: { first_name: "Dup", last_name: "Code", role: "bursar", staff_code: "tch01", password: "Bursar-Pass-1" } })).status, 409, "code already used");
    assert.equal((await call(G, "POST", staffUrl, { ...platform, body: { first_name: "X", last_name: "Y", role: "janitor", password: "Janitor-Pass-1" } })).status, 400);
    // A school owner adds staff with their own password; the developer can still reset any password.
    const ownerSession = (await call(G, "POST", "/api/auth/login", { body: { staff_code: gamma.owner_login.staff_code, password: "Owner-Pass-1" } })).token;
    assert.equal((await call(G, "POST", "/api/dashboard/staff", { token: ownerSession, body: { staff_code: "B1", first_name: "B1", last_name: "Staff", role: "bursar" } })).status, 201);
    assert.equal((await call(G, "POST", "/api/dashboard/staff/999999/password", { token: ownerSession, body: { password: "Ignored-1" } })).status, 404);
    assert.equal((await call(G, "POST", "/platform/schools/" + gamma.school.id + "/staff-logins", { ...platform, body: {} })).status, 404, "generated bulk logins are gone");
    // Reset: old password and old sessions stop working.
    const reset = await call(G, "POST", `${staffUrl}/${added.login.id}/password`, { ...platform, body: { password: "Teach-Pass-2" } });
    assert.equal(reset.status, 200);
    assert.equal((await call(G, "POST", "/api/auth/login", { body: { staff_code: "TCH01", password: "Teach-Pass-1" } })).status, 401, "old password");
    assert.equal((await call(G, "POST", "/api/auth/login", { body: { staff_code: "TCH01", password: "Teach-Pass-2" } })).status, 200, "new password");
    assert.equal((await call(G, "POST", `${staffUrl}/${added.login.id}/password`, { ...platform, body: { password: "short" } })).status, 400, "reset needs a valid password");
    assert.equal((await call(G, "POST", `${staffUrl}/999999/password`, { ...platform, body: { password: "Teach-Pass-3" } })).status, 404);
    // Nobody inside a school can reach the developer tools.
    assert.equal((await call(G, "GET", staffUrl, { token: ownerSession })).status, 401);
    assert.equal((await call(G, "POST", "/platform/schools", { token: ownerSession, body: { slug: "sneaky", name: "S" } })).status, 401);

    for (const route of ["/api/dashboard/tickets", "/api/dashboard/overview", "/api/dashboard/reconciliation", "/api/dashboard/deliveries"]) {
      assert.equal((await call(A, "GET", route, owner)).status, 200, route);
    }
    assert.equal((await call(A, "GET", "/api/dashboard/overview", { token: tokens.bursar.token })).status, 403, "bursar cannot view reports");
    assert.equal((await call(A, "GET", "/api/dashboard/reconciliation?format=csv", { token: tokens.teacher.token })).status, 403, "teacher cannot export reports");
    assert.equal((await call(A, "POST", `/api/tickets/${paymentRef}/issue`, store)).status, 200);
    assert.equal((await call(A, "POST", "/api/auth/logout", bursar)).status, 200);
    assert.equal((await call(A, "GET", "/api/dashboard/ledger", bursar)).status, 401);
    for (let i = 0; i < 5; i += 1) await call(A, "POST", "/api/auth/login", { body: { staff_code: "teacher", password: "nope" } });
    assert.equal((await call(A, "POST", "/api/auth/login", { body: { staff_code: "teacher", password: "password123" } })).status, 429);
  } finally {
    server.close();
    server.closeAllConnections();
    await pool.end();
  }
});
