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
        `SELECT i.id, i.name, i.unit_price, i.category, i.description, i.stock_code,
                i.status, i.applicable_level, i.applicable_class_id,
                i.book_level, i.book_subject, i.edition, i.term, i.low_stock_threshold,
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
    const allowedFields = new Set([
      "name", "unit_price", "opening_quantity", "category", "description", "stock_code",
      "status", "applicable_level", "applicable_class_id", "book_level", "book_subject",
      "edition", "term", "low_stock_threshold",
    ]);
    if (!req.body || typeof req.body !== "object" || Array.isArray(req.body) ||
        Object.keys(req.body).some((field) => !allowedFields.has(field))) {
      return res.status(400).json({ error: "Invalid inventory item fields" });
    }
    const name = String(req.body?.name || "").trim();
    const unitPrice = units(req.body?.unit_price, 100, { allowZero: true });
    const openingQuantity = units(req.body?.opening_quantity, 1000, { allowZero: true });
    const threshold = units(req.body?.low_stock_threshold, 1000, { allowZero: true });
    if (!name || name.length > 120 || unitPrice === null || openingQuantity === null || threshold === null) {
      return res.status(400).json({ error: "Item name, valid unit price, and opening quantity are required" });
    }

    try {
      const result = await inTransaction(async (db) => {
        const { rows } = await db.query(
          `INSERT INTO inventory_items
             (school_id, name, unit_price, category, description, stock_code, status,
              applicable_level, applicable_class_id, book_level, book_subject, edition, term, low_stock_threshold)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
           RETURNING *`,
          [req.schoolId, name, unitPrice / 100, req.body.category || null,
            req.body.description || null, req.body.stock_code || null,
            req.body.status || "active", req.body.applicable_level || null,
            req.body.applicable_class_id || null, req.body.book_level || null,
            req.body.book_subject || null, req.body.edition || null,
            req.body.term || null, threshold / 1000]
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

  app.get("/api/dashboard/inventory-receipts", async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT * FROM inventory_receipts WHERE school_id = $1 ORDER BY received_at DESC, id DESC`,
        [req.schoolId]
      );
      return res.json({ receipts: rows });
    } catch (err) {
      return fail(res, err);
    }
  });

  app.post("/api/dashboard/inventory-receipts", async (req, res) => {
    const body = req.body || {};
    const supplier = String(body.supplier_source || "").trim();
    const receivedAt = String(body.received_at || "").trim();
    const lines = Array.isArray(body.lines) ? body.lines : [];
    if (!supplier || !receivedAt || !lines.length) {
      return res.status(400).json({ error: "Supplier, received date, and receipt lines are required" });
    }
    try {
      const result = await inTransaction(async (db) => {
        const receipt = (await db.query(
          `INSERT INTO inventory_receipts
             (school_id, supplier_source, delivery_reference, received_at, status, received_by_staff_id, notes)
           VALUES ($1, $2, $3, $4, 'pending', $5, $6)
           RETURNING *`,
          [req.schoolId, supplier, body.delivery_reference || null, receivedAt, req.actor.staffId, body.notes || null]
        )).rows[0];
        for (const line of lines) {
          await db.query(
            `INSERT INTO inventory_receipt_lines
               (school_id, receipt_id, inventory_item_id, inventory_item_variation_id, quantity, unit_cost)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [req.schoolId, receipt.id, line.inventory_item_id, line.inventory_item_variation_id || null,
              line.quantity, line.unit_cost]
          );
        }
        return { status: 201, body: { receipt } };
      });

      app.post("/api/dashboard/inventory-receipts/:id/approve", async (req, res) => {
        const receiptId = req.params.id;
        if (!isId(receiptId)) return res.status(400).json({ error: "Invalid receipt id" });
        try {
          const result = await inTransaction(async (db) => {
            const receipt = (await db.query(
              "SELECT id, status FROM inventory_receipts WHERE school_id = $1 AND id = $2 FOR UPDATE",
              [req.schoolId, receiptId]
            )).rows[0];
            if (!receipt) return { status: 404, body: { error: "Receipt not found" } };
            if (receipt.status !== "pending") return { status: 409, body: { error: "Receipt has already been processed" } };
            const lines = (await db.query(
              "SELECT * FROM inventory_receipt_lines WHERE school_id = $1 AND receipt_id = $2",
              [req.schoolId, receiptId]
            )).rows;
            for (const line of lines) {
              await db.query(
                `INSERT INTO inventory_stock_movements
                   (school_id, inventory_item_id, inventory_item_variation_id, movement_type,
                    quantity, recorded_by_staff_id)
                 VALUES ($1, $2, $3, 'received', $4, $5)`,
                [req.schoolId, line.inventory_item_id, line.inventory_item_variation_id,
                  line.quantity, req.actor.staffId]
              );
            }
            const approved = (await db.query(
              `UPDATE inventory_receipts
               SET status = 'approved', approved_by_staff_id = $1, approved_at = NOW(), updated_at = NOW()
               WHERE school_id = $2 AND id = $3
               RETURNING *`,
              [req.actor.staffId, req.schoolId, receiptId]
            )).rows[0];
            return { status: 200, body: { receipt: approved } };
          });
          return res.status(result.status).json(result.body);
        } catch (err) {
          return fail(res, err);
        }
      });
      return res.status(result.status).json(result.body);
    } catch (err) {
      return fail(res, err);
    }
  });

  app.post("/api/dashboard/inventory-adjustments", async (req, res) => {
    const body = req.body || {};
    if (!isId(body.inventory_item_id) || !body.adjustment_type || !body.reason || units(body.quantity, 1000) === null) {
      return res.status(400).json({ error: "Inventory adjustment details are invalid" });
    }
    try {
      const { rows } = await pool.query(
        `INSERT INTO inventory_adjustments
           (school_id, inventory_item_id, inventory_item_variation_id, adjustment_type, quantity, reason,
            recorded_by_staff_id, approved_by_staff_id, approved_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
         RETURNING *`,
        [req.schoolId, body.inventory_item_id, body.inventory_item_variation_id || null,
          body.adjustment_type, units(body.quantity, 1000) / 1000, body.reason,
          req.actor.staffId, req.actor.staffId]
      );
      return res.status(201).json({ adjustment: rows[0] });
    } catch (err) {
      return fail(res, err);
    }
  });

  app.get("/api/dashboard/purchases", async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT p.*, COALESCE(SUM(a.amount), 0) AS allocated_amount
         FROM student_purchases p
         LEFT JOIN payment_allocations a ON a.school_id = p.school_id AND a.purchase_id = p.id
         WHERE p.school_id = $1
         GROUP BY p.id
         ORDER BY p.created_at DESC`,
        [req.schoolId]
      );
      return res.json({ purchases: rows });
    } catch (err) {
      return fail(res, err);
    }
  });

  app.post("/api/dashboard/purchases", async (req, res) => {
    const body = req.body || {};
    if (!isId(body.student_id) || !Array.isArray(body.lines) || body.lines.length === 0) {
      return res.status(400).json({ error: "Student and purchase lines are required" });
    }
    try {
      const result = await inTransaction(async (db) => {
        const purchase = (await db.query(
          `INSERT INTO student_purchases
             (school_id, student_id, session_id, term, source, status, created_by_staff_id)
           VALUES ($1, $2, $3, $4, 'staff', 'draft', $5)
           RETURNING *`,
          [req.schoolId, body.student_id, body.session_id || null, body.term || null, req.actor.staffId]
        )).rows[0];
        for (const line of body.lines) {
          await db.query(
            `INSERT INTO student_purchase_lines
               (school_id, purchase_id, inventory_item_id, inventory_item_variation_id,
                item_name, item_description, stock_code, variation_label, quantity, unit_price, line_total)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [req.schoolId, purchase.id, line.inventory_item_id || null,
              line.inventory_item_variation_id || null, line.item_name, line.item_description || null,
              line.stock_code || null, line.variation_label || null, line.quantity,
              line.unit_price, Number(line.quantity) * Number(line.unit_price)]
          );
        }
        return { status: 201, body: { purchase } };
      });
      return res.status(result.status).json(result.body);
    } catch (err) {
      return fail(res, err);
    }
  });

  app.post("/api/dashboard/purchases/:id/allocations", async (req, res) => {
    const purchaseId = req.params.id;
    const reference = String(req.body?.payment_reference || "").trim();
    const amount = units(req.body?.amount, 100);
    if (!isId(purchaseId) || !reference || amount === null) {
      return res.status(400).json({ error: "Purchase, payment reference and amount are required" });
    }
    try {
      const { rows } = await pool.query(
        `INSERT INTO payment_allocations
           (school_id, purchase_id, payment_reference, amount, allocated_by_staff_id)
         SELECT $1, $2, $3, $4, $5
         WHERE EXISTS (
           SELECT 1 FROM student_purchases
           WHERE school_id = $1 AND id = $2
         )
         RETURNING *`,
        [req.schoolId, purchaseId, reference, amount / 100, req.actor.staffId]
      );
      if (!rows.length) return res.status(404).json({ error: "Purchase not found" });
      return res.status(201).json({ allocation: rows[0] });
    } catch (err) {
      if (err.code === "23503" || err.code === "23505") return res.status(409).json({ error: "Allocation is invalid or already exists" });
      return fail(res, err);
    }
  });

  app.post("/api/dashboard/purchases/:id/collections", async (req, res) => {
    const purchaseId = req.params.id;
    if (!isId(purchaseId) || !Array.isArray(req.body?.lines) || !req.body.lines.length) {
      return res.status(400).json({ error: "Purchase and collection lines are required" });
    }
    try {
      const result = await inTransaction(async (db) => {
        const purchase = (await db.query(
          "SELECT id FROM student_purchases WHERE school_id = $1 AND id = $2",
          [req.schoolId, purchaseId]
        )).rows[0];
        if (!purchase) return { status: 404, body: { error: "Purchase not found" } };
        const collections = [];
        for (const line of req.body.lines) {
          const purchaseLine = (await db.query(
            `SELECT pl.*, COALESCE((
               SELECT SUM(cr.quantity_collected)
               FROM collection_records cr
               WHERE cr.school_id = pl.school_id AND cr.purchase_line_id = pl.id
             ), 0) AS collected_quantity
             FROM student_purchase_lines pl
             WHERE pl.school_id = $1 AND pl.purchase_id = $2 AND pl.id = $3
             FOR UPDATE`,
            [req.schoolId, purchaseId, line.purchase_line_id]
          )).rows[0];
          if (!purchaseLine) return { status: 404, body: { error: "Purchase line not found" } };
          const requested = Number(line.quantity);
          if (!Number.isFinite(requested) || requested <= 0 ||
              Number(purchaseLine.collected_quantity) + requested > Number(purchaseLine.quantity)) {
            return { status: 409, body: { error: "Collection quantity exceeds the purchase line" } };
          }
          const created = (await db.query(
            `INSERT INTO collection_records
               (school_id, purchase_id, purchase_line_id, inventory_item_id, inventory_item_variation_id,
                quantity_collected, collected_by_staff_id, recipient_name, confirmation_method)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             RETURNING *`,
            [req.schoolId, purchaseId, line.purchase_line_id, line.inventory_item_id,
              line.inventory_item_variation_id || null, line.quantity, req.actor.staffId,
              line.recipient_name || null, line.confirmation_method || "staff_confirmation"]
          )).rows[0];
          await db.query(
            `INSERT INTO inventory_stock_movements
               (school_id, inventory_item_id, inventory_item_variation_id, movement_type,
                quantity, recorded_by_staff_id, purchase_collection_id)
             VALUES ($1, $2, $3, 'issued', $4, $5, $6)`,
            [req.schoolId, line.inventory_item_id, line.inventory_item_variation_id || null,
              line.quantity, req.actor.staffId, created.id]
          );
          collections.push(created);
        }
        const remaining = (await db.query(
          `SELECT EXISTS (
             SELECT 1
             FROM student_purchase_lines pl
             LEFT JOIN collection_records cr
               ON cr.school_id = pl.school_id AND cr.purchase_line_id = pl.id
             WHERE pl.school_id = $1 AND pl.purchase_id = $2
             GROUP BY pl.id
             HAVING COALESCE(SUM(cr.quantity_collected), 0) < pl.quantity
           ) AS remaining`,
          [req.schoolId, purchaseId]
        )).rows[0]?.remaining;
        await db.query(
          `UPDATE student_purchases SET status = $1, updated_at = NOW()
           WHERE school_id = $2 AND id = $3`,
          [remaining ? "partially_collected" : "fully_collected", req.schoolId, purchaseId]
        );
        return { status: 201, body: { collections } };
      });
      return res.status(result.status).json(result.body);
    } catch (err) {
      return fail(res, err);
    }
  });
}

module.exports = { registerLedgerRoutes };
