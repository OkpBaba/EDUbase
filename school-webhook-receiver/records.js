// Business records: receipts, invoices and expenses entered at the front desk, and the books they feed.
// Independent of the payment webhook. Entries are append-only; a mistake is corrected with a reversal.
const LATE_AFTER = "24 hours";
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;
const SCHOOL_TIMEZONE = process.env.SCHOOL_TIMEZONE || "Africa/Lagos";
const MONEY_LIMIT = 1e11;
const DOC_TYPES = new Set(["receipt", "invoice", "expense"]);
const SALE_TYPES = ["receipt", "invoice"];
const PAYMENT_METHODS = new Set(["cash", "bank_transfer", "pos", "cheque", "other"]);
const MAX_LINES = 50;

const isId = (value) => Number.isSafeInteger(Number(value)) && Number(value) > 0;

// A text field, trimmed, or null if empty or too long.
function text(value, max) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && trimmed.length <= max ? trimmed : null;
}

// A positive decimal string with at most `scale` places, or null. Returned as text so nothing is rounded in JavaScript.
function decimal(value, scale, { allowZero = false } = {}) {
  const raw = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : "";
  if (!new RegExp(`^\\d{1,11}(\\.\\d{1,${scale}})?$`).test(raw)) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n > MONEY_LIMIT || (!allowZero && n <= 0)) return null;
  return raw;
}

function registerRecordsRoutes(app, { pool }) {
  const base = "/api/dashboard/records";
  const fail = (res, err) => {
    console.error("Records request failed", { code: err.code || "unknown" });
    return res.status(500).json({ error: "Records request failed" });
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

  async function currentTerm(db, schoolId) {
    const { rows } = await db.query(
      `SELECT id, session_name, term FROM academic_sessions
       WHERE school_id = $1 AND is_current = TRUE ORDER BY id DESC LIMIT 1`,
      [schoolId]
    );
    return rows[0] || null;
  }

  // Next number for this school and document type. The UPDATE takes a row lock held until the transaction ends,
  // and a rolled-back entry gives its number back, so numbers stay gapless.
  async function nextNumber(db, schoolId, docType) {
    await db.query(
      `INSERT INTO records_number_sequences (school_id, doc_type, last_number) VALUES ($1, $2, 0)
       ON CONFLICT (school_id, doc_type) DO NOTHING`,
      [schoolId, docType]
    );
    const { rows } = await db.query(
      `UPDATE records_number_sequences SET last_number = last_number + 1
       WHERE school_id = $1 AND doc_type = $2 RETURNING last_number`,
      [schoolId, docType]
    );
    return Number(rows[0].last_number);
  }

  async function audit(db, req, action, entityType, entityId, after) {
    await db.query(
      `INSERT INTO edubase_audit_log (school_id, actor_staff_id, action, entity_type, entity_id, after_json)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [req.schoolId, req.actor.staffId, action, entityType, String(entityId), JSON.stringify(after)]
    );
  }

  // Validates the item and variation ids sent with lines. A variation must belong to the item it is sent with.
  async function checkItems(db, schoolId, lines) {
    const itemIds = [...new Set(lines.map((l) => l.inventory_item_id).filter(Boolean))];
    if (itemIds.length) {
      const { rows } = await db.query(
        `SELECT id FROM inventory_items WHERE school_id = $1 AND id = ANY($2::bigint[])`, [schoolId, itemIds]
      );
      if (rows.length !== itemIds.length) return "One of the catalog items was not found";
    }
    for (const line of lines) {
      if (!line.inventory_item_variation_id) continue;
      if (!line.inventory_item_id) return "A size or colour needs its catalog item";
      const { rows } = await db.query(
        `SELECT id FROM inventory_item_variations
         WHERE school_id = $1 AND id = $2 AND inventory_item_id = $3`,
        [schoolId, line.inventory_item_variation_id, line.inventory_item_id]
      );
      if (!rows.length) return "A size or colour does not belong to its catalog item";
    }
    return null;
  }

  // ---- Entry ----

  app.get(`${base}/terms`, async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT id, session_name, term, is_current FROM academic_sessions
         WHERE school_id = $1 ORDER BY is_current DESC, created_at DESC`,
        [req.schoolId]
      );
      return res.json({ terms: rows });
    } catch (err) { return fail(res, err); }
  });

  // Catalog for the entry screen and stock screens: items with their sizes and colours.
  app.get(`${base}/items`, async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT i.id, i.name, i.unit_price::text AS unit_price, i.status,
           COALESCE((SELECT json_agg(json_build_object('id', v.id, 'variation_type', v.variation_type,
                       'variation_value', v.variation_value) ORDER BY v.variation_value)
                     FROM inventory_item_variations v
                     WHERE v.school_id = i.school_id AND v.inventory_item_id = i.id), '[]'::json) AS variations
         FROM inventory_items i WHERE i.school_id = $1 ORDER BY i.name, i.id`,
        [req.schoolId]
      );
      return res.json({ items: rows });
    } catch (err) { return fail(res, err); }
  });

  // Receipts, invoices and expenses. Entered in the current term; late entries are accepted and flagged.
  app.post(`${base}/documents`, async (req, res) => {
    const body = req.body;
    const allowed = new Set(["doc_type", "paid_at", "party_name", "payment_method", "financial_institution",
      "category", "notes", "amount", "lines"]);
    if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((k) => !allowed.has(k))) {
      return res.status(400).json({ error: "Invalid record fields" });
    }
    const docType = body.doc_type;
    if (!DOC_TYPES.has(docType)) return res.status(400).json({ error: "Record type must be receipt, invoice or expense" });

    const paidAt = new Date(body.paid_at);
    if (typeof body.paid_at !== "string" || Number.isNaN(paidAt.getTime())) {
      return res.status(400).json({ error: "Enter the date and time of payment" });
    }
    if (paidAt.getTime() > Date.now() + FUTURE_TOLERANCE_MS) {
      return res.status(400).json({ error: "The payment time cannot be in the future" });
    }
    const partyName = text(body.party_name, 160);
    const institution = text(body.financial_institution, 120);
    if (!partyName) return res.status(400).json({ error: docType === "expense" ? "Enter who was paid" : "Enter who paid" });
    if (!PAYMENT_METHODS.has(body.payment_method)) return res.status(400).json({ error: "Choose how payment was made" });
    if (!institution) return res.status(400).json({ error: "Enter the financial institution involved" });
    if (body.notes !== undefined && body.notes !== null && body.notes !== "" && (!text(body.notes, 500))) {
      return res.status(400).json({ error: "Notes are too long" });
    }
    const notes = text(body.notes, 500);

    let category = null;
    let lines = [];
    let total = null;
    if (docType === "expense") {
      if (body.lines !== undefined) return res.status(400).json({ error: "Expenses have an amount, not lines" });
      category = text(body.category, 80);
      if (!category) return res.status(400).json({ error: "Choose what the expense was for" });
      total = decimal(body.amount, 2);
      if (total === null) return res.status(400).json({ error: "Enter a valid amount" });
    } else {
      if (body.category !== undefined) return res.status(400).json({ error: "Only expenses have a category" });
      if (!Array.isArray(body.lines) || body.lines.length < 1 || body.lines.length > MAX_LINES) {
        return res.status(400).json({ error: `Add between 1 and ${MAX_LINES} lines` });
      }
      for (const raw of body.lines) {
        const line = raw && typeof raw === "object" ? raw : {};
        const description = text(line.description, 200);
        const quantity = decimal(line.quantity, 3);
        const unitPrice = decimal(line.unit_price, 2, { allowZero: true });
        const itemId = line.inventory_item_id === undefined || line.inventory_item_id === null ? null : line.inventory_item_id;
        const variationId = line.inventory_item_variation_id === undefined || line.inventory_item_variation_id === null
          ? null : line.inventory_item_variation_id;
        if (!description || quantity === null || unitPrice === null) {
          return res.status(400).json({ error: "Each line needs a description, quantity and unit price" });
        }
        if ((itemId !== null && !isId(itemId)) || (variationId !== null && !isId(variationId))) {
          return res.status(400).json({ error: "Invalid catalog item" });
        }
        lines.push({ description, quantity, unit_price: unitPrice,
          inventory_item_id: itemId === null ? null : Number(itemId),
          inventory_item_variation_id: variationId === null ? null : Number(variationId) });
      }
    }

    try {
      const result = await inTransaction(async (db) => {
        const term = await currentTerm(db, req.schoolId);
        if (!term) return { status: 409, body: { error: "No current term is set. Ask the admin to set one first." } };

        if (docType !== "expense") {
          const problem = await checkItems(db, req.schoolId, lines);
          if (problem) return { status: 400, body: { error: problem } };
          const totals = await db.query(
            `SELECT ROUND(SUM(ROUND(q::numeric * u::numeric, 2)), 2)::text AS total
             FROM unnest($1::text[], $2::text[]) AS t(q, u)`,
            [lines.map((l) => l.quantity), lines.map((l) => l.unit_price)]
          );
          total = totals.rows[0].total;
          if (!total || Number(total) <= 0) return { status: 400, body: { error: "The total must be more than zero" } };
        }

        const docNumber = await nextNumber(db, req.schoolId, docType);
        const { rows } = await db.query(
          `INSERT INTO records_documents
             (school_id, doc_type, doc_number, term_id, paid_at, entered_at, late, entered_by_staff_id,
              entered_by_name, party_name, category, payment_method, financial_institution, total, notes)
           VALUES ($1, $2, $3, $4, $5, NOW(), (NOW() - $5::timestamptz) > INTERVAL '${LATE_AFTER}',
                   $6, $7, $8, $9, $10, $11, $12, $13)
           RETURNING id, doc_type, doc_number, term_id, paid_at, entered_at, late, party_name, total::text AS total,
                     payment_method, financial_institution, category, notes`,
          [req.schoolId, docType, docNumber, term.id, paidAt.toISOString(), req.actor.staffId, req.actor.name,
            partyName, category, body.payment_method, institution, total, notes]
        );
        const doc = rows[0];

        for (let i = 0; i < lines.length; i += 1) {
          const l = lines[i];
          await db.query(
            `INSERT INTO records_document_lines
               (school_id, document_id, line_no, inventory_item_id, inventory_item_variation_id, description,
                quantity, unit_price, amount)
             VALUES ($1, $2, $3, $4, $5, $6, $7::numeric, $8::numeric, ROUND($7::numeric * $8::numeric, 2))`,
            [req.schoolId, doc.id, i + 1, l.inventory_item_id, l.inventory_item_variation_id, l.description,
              l.quantity, l.unit_price]
          );
          // Sales move stock out of the shop. A stock line is only for catalog items.
          if (l.inventory_item_id) {
            await db.query(
              `INSERT INTO records_stock_entries
                 (school_id, inventory_item_id, inventory_item_variation_id, direction, reason, quantity,
                  document_id, recorded_by_staff_id, recorded_by_name)
               VALUES ($1, $2, $3, 'out', 'sale', $4::numeric, $5, $6, $7)`,
              [req.schoolId, l.inventory_item_id, l.inventory_item_variation_id, l.quantity, doc.id,
                req.actor.staffId, req.actor.name]
            );
          }
        }

        await audit(db, req, "record_entered", "records_document", doc.id, { ...doc, lines: lines.length });
        return { status: 201, body: { document: doc, late: doc.late } };
      });
      return res.status(result.status).json(result.body);
    } catch (err) { return fail(res, err); }
  });

  // What the signed-in person entered today (Lagos day), and their totals. Receptionists and secretaries see only this.
  app.get(`${base}/my-day`, async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT d.id, d.doc_type, d.doc_number, d.party_name, d.total::text AS total, d.payment_method,
                d.financial_institution, d.late, d.paid_at, d.entered_at,
                EXISTS (SELECT 1 FROM records_reversals r WHERE r.document_id = d.id) AS reversed
         FROM records_documents d
         WHERE d.school_id = $1 AND d.entered_by_staff_id = $2
           AND d.entered_at >= (date_trunc('day', NOW() AT TIME ZONE $3) AT TIME ZONE $3)
         ORDER BY d.entered_at DESC`,
        [req.schoolId, req.actor.staffId, SCHOOL_TIMEZONE]
      );
      const totals = await pool.query(
        `SELECT
           COALESCE(SUM(d.total) FILTER (WHERE d.doc_type IN ('receipt', 'invoice')), 0)::text AS money_in,
           COALESCE(SUM(d.total) FILTER (WHERE d.doc_type = 'expense'), 0)::text AS money_out,
           COUNT(*)::int AS entries
         FROM records_documents d
         WHERE d.school_id = $1 AND d.entered_by_staff_id = $2
           AND d.entered_at >= (date_trunc('day', NOW() AT TIME ZONE $3) AT TIME ZONE $3)`,
        [req.schoolId, req.actor.staffId, SCHOOL_TIMEZONE]
      );
      return res.json({ entries: rows, totals: totals.rows[0] });
    } catch (err) { return fail(res, err); }
  });

  // ---- Books and review (owner, admin, bursar) ----

  app.get(`${base}/documents`, async (req, res) => {
    try {
      let termId = req.query.term_id;
      if (termId === undefined) {
        const term = await currentTerm(pool, req.schoolId);
        if (!term) return res.status(409).json({ error: "No current term is set" });
        termId = term.id;
      }
      if (!isId(termId)) return res.status(400).json({ error: "Invalid term" });
      const { rows } = await pool.query(
        `SELECT d.id, d.doc_type, d.doc_number, d.party_name, d.category, d.total::text AS total,
                d.payment_method, d.financial_institution, d.late, d.paid_at, d.entered_at,
                d.entered_by_name, EXISTS (SELECT 1 FROM records_reversals r WHERE r.document_id = d.id) AS reversed
         FROM records_documents d
         WHERE d.school_id = $1 AND d.term_id = $2
         ORDER BY d.doc_type, d.doc_number
         LIMIT 1000`,
        [req.schoolId, termId]
      );
      return res.json({ documents: rows });
    } catch (err) { return fail(res, err); }
  });

  app.get(`${base}/documents/:id`, async (req, res) => {
    if (!isId(req.params.id)) return res.status(400).json({ error: "Invalid record" });
    try {
      const doc = await pool.query(
        `SELECT d.id, d.doc_type, d.doc_number, d.term_id, d.paid_at, d.entered_at, d.late, d.entered_by_name,
                d.party_name, d.category, d.payment_method, d.financial_institution, d.notes,
                d.total::text AS total, r.reason AS reversal_reason, r.reversed_by_name, r.reversed_at
         FROM records_documents d
         LEFT JOIN records_reversals r ON r.document_id = d.id
         WHERE d.school_id = $1 AND d.id = $2`,
        [req.schoolId, req.params.id]
      );
      if (!doc.rows.length) return res.status(404).json({ error: "Record not found" });
      const lines = await pool.query(
        `SELECT line_no, description, quantity::text AS quantity, unit_price::text AS unit_price,
                amount::text AS amount, inventory_item_id, inventory_item_variation_id
         FROM records_document_lines WHERE school_id = $1 AND document_id = $2 ORDER BY line_no`,
        [req.schoolId, req.params.id]
      );
      return res.json({ document: doc.rows[0], lines: lines.rows });
    } catch (err) { return fail(res, err); }
  });

  // Entries that were logged more than 24 hours after payment. Shown to the owner and admin for review.
  app.get(`${base}/flags`, async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT d.id, d.doc_type, d.doc_number, d.party_name, d.total::text AS total, d.paid_at, d.entered_at,
                d.late, d.entered_by_name, d.term_id,
                EXISTS (SELECT 1 FROM records_reversals r WHERE r.document_id = d.id) AS reversed
         FROM records_documents d
         WHERE d.school_id = $1 AND d.late
         ORDER BY d.entered_at DESC
         LIMIT 500`,
        [req.schoolId]
      );
      return res.json({ flagged: rows });
    } catch (err) { return fail(res, err); }
  });

  // Corrections are reversing entries. A reversed sale returns its items to stock.
  app.post(`${base}/documents/:id/reversals`, async (req, res) => {
    if (!isId(req.params.id)) return res.status(400).json({ error: "Invalid record" });
    const reason = text(req.body?.reason, 500);
    if (!reason) return res.status(400).json({ error: "Give a reason for the reversal" });
    try {
      const result = await inTransaction(async (db) => {
        const found = await db.query(
          `SELECT id, doc_type FROM records_documents WHERE school_id = $1 AND id = $2`, [req.schoolId, req.params.id]
        );
        if (!found.rows.length) return { status: 404, body: { error: "Record not found" } };
        const existing = await db.query(`SELECT 1 FROM records_reversals WHERE document_id = $1`, [req.params.id]);
        if (existing.rows.length) return { status: 409, body: { error: "This record has already been reversed" } };
        await db.query(
          `INSERT INTO records_reversals (school_id, document_id, reason, reversed_by_staff_id, reversed_by_name)
           VALUES ($1, $2, $3, $4, $5)`,
          [req.schoolId, req.params.id, reason, req.actor.staffId, req.actor.name]
        );
        if (SALE_TYPES.includes(found.rows[0].doc_type)) {
          await db.query(
            `INSERT INTO records_stock_entries
               (school_id, inventory_item_id, inventory_item_variation_id, direction, reason, quantity,
                document_id, recorded_by_staff_id, recorded_by_name)
             SELECT school_id, inventory_item_id, inventory_item_variation_id, 'in', 'sale_reversal', quantity,
                    document_id, $3, $4
             FROM records_document_lines
             WHERE school_id = $1 AND document_id = $2 AND inventory_item_id IS NOT NULL`,
            [req.schoolId, req.params.id, req.actor.staffId, req.actor.name]
          );
        }
        await audit(db, req, "record_reversed", "records_document", req.params.id, { reason });
        return { status: 201, body: { reversed: true } };
      });
      return res.status(result.status).json(result.body);
    } catch (err) {
      if (err.code === "23505") return res.status(409).json({ error: "This record has already been reversed" });
      return fail(res, err);
    }
  });

  // Totals for a term. Money in and out are counted by the term they were entered in, and reversals are deducted.
  app.get(`${base}/summary`, async (req, res) => {
    try {
      let termId = req.query.term_id;
      if (termId === undefined) {
        const term = await currentTerm(pool, req.schoolId);
        if (!term) return res.status(409).json({ error: "No current term is set" });
        termId = term.id;
      }
      if (!isId(termId)) return res.status(400).json({ error: "Invalid term" });
      const scope = [req.schoolId, termId];

      const totals = await pool.query(
        `SELECT
           (COALESCE(SUM(d.total) FILTER (WHERE d.doc_type IN ('receipt', 'invoice')), 0)
            - COALESCE(SUM(d.total) FILTER (WHERE d.doc_type IN ('receipt', 'invoice') AND r.id IS NOT NULL), 0))::text AS money_in,
           (COALESCE(SUM(d.total) FILTER (WHERE d.doc_type = 'expense'), 0)
            - COALESCE(SUM(d.total) FILTER (WHERE d.doc_type = 'expense' AND r.id IS NOT NULL), 0))::text AS money_out,
           COUNT(*) FILTER (WHERE d.late)::int AS late_entries
         FROM records_documents d
         LEFT JOIN records_reversals r ON r.document_id = d.id
         WHERE d.school_id = $1 AND d.term_id = $2`,
        scope
      );

      const byMethod = await pool.query(
        `SELECT d.doc_type, d.payment_method, d.financial_institution, COUNT(*)::int AS count,
           (SUM(d.total) - COALESCE(SUM(d.total) FILTER (WHERE r.id IS NOT NULL), 0))::text AS net
         FROM records_documents d
         LEFT JOIN records_reversals r ON r.document_id = d.id
         WHERE d.school_id = $1 AND d.term_id = $2
         GROUP BY d.doc_type, d.payment_method, d.financial_institution
         ORDER BY d.doc_type, d.payment_method, d.financial_institution`,
        scope
      );

      // Sales book: what left the shop, by item and size or colour.
      const salesBook = await pool.query(
        `SELECT COALESCE(i.name, l.description) AS item, v.variation_value,
           SUM(CASE WHEN r.id IS NULL THEN l.quantity ELSE 0 END)::text AS quantity_sold,
           SUM(CASE WHEN r.id IS NULL THEN l.amount ELSE 0 END)::text AS amount
         FROM records_document_lines l
         JOIN records_documents d ON d.school_id = l.school_id AND d.id = l.document_id
         LEFT JOIN records_reversals r ON r.document_id = d.id
         LEFT JOIN inventory_items i ON i.school_id = l.school_id AND i.id = l.inventory_item_id
         LEFT JOIN inventory_item_variations v ON v.school_id = l.school_id AND v.id = l.inventory_item_variation_id
         WHERE d.school_id = $1 AND d.term_id = $2 AND d.doc_type IN ('receipt', 'invoice')
         GROUP BY 1, 2
         ORDER BY 1, 2`,
        scope
      );

      // Expense book: how much went out, and to whom, by category.
      const expenseBook = await pool.query(
        `SELECT d.category, d.party_name, COUNT(*)::int AS count,
           (SUM(d.total) - COALESCE(SUM(d.total) FILTER (WHERE r.id IS NOT NULL), 0))::text AS net
         FROM records_documents d
         LEFT JOIN records_reversals r ON r.document_id = d.id
         WHERE d.school_id = $1 AND d.term_id = $2 AND d.doc_type = 'expense'
         GROUP BY d.category, d.party_name
         ORDER BY d.category, d.party_name`,
        scope
      );

      return res.json({
        term_id: Number(termId),
        totals: totals.rows[0],
        by_method: byMethod.rows,
        sales_book: salesBook.rows,
        expense_book: expenseBook.rows,
      });
    } catch (err) { return fail(res, err); }
  });

  // ---- Stock (storekeeper and bursar) ----

  // Stock on hand is the running sum of the stock entries. It is never shown below zero: a late entry can sell
  // items before their stock was recorded, and that shortfall is shown separately as "sold before stock was recorded".
  app.get(`${base}/stock`, async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT e.inventory_item_id, i.name AS item_name, e.inventory_item_variation_id,
           v.variation_type, v.variation_value,
           GREATEST(SUM(CASE WHEN e.direction = 'in' THEN e.quantity ELSE -e.quantity END), 0)::text AS quantity_on_hand,
           ABS(LEAST(SUM(CASE WHEN e.direction = 'in' THEN e.quantity ELSE -e.quantity END), 0))::text AS sold_before_stock
         FROM records_stock_entries e
         JOIN inventory_items i ON i.school_id = e.school_id AND i.id = e.inventory_item_id
         LEFT JOIN inventory_item_variations v ON v.school_id = e.school_id AND v.id = e.inventory_item_variation_id
         WHERE e.school_id = $1
         GROUP BY e.inventory_item_id, i.name, e.inventory_item_variation_id, v.variation_type, v.variation_value
         ORDER BY i.name, v.variation_value NULLS FIRST`,
        [req.schoolId]
      );
      return res.json({ stock: rows });
    } catch (err) { return fail(res, err); }
  });

  app.post(`${base}/stock-in`, async (req, res) => {
    const itemId = req.body?.inventory_item_id;
    const variationId = req.body?.inventory_item_variation_id ?? null;
    const quantity = decimal(req.body?.quantity, 3);
    if (!isId(itemId) || (variationId !== null && !isId(variationId)) || quantity === null) {
      return res.status(400).json({ error: "Choose an item and enter a quantity" });
    }
    try {
      const result = await inTransaction(async (db) => {
        const problem = await checkItems(db, req.schoolId, [{ inventory_item_id: Number(itemId),
          inventory_item_variation_id: variationId === null ? null : Number(variationId) }]);
        if (problem) return { status: 400, body: { error: problem } };
        const { rows } = await db.query(
          `INSERT INTO records_stock_entries
             (school_id, inventory_item_id, inventory_item_variation_id, direction, reason, quantity,
              recorded_by_staff_id, recorded_by_name)
           VALUES ($1, $2, $3, 'in', 'stock_in', $4::numeric, $5, $6)
           RETURNING id, quantity::text AS quantity`,
          [req.schoolId, itemId, variationId, quantity, req.actor.staffId, req.actor.name]
        );
        await audit(db, req, "stock_received", "records_stock_entry", rows[0].id, { quantity });
        return { status: 201, body: { entry: rows[0] } };
      });
      return res.status(result.status).json(result.body);
    } catch (err) { return fail(res, err); }
  });

  // A physical count. Any difference from the books is recorded as an adjustment, and the count itself is kept.
  app.post(`${base}/stock-counts`, async (req, res) => {
    const itemId = req.body?.inventory_item_id;
    const variationId = req.body?.inventory_item_variation_id ?? null;
    const counted = decimal(req.body?.counted_quantity, 3, { allowZero: true });
    if (!isId(itemId) || (variationId !== null && !isId(variationId)) || counted === null) {
      return res.status(400).json({ error: "Choose an item and enter the counted quantity" });
    }
    try {
      const result = await inTransaction(async (db) => {
        const problem = await checkItems(db, req.schoolId, [{ inventory_item_id: Number(itemId),
          inventory_item_variation_id: variationId === null ? null : Number(variationId) }]);
        if (problem) return { status: 400, body: { error: problem } };
        const system = await db.query(
          `SELECT COALESCE(SUM(CASE WHEN direction = 'in' THEN quantity ELSE -quantity END), 0)::text AS q
           FROM records_stock_entries
           WHERE school_id = $1 AND inventory_item_id = $2
             AND inventory_item_variation_id IS NOT DISTINCT FROM $3`,
          [req.schoolId, itemId, variationId]
        );
        const count = await db.query(
          `INSERT INTO records_stock_counts
             (school_id, inventory_item_id, inventory_item_variation_id, system_quantity, counted_quantity,
              difference, counted_by_staff_id, counted_by_name)
           VALUES ($1, $2, $3, $4::numeric, $5::numeric, ($5::numeric - $4::numeric), $6, $7)
           RETURNING id, system_quantity::text AS system_quantity, counted_quantity::text AS counted_quantity,
                     difference::text AS difference`,
          [req.schoolId, itemId, variationId, system.rows[0].q, counted, req.actor.staffId, req.actor.name]
        );
        const row = count.rows[0];
        const diff = Number(row.difference);
        if (diff !== 0) {
          await db.query(
            `INSERT INTO records_stock_entries
               (school_id, inventory_item_id, inventory_item_variation_id, direction, reason, quantity,
                stock_count_id, recorded_by_staff_id, recorded_by_name)
             VALUES ($1, $2, $3, $4, 'count_adjustment', ABS($5::numeric), $6, $7, $8)`,
            [req.schoolId, itemId, variationId, diff > 0 ? "in" : "out", row.difference, row.id,
              req.actor.staffId, req.actor.name]
          );
        }
        await audit(db, req, "stock_counted", "records_stock_count", row.id, row);
        return { status: 201, body: { count: row } };
      });
      return res.status(result.status).json(result.body);
    } catch (err) { return fail(res, err); }
  });
}

module.exports = { registerRecordsRoutes, decimal, text };
