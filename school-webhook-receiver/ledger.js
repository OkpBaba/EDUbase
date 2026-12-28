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

  app.get("/api/dashboard/inventory-items", async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT i.id, i.name, i.unit_price,
                COALESCE(SUM(CASE WHEN m.movement_type = 'received' THEN m.quantity ELSE -m.quantity END), 0) AS quantity_on_hand
         FROM inventory_items i
         LEFT JOIN inventory_stock_movements m
           ON m.inventory_item_id = i.id AND m.school_id = i.school_id
         WHERE i.school_id = $1
         GROUP BY i.id
         ORDER BY i.name, i.id`,
        [req.schoolId]
      );
      return res.json({ items: rows });
    } catch (err) { return fail(res, err); }
  });

  app.post("/api/dashboard/inventory-items", async (req, res) => {
    const allowedFields = new Set(["name", "unit_price", "opening_quantity"]);
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body) ||
        Object.keys(req.body).some((field) => !allowedFields.has(field))) {
      return res.status(400).json({ error: "Invalid inventory item fields" });
    }
    const name = String(req.body?.name || "").trim();
    const unitPrice = units(req.body?.unit_price, 100, { allowZero: true });
    const openingQuantity = units(req.body?.opening_quantity, 1000, { allowZero: true });
    if (!name || name.length > 120 || unitPrice === null || openingQuantity === null) {
      return res.status(400).json({ error: "Item name, valid unit price, and opening quantity are required" });
    }

    try {
      const result = await inTransaction(async (db) => {
        const { rows } = await db.query(
          "INSERT INTO inventory_items (school_id, name, unit_price) VALUES ($1, $2, $3) RETURNING id, name, unit_price",
          [req.schoolId, name, unitPrice / 100]
        );
        const item = rows[0];
        if (openingQuantity > 0) {
          await db.query(
            `INSERT INTO inventory_stock_movements
              (school_id, inventory_item_id, movement_type, quantity, recorded_by_staff_id)
             VALUES ($1, $2, 'received', $3, $4)`,
            [req.schoolId, item.id, openingQuantity / 1000, req.actor.staffId]
          );
        }
        return { status: 201, body: { item, quantity_on_hand: openingQuantity / 1000 } };
      });
      return res.status(result.status).json(result.body);
    } catch (err) {
      if (err.code === "23505") return res.status(409).json({ error: "An inventory item with that name already exists" });
      return fail(res, err);
    }
  });

  app.post("/api/dashboard/inventory-items/:id/restock", async (req, res) => {
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body) ||
        Object.keys(req.body).some((field) => field !== "quantity")) {
      return res.status(400).json({ error: "Invalid restock fields" });
    }
    const itemId = req.params.id;
    const quantity = units(req.body?.quantity, 1000);
    if (!isId(itemId) || quantity === null) {
      return res.status(400).json({ error: "A valid inventory item and restock quantity are required" });
    }
    try {
      const result = await inTransaction(async (db) => {
        const item = (await db.query(
          "SELECT id FROM inventory_items WHERE id = $1 AND school_id = $2 FOR UPDATE",
          [itemId, req.schoolId]
        )).rows[0];
        if (!item) return { status: 404, body: { error: "Inventory item not found" } };
        await db.query(
          `INSERT INTO inventory_stock_movements
            (school_id, inventory_item_id, movement_type, quantity, recorded_by_staff_id)
           VALUES ($1, $2, 'received', $3, $4)`,
          [req.schoolId, item.id, quantity / 1000, req.actor.staffId]
        );
        return { status: 201, body: { item_id: item.id, quantity_added: quantity / 1000 } };
      });
      return res.status(result.status).json(result.body);
    } catch (err) { return fail(res, err); }
  });

  app.get("/api/dashboard/ledger", async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT le.id, le.payment_reference, le.student_id, le.inventory_item_id, le.student_class, le.item_name, le.quantity,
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
      inventoryItemId: item?.inventory_item_id == null || item.inventory_item_id === ""
        ? null
        : isId(item.inventory_item_id) ? Number(item.inventory_item_id) : NaN,
    }));
    if (!reference || !isId(studentId) || !items.length || items.length > 50 ||
        items.some((i) => i.qty === null || (i.inventoryItemId === null && (!i.name || i.unit === null)) || Number.isNaN(i.inventoryItemId))) {
      return res.status(400).json({ error: "Choose a payment and a student, and give each item a name, quantity and price" });
    }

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
           const inventoryIds = [...new Set(items.filter((item) => item.inventoryItemId !== null).map((item) => item.inventoryItemId))];
           const inventoryRows = inventoryIds.length
             ? (await db.query(
               "SELECT id, name, unit_price FROM inventory_items WHERE school_id = $1 AND id = ANY($2::bigint[]) FOR SHARE",
               [req.schoolId, inventoryIds]
             )).rows
             : [];
           if (inventoryRows.length !== inventoryIds.length) {
             return { status: 404, body: { error: "One or more inventory items were not found" } };
           }
           const inventoryById = new Map(inventoryRows.map((item) => [String(item.id), item]));
           for (const item of items) {
             if (item.inventoryItemId !== null) {
               const inventoryItem = inventoryById.get(String(item.inventoryItemId));
               item.name = inventoryItem.name;
               item.unit = units(inventoryItem.unit_price, 100, { allowZero: true });
             }
             item.kobo = Math.round((item.qty * item.unit) / 1000);
           }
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
               item_name, quantity, unit_amount, amount, currency, student_id, recorded_by_staff_id, inventory_item_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
             RETURNING id, item_name, amount, inventory_item_id`,
            [String(req.schoolId), req.schoolId, reference, studentClass, `RCT-${ticket.id}`, item.name,
             item.qty / 1000, item.unit / 100, item.kobo / 100, ticket.currency, studentId, req.actor.staffId,
             item.inventoryItemId])).rows[0]);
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
      const result = await inTransaction(async (db) => {
        const entry = (await db.query(
          `SELECT id, inventory_item_id, student_id
           FROM ledger_entries WHERE id = $1 AND school_id = $2`,
          [entryId, req.schoolId]
        )).rows[0];
        if (!entry) return { status: 404, body: { error: "Ledger item not found" } };

        if (entry.inventory_item_id !== null) {
          const inventoryItem = (await db.query(
            "SELECT id FROM inventory_items WHERE id = $1 AND school_id = $2 FOR UPDATE",
            [entry.inventory_item_id, req.schoolId]
          )).rows[0];
          if (!inventoryItem) return { status: 404, body: { error: "Inventory item not found" } };
          const stock = (await db.query(
            `SELECT COALESCE(SUM(CASE WHEN movement_type = 'received' THEN quantity ELSE -quantity END), 0) AS quantity_on_hand
             FROM inventory_stock_movements WHERE school_id = $1 AND inventory_item_id = $2`,
            [req.schoolId, inventoryItem.id]
          )).rows[0].quantity_on_hand;
          const stockUnits = units(stock, 1000, { allowZero: true });
          if (stockUnits === null) throw new Error("Inventory stock quantity is invalid");
          if (stockUnits < qty) {
            return { status: 409, body: { error: `Not enough stock available (${stock} remaining)` } };
          }
        }

        const issuance = (await db.query(
          `INSERT INTO store_issuances (school_owner_id, school_id, ledger_entry_id, item_name, issued_quantity,
             issued_by, student_id, recorded_by_staff_id, inventory_item_id)
           SELECT le.school_owner_id, le.school_id, le.id, le.item_name, $3, $4, le.student_id, $5, le.inventory_item_id
           FROM ledger_entries le WHERE le.id = $1 AND le.school_id = $2
           RETURNING id, item_name, issued_quantity, inventory_item_id`,
          [entryId, req.schoolId, qty / 1000, req.actor.name, req.actor.staffId]
        )).rows[0];
        if (!issuance) return { status: 404, body: { error: "Ledger item not found" } };
        if (issuance.inventory_item_id !== null) {
          await db.query(
            `INSERT INTO inventory_stock_movements
              (school_id, inventory_item_id, movement_type, quantity, recorded_by_staff_id, store_issuance_id)
             VALUES ($1, $2, 'issued', $3, $4, $5)`,
            [req.schoolId, issuance.inventory_item_id, issuance.issued_quantity, req.actor.staffId, issuance.id]
          );
        }
        return { status: 201, body: { issuance } };
      });
      return res.status(result.status).json(result.body);
    } catch (err) {
      if (err.code === "P0001") return res.status(409).json({ error: "That is more than the quantity still owed" });
      return fail(res, err);
    }
  });
}

module.exports = { registerLedgerRoutes };
