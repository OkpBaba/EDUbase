// Ledger (what each payment was for) and store issuance (what has been handed over). Both are append-only.
const MONEY_LIMIT = 1e11;

// Returns the value as a whole number of 1/scale units, or null if it has more precision or is out of range.
function units(value, scale, { allowZero = false } = {}) {
  const n = Number(value);
  if (value === "" || value === null || value === undefined || !Number.isFinite(n)) return null;
  const scaled = Math.round(n * scale);
  if (Math.abs(n * scale - scaled) > 1e-6 || scaled < (allowZero ? 0 : 1) || n > MONEY_LIMIT) return null;
  return scaled;
}

const isId = (value) => Number.isSafeInteger(Number(value)) && Number(value) > 0;

function registerLedgerRoutes(app, { pool }) {
  const fail = (res, err) => {
    console.error("Ledger request failed", { code: err.code || "unknown" });
    return res.status(500).json({ error: "Ledger request failed" });
  };

  async function inTransaction(work) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query(result.status < 400 ? "COMMIT" : "ROLLBACK");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  app.get("/api/dashboard/ledger", async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT le.id, le.payment_reference, le.student_id, le.student_class, le.item_name, le.quantity,
                le.unit_amount, le.amount, le.currency, le.created_at,
                s.admission_number, s.first_name, s.last_name,
                COALESCE((SELECT SUM(si.issued_quantity) FROM store_issuances si
                          WHERE si.ledger_entry_id = le.id AND si.school_id = le.school_id), 0) AS issued_quantity
         FROM ledger_entries le
         LEFT JOIN students s ON s.id = le.student_id AND s.school_id = le.school_id
         WHERE le.school_id = $1 ORDER BY le.id DESC LIMIT 200`,
        [req.schoolId]
      );
      res.json({ entries: rows });
    } catch (err) { fail(res, err); }
  });

  app.post("/api/dashboard/ledger", async (req, res) => {
    const reference = String(req.body?.payment_reference || "").trim();
    const studentId = req.body?.student_id;
    const items = (Array.isArray(req.body?.items) ? req.body.items : []).map((item) => ({
      name: String(item?.item_name || "").trim(),
      qty: units(item?.quantity, 1000),
      unit: units(item?.unit_amount, 100, { allowZero: true }),
    }));
    if (!reference || !isId(studentId) || !items.length || items.length > 50 ||
        items.some((i) => !i.name || i.qty === null || i.unit === null)) {
      return res.status(400).json({ error: "Choose a payment and a student, and give each item a name, quantity and price" });
    }
    for (const item of items) item.kobo = Math.round((item.qty * item.unit) / 1000);

    try {
      const result = await inTransaction(async (db) => {
        // Row lock so two people cannot allocate the same money at once.
        const ticket = (await db.query(
          "SELECT id, amount_paid, currency FROM payment_tickets WHERE payment_reference = $1 AND school_id = $2 FOR UPDATE",
          [reference, req.schoolId])).rows[0];
        if (!ticket) return { status: 404, body: { error: "Payment not found" } };
        const student = (await db.query(
          `SELECT c.name, c.level, c.section FROM students s
           LEFT JOIN classes c ON c.id = s.current_class_id AND c.school_id = s.school_id
           WHERE s.id = $1 AND s.school_id = $2`, [studentId, req.schoolId])).rows[0];
        if (!student) return { status: 404, body: { error: "Student not found" } };
        const used = (await db.query(
          "SELECT COALESCE(SUM(amount), 0) AS total FROM ledger_entries WHERE payment_reference = $1 AND school_id = $2",
          [reference, req.schoolId])).rows[0].total;
        const remaining = Math.round(Number(ticket.amount_paid) * 100) - Math.round(Number(used) * 100);
        const wanted = items.reduce((sum, i) => sum + i.kobo, 0);
        if (wanted > remaining) {
          return { status: 409, body: { error: `Items come to more than what is left on this payment (${(remaining / 100).toFixed(2)})` } };
        }
        const studentClass = [student.level, student.name, student.section].filter(Boolean).join(" ") || "Unassigned";
        const entries = [];
        for (const item of items) {
          entries.push((await db.query(
            `INSERT INTO ledger_entries (school_owner_id, school_id, payment_reference, student_class, receipt_reference,
               item_name, quantity, unit_amount, amount, currency, student_id, recorded_by_staff_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id, item_name, amount`,
            [String(req.schoolId), req.schoolId, reference, studentClass, `RCT-${ticket.id}`, item.name,
             item.qty / 1000, item.unit / 100, item.kobo / 100, ticket.currency, studentId, req.actor.staffId])).rows[0]);
        }
        return { status: 201, body: { entries, remaining: (remaining - wanted) / 100 } };
      });
      res.status(result.status).json(result.body);
    } catch (err) { fail(res, err); }
  });

  app.post("/api/dashboard/store-issuances", async (req, res) => {
    const entryId = req.body?.ledger_entry_id;
    const qty = units(req.body?.quantity, 1000);
    if (!isId(entryId) || qty === null) return res.status(400).json({ error: "A ledger item and quantity are required" });
    try {
      const { rows } = await pool.query(
        `INSERT INTO store_issuances (school_owner_id, school_id, ledger_entry_id, item_name, issued_quantity,
           issued_by, student_id, recorded_by_staff_id)
         SELECT le.school_owner_id, le.school_id, le.id, le.item_name, $3, $4, le.student_id, $5
         FROM ledger_entries le WHERE le.id = $1 AND le.school_id = $2
         RETURNING id, item_name, issued_quantity`,
        [entryId, req.schoolId, qty / 1000, req.actor.name, req.actor.staffId]
      );
      if (!rows.length) return res.status(404).json({ error: "Ledger item not found" });
      res.status(201).json({ issuance: rows[0] });
    } catch (err) {
      if (err.code === "P0001") return res.status(409).json({ error: "That is more than the quantity still owed" });
      fail(res, err);
    }
  });
}

module.exports = { registerLedgerRoutes };
