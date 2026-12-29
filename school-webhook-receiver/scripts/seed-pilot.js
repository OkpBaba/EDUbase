const { Pool } = require("pg");
const { hashPassword } = require("../auth");
const { sslFor } = require("../db-ssl");

const allowProduction = process.argv.includes("--allow-production");
if (process.env.NODE_ENV === "production" && !allowProduction) {
  console.error("Refusing to seed production. Use --allow-production only when explicitly intended.");
  process.exit(1);
}
if (!process.env.DATABASE_URL) {
  console.error("Missing DATABASE_URL");
  process.exit(1);
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: sslFor(process.env.DATABASE_URL) });
const slug = "pilot-demo";
const demoPassword = "Pilot-Demo-1";

async function upsertSchool(client) {
  const { rows } = await client.query(
    `INSERT INTO schools (slug, name, webhook_secret, home_page, portal_page, sign_in_page)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb)
     ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name,
       home_page = EXCLUDED.home_page, portal_page = EXCLUDED.portal_page,
       sign_in_page = EXCLUDED.sign_in_page, updated_at = NOW()
     RETURNING id`,
    [
      slug,
      "EDUBASE Pilot School",
      "pilot-demo-webhook-secret",
      JSON.stringify({
        title: "EDUBASE Pilot School",
        tagline: "Learning, care and accountability",
        motto: "Excellence Through Service",
        address: "1 Pilot Avenue, Lagos",
        contact: "0800-EDUBASE",
        logo_url: "https://placehold.co/160x160/png",
        accent_color: "#d4af37",
        principal_name: "Dr. Ada Pilot",
        next_term_resumption_date: "2027-01-11",
      }),
      JSON.stringify({ title: "EDUBASE Pilot Portal", tagline: "School operations" }),
      JSON.stringify({ title: "EDUBASE Pilot Sign In", tagline: "Welcome to EDUBASE Pilot" }),
    ]
  );
  return rows[0].id;
}

async function seed() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const schoolId = await upsertSchool(client);
    const staffSeed = [
      ["PILOTOWN", "owner"], ["PILOTADM", "admin"], ["PILOTBUR", "bursar"],
      ["PILOTSTORE", "storekeeper"], ["PILOTTEACH", "teacher"],
    ];
    const staffIds = {};
    for (const [code, role] of staffSeed) {
      const passwordHash = await hashPassword(demoPassword);
      const { rows } = await client.query(
        `INSERT INTO staff (school_id, staff_code, first_name, last_name, role, email, phone, status, password_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8)
         ON CONFLICT (school_id, staff_code) DO UPDATE SET role = EXCLUDED.role,
           password_hash = EXCLUDED.password_hash, status = 'active', updated_at = NOW()
         RETURNING id`,
        [schoolId, code, "Pilot", role[0].toUpperCase() + role.slice(1), role,
          `${code.toLowerCase()}@pilot.example`, "08000000000", passwordHash]
      );
      staffIds[role] = rows[0].id;
    }

    const classes = [];
    for (const value of [
      ["Primary 3", "Primary", "A"],
      ["JSS 1", "Junior Secondary", "A"],
      ["SS 1", "Senior Secondary", "A"],
    ]) {
      const { rows } = await client.query(
        `INSERT INTO classes (school_id, name, level, section)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [schoolId, ...value]
      );
      const existing = rows[0] || (await client.query(
        "SELECT id FROM classes WHERE school_id = $1 AND name = $2 AND level = $3 AND section = $4",
        [schoolId, ...value]
      )).rows[0];
      classes.push(existing);
    }

    const subjects = [];
    for (const [name, code] of [["Mathematics", "MTH"], ["English Language", "ENG"], ["Basic Science", "BSC"]]) {
      const { rows } = await client.query(
        `INSERT INTO subjects (school_id, name, code)
         VALUES ($1, $2, $3)
         ON CONFLICT (school_id, code) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`,
        [schoolId, name, code]
      );
      subjects.push(rows[0].id);
      for (const schoolClass of classes) {
        await client.query(
          `INSERT INTO class_subjects (school_id, class_id, subject_id)
           VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
          [schoolId, schoolClass.id, rows[0].id]
        );
      }
    }

    const session = await client.query(
      `INSERT INTO academic_sessions (school_id, session_name, term, is_current)
       VALUES ($1, '2026/2027', 'First Term', TRUE)
       ON CONFLICT DO NOTHING
       RETURNING id`,
      [schoolId]
    );
    const sessionId = session.rows[0]?.id || (await client.query(
      "SELECT id FROM academic_sessions WHERE school_id = $1 AND session_name = '2026/2027' AND term = 'First Term'",
      [schoolId]
    )).rows[0].id;

    const students = [];
    for (let i = 1; i <= 8; i += 1) {
      const schoolClass = classes[(i - 1) % classes.length];
      const { rows } = await client.query(
        `INSERT INTO students (
           school_id, admission_number, first_name, last_name, current_class_id, guardian_name,
           guardian_phone, sex, date_of_birth, religion, house_address, blood_group, genotype,
           medical_conditions, emergency_contact_name, emergency_contact_phone
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         ON CONFLICT (school_id, admission_number) DO UPDATE SET first_name = EXCLUDED.first_name,
           last_name = EXCLUDED.last_name, current_class_id = EXCLUDED.current_class_id
         RETURNING id`,
        [
          schoolId, `PILOT-${String(i).padStart(3, "0")}`, `Student${i}`, "Pilot",
          schoolClass.id, `Guardian ${i}`, "08001234567", i % 2 ? "Female" : "Male",
          "2012-01-15", "Christian", "1 Pilot House", "O+", "AA",
          i === 3 ? "Mild asthma" : null, `Guardian ${i}`, "08007654321",
        ]
      );
      students.push(rows[0].id);
    }

    for (const studentId of students) {
      for (const subjectId of subjects) {
        await client.query(
          `INSERT INTO subject_enrolments (school_id, session_id, class_id, subject_id, student_id)
           SELECT $1, $2, s.current_class_id, $3, s.id
           FROM students s WHERE s.id = $4 AND s.school_id = $1
           ON CONFLICT DO NOTHING`,
          [schoolId, sessionId, subjectId, studentId]
        );
      }
    }

    for (const studentId of students) {
      const student = (await client.query(
        "SELECT current_class_id FROM students WHERE id = $1 AND school_id = $2",
        [studentId, schoolId]
      )).rows[0];
      for (const subjectId of subjects) {
        await client.query(
          `INSERT INTO subject_results (
             school_id, session_id, class_id, subject_id, student_id,
             ca1, ca2, exam, total, grade, comment, recorded_by_staff_id
           ) VALUES ($1, $2, $3, $4, $5, 15, 16, 52, 83, 'B2', 'Good progress', $6)
           ON CONFLICT (school_id, session_id, class_id, subject_id, student_id)
           DO UPDATE SET ca1 = EXCLUDED.ca1, ca2 = EXCLUDED.ca2, exam = EXCLUDED.exam,
             total = EXCLUDED.total, grade = EXCLUDED.grade, comment = EXCLUDED.comment,
             recorded_by_staff_id = EXCLUDED.recorded_by_staff_id, updated_at = NOW()`,
          [schoolId, sessionId, student.current_class_id, subjectId, studentId, staffIds.teacher]
        );
      }
    }

    for (const [name, price] of [["School Uniform", 12500], ["Textbook Pack", 8500]]) {
      await client.query(
        `INSERT INTO inventory_items (school_id, name, unit_price)
         VALUES ($1, $2, $3)
         ON CONFLICT (school_id, lower(name)) DO UPDATE SET unit_price = EXCLUDED.unit_price`,
        [schoolId, name, price]
      );
    }

    const ticketReferences = ["PILOT-PAY-001", "PILOT-PAY-002", "PILOT-PAY-003"];
    for (let i = 0; i < ticketReferences.length; i += 1) {
      await client.query(
        `INSERT INTO payment_tickets (
           school_id, payment_reference, amount_paid, currency, payer_name, status, raw_payload
         ) VALUES ($1, $2, $3, 'NGN', $4, 'PAID_UNISSUED', $5::jsonb)
         ON CONFLICT (payment_reference) DO NOTHING`,
        [schoolId, ticketReferences[i], [12500, 8500, 21000][i],
          `Pilot Payer ${i + 1}`, JSON.stringify({ pilot: true })]
      );
    }

    await client.query(
      `INSERT INTO ledger_entries (
         school_id, school_owner_id, payment_reference, student_class, receipt_reference,
         item_name, quantity, unit_amount, amount, currency
       )
       SELECT $1, $2, $3, 'Primary 3', $4, 'School Uniform', 1, 12500, 12500, 'NGN'
       WHERE NOT EXISTS (
         SELECT 1 FROM ledger_entries WHERE school_id = $1 AND payment_reference = $3
       )`,
      [schoolId, String(schoolId), ticketReferences[0], "PILOT-RCP-001"]
    );

    await client.query("COMMIT");
    console.log("Pilot school seeded.");
    console.log(`School: ${slug} (${schoolId})`);
    console.log(`Staff codes: ${staffSeed.map(([code]) => code).join(", ")}`);
    console.log(`Password for all staff: ${demoPassword}`);
    console.log("");
    console.log("Pilot Smoke-Test Checklist:");
    console.log("1. Owner: sign in, edit school branding, create/reset a staff member, and open reports.");
    console.log("2. Admin: assign/remove/copy class subjects, edit student/staff biodata, and upload photos.");
    console.log("3. Bursar: record/view payments, ledger allocations, and reports; confirm no admin-only controls.");
    console.log("4. Storekeeper: view payments and issue inventory while stock is reduced correctly.");
    console.log("5. Teacher: sign in, enter CA1/CA2/exam scores, view the broadsheet, and print one report.");
    console.log("6. Student portal: open a student's profile/report and verify photo, biodata, attendance, and inherited subjects.");
    console.log("7. Cross-tenant: sign in to another school and verify all demo IDs return 404/403.");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

seed().then(() => pool.end()).catch(async (err) => {
  console.error("Pilot seed failed:", err.message);
  await pool.end();
  process.exit(1);
});
