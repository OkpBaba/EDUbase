const crypto = require("crypto");
const express = require("express");
const { Pool } = require("pg");
const path = require("path");
require("dotenv").config();

const PORT = Number(process.env.PORT) || 3000;
const DATABASE_URL = process.env.DATABASE_URL;
const WEBHOOK_SECRET = process.env.MONIEPOINT_WEBHOOK_SECRET || "";
const ADMIN_API_KEY = process.env.ADMIN_API_KEY || "";
const MAX_AGE_SECONDS = Number(process.env.WEBHOOK_MAX_AGE_SECONDS) || 300;

if (!DATABASE_URL) {
  console.error("Missing DATABASE_URL in .env");
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
});

const app = express();
const dashboardClients = new Set();

async function logWebhookDelivery({ eventType = null, paymentReference = null, outcome, httpStatus, detail = null }) {
  try {
    await ensureWebhookDeliveryLog();
    await pool.query(
      `INSERT INTO webhook_delivery_log
       (event_type, payment_reference, outcome, http_status, detail)
       VALUES ($1, $2, $3, $4, $5)`,
      [eventType, paymentReference, outcome, httpStatus, detail]
    );
  } catch (err) {
    console.error("Webhook delivery log failed", { code: err.code || "unknown" });
  }
}

function notifyDashboard() {
  const payload = `data: ${JSON.stringify({ refreshedAt: new Date().toISOString() })}\n\n`;
  for (const response of dashboardClients) {
    response.write(payload);
  }
}

function timingSafeEqualHex(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") return false;
  const cleanProvided = provided.trim().toLowerCase().replace(/^sha(?:256|512)=/, "");
  const cleanExpected = expected.trim().toLowerCase();
  if (
    !/^[a-f0-9]+$/.test(cleanProvided) ||
    cleanProvided.length !== cleanExpected.length ||
    cleanProvided.length === 0
  ) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(cleanProvided, "hex"), Buffer.from(cleanExpected, "hex"));
  } catch {
    return false;
  }
}

function timingSafeEqualText(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") return false;
  const providedBytes = Buffer.from(provided, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  if (providedBytes.length !== expectedBytes.length || providedBytes.length === 0) return false;
  return crypto.timingSafeEqual(providedBytes, expectedBytes);
}

function computeSignature(rawBody, algorithm, timestampStr = "") {
  const signedInput = timestampStr
    ? Buffer.concat([Buffer.from(`${timestampStr}.`, "utf8"), rawBody])
    : rawBody;
  return crypto.createHmac(algorithm, WEBHOOK_SECRET).update(signedInput).digest("hex");
}

function verifyMoniepointRequest(req, rawBody) {
  if (!WEBHOOK_SECRET || WEBHOOK_SECRET === "replace_with_your_moniepoint_webhook_secret") {
    return { ok: false, header: "monnify-signature", format: "hmac-sha512-raw-body", reason: "secret-not-configured" };
  }

  if (!Buffer.isBuffer(rawBody)) {
    return { ok: false, header: "content-type", format: "raw-body", reason: "raw-body-not-captured" };
  }

  const monnifySignature = req.header("monnify-signature") || "";
  if (monnifySignature) {
    const format = "hmac-sha512-raw-body";
    const expected = computeSignature(rawBody, "sha512");
    return timingSafeEqualHex(monnifySignature, expected)
      ? { ok: true, header: "monnify-signature", format }
      : { ok: false, header: "monnify-signature", format, reason: "signature-mismatch" };
  }

  const signatureHeaderName = ["x-moniepoint-signature", "x-signature", "signature"].find((name) => req.header(name));
  if (!signatureHeaderName) {
    return {
      ok: false,
      header: "monnify-signature|x-moniepoint-signature|x-signature|signature",
      format: "hmac-sha512-raw-body or timestamped-hmac-sha256",
      reason: "signature-header-missing",
    };
  }

  const signature = req.header(signatureHeaderName);
  const tsHeader = req.header("x-timestamp") || req.header("x-moniepoint-timestamp") || req.header("timestamp") || "";
  if (!tsHeader) {
    return {
      ok: false,
      header: signatureHeaderName,
      format: "timestamped-hmac-sha256",
      reason: "timestamp-header-missing",
    };
  }

  const tsNum = Number(tsHeader);
  if (!Number.isFinite(tsNum)) {
    return { ok: false, header: signatureHeaderName, format: "timestamped-hmac-sha256", reason: "timestamp-invalid" };
  }

  // Normalize millisecond timestamps if a caller sends 13-digit epoch ms
  const tsSec = tsNum > 1e12 ? Math.floor(tsNum / 1000) : Math.floor(tsNum);
  const nowSec = Math.floor(Date.now() / 1000);

  if (Math.abs(nowSec - tsSec) > MAX_AGE_SECONDS) {
    return { ok: false, header: signatureHeaderName, format: "timestamped-hmac-sha256", reason: "timestamp-stale" };
  }

  const expectedWithTs = computeSignature(rawBody, "sha256", String(tsHeader).trim());
  const expectedRawOnly = computeSignature(rawBody, "sha256");

  if (timingSafeEqualHex(signature, expectedWithTs)) {
    return { ok: true, header: signatureHeaderName, format: "timestamped-hmac-sha256" };
  }
  if (timingSafeEqualHex(signature, expectedRawOnly)) {
    return { ok: true, header: signatureHeaderName, format: "hmac-sha256-raw-body" };
  }
  return { ok: false, header: signatureHeaderName, format: "timestamped-hmac-sha256 or hmac-sha256-raw-body", reason: "signature-mismatch" };
}

function extractPaymentEvent(parsed) {
  const eventData = parsed.eventData || parsed.data || parsed;
  const eventType = parsed.eventType || eventData.eventType || "";
  const paymentStatus = eventData.paymentStatus || parsed.paymentStatus || "";
  const reference =
    eventData.transactionReference ||
    parsed.transactionReference ||
    eventData.eventReference ||
    parsed.eventReference ||
    eventData.paymentReference ||
    parsed.paymentReference ||
    eventData.reference ||
    parsed.reference;

  return { eventData, eventType, paymentStatus, reference };
}

function requireAdminKey(req, res, next) {
  const provided = req.header("x-admin-api-key") || req.header("authorization")?.replace(/^Bearer\s+/i, "") || "";
  if (!ADMIN_API_KEY || !timingSafeEqualText(provided, ADMIN_API_KEY)) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  return next();
}

let cachedTicketTable = null;
let cachedTicketColumns = null;

async function resolveTicketTable() {
  if (cachedTicketTable && cachedTicketColumns) {
    return { table: cachedTicketTable, columns: cachedTicketColumns };
  }

  const candidateTables = ["payment_tickets", "tickets", "webhook_tickets"];
  for (const tbl of candidateTables) {
    const res = await pool.query(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = $1`,
      [tbl]
    );
    if (res.rows.length > 0) {
      cachedTicketTable = tbl;
      cachedTicketColumns = new Set(res.rows.map((r) => r.column_name));
      return { table: tbl, columns: cachedTicketColumns };
    }
  }

  throw new Error(
    "No ticket table found in public schema (expected payment_tickets or tickets). Check schema.sql."
  );
}

function pickCol(columns, candidates) {
  for (const name of candidates) {
    if (columns.has(name)) return name;
  }
  return null;
}

async function insertTicketIdempotent({ reference, amount, currency, payerName, payerEmail, rawPayload }) {
  const { table, columns } = await resolveTicketTable();

  const refCol = pickCol(columns, ["payment_reference", "transaction_reference", "reference", "tx_ref"]);
  const amtCol = pickCol(columns, ["amount_paid", "amount", "amount_kobo", "amount_ngn"]);
  const currCol = pickCol(columns, ["currency"]);
  const nameCol = pickCol(columns, ["payer_name", "customer_name", "student_name"]);
  const emailCol = pickCol(columns, ["payer_email", "customer_email", "email"]);
  const rawCol = pickCol(columns, ["raw_payload", "payload", "event_data", "metadata"]);
  const statusCol = pickCol(columns, ["status", "ticket_status", "issuance_status"]);

  if (!refCol) {
    throw new Error(`Table "${table}" is missing a reference column (e.g. payment_reference or reference).`);
  }

  const insertCols = [refCol];
  const values = [reference];

  if (amtCol && amount !== undefined && amount !== null) {
    insertCols.push(amtCol);
    values.push(amount);
  }
  if (currCol && currency) {
    insertCols.push(currCol);
    values.push(currency);
  }
  if (nameCol && payerName) {
    insertCols.push(nameCol);
    values.push(payerName);
  }
  if (emailCol && payerEmail) {
    insertCols.push(emailCol);
    values.push(payerEmail);
  }
  if (rawCol) {
    insertCols.push(rawCol);
    values.push(typeof rawPayload === "string" ? rawPayload : JSON.stringify(rawPayload));
  }
  if (statusCol) {
    insertCols.push(statusCol);
    values.push("PAID_UNISSUED");
  }

  const placeholders = insertCols.map((_, idx) => `$${idx + 1}`).join(", ");
  const colList = insertCols.map((c) => `"${c}"`).join(", ");

  const insertSql = `
    INSERT INTO "${table}" (${colList})
    VALUES (${placeholders})
    ON CONFLICT ("${refCol}") DO NOTHING
    RETURNING *
  `;

  const inserted = await pool.query(insertSql, values);
  if (inserted.rows.length > 0) {
    return { duplicate: false, ticket: inserted.rows[0] };
  }

  const existing = await pool.query(
    `SELECT * FROM "${table}" WHERE "${refCol}" = $1 LIMIT 1`,
    [reference]
  );
  return { duplicate: true, ticket: existing.rows[0] || null };
}

// Health check
app.get("/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ status: "ok", database: "connected" });
  } catch (err) {
    res.status(500).json({ status: "error", database: "disconnected", message: err.message });
  }
});

// Raw body route for Moniepoint webhook verification
app.post(
  "/webhooks/moniepoint",
  express.raw({ type: "*/*", limit: "2mb" }),
  async (req, res) => {
    let eventType = "unknown";
    try {
      if (!Buffer.isBuffer(req.body)) {
        await logWebhookDelivery({ outcome: "rejected", httpStatus: 400, detail: "raw-body-not-captured" });
        return res.status(400).json({ error: "Raw request body was not captured" });
      }

      const rawBody = req.body;
      const check = verifyMoniepointRequest(req, rawBody);
      if (!check.ok) {
        console.warn("Webhook authentication rejected", {
          header: check.header,
          format: check.format,
          reason: check.reason,
        });
        await logWebhookDelivery({ outcome: "rejected", httpStatus: 401, detail: check.reason });
        return res.status(401).json({ error: "Unauthorized" });
      }

      let parsed;
      try {
        parsed = JSON.parse(rawBody.toString("utf8"));
      } catch {
        return res.status(400).json({ error: "Invalid JSON payload" });
      }

      const { eventData, eventType: parsedEventType, paymentStatus, reference } = extractPaymentEvent(parsed);
      eventType = String(parsedEventType).trim().toUpperCase();

      const successfulEventTypes = new Set([
        "SUCCESSFUL_TRANSACTION",
        "COMPLETED_OFFLINE_PAYMENT",
        "COMPLETED_OFFLINE_PAYMENTS",
      ]);
      if (!successfulEventTypes.has(eventType)) {
        await logWebhookDelivery({ eventType, outcome: "ignored", httpStatus: 200, detail: "unsupported-event" });
        console.info("Webhook event ignored", { eventType: eventType || "missing", reason: "unsupported-event" });
        return res.status(200).json({ status: "ignored", reason: "unsupported_event" });
      }

      if (paymentStatus && String(paymentStatus).trim().toUpperCase() !== "PAID") {
        console.info("Webhook event ignored", { eventType, reason: "payment-not-paid" });
        return res.status(200).json({ status: "ignored", reason: "payment_not_paid" });
      }

      if (!reference) {
        return res.status(400).json({ error: "Missing payment reference in payload" });
      }

      const amount = eventData.amountPaid ?? eventData.amount ?? parsed.amountPaid ?? parsed.amount ?? 0;
      const currency = eventData.currency || parsed.currency || "NGN";
      const payerName = eventData.customer?.name || eventData.payerName || null;
      const payerEmail = eventData.customer?.email || eventData.payerEmail || null;

      const result = await insertTicketIdempotent({
        reference: String(reference),
        amount,
        currency,
        payerName,
        payerEmail,
        rawPayload: parsed,
      });

      console.info("Webhook payment persisted", {
        eventType,
        reference: String(reference),
        signatureHeader: check.header,
        signatureFormat: check.format,
        duplicate: result.duplicate,
      });

      await logWebhookDelivery({
        eventType,
        paymentReference: String(reference),
        outcome: result.duplicate ? "duplicate" : "ticket-created",
        httpStatus: 200,
      });
      notifyDashboard();

      if (result.duplicate) {
        return res.status(200).json({
          status: "duplicate_ignored",
          reference: String(reference),
          ticket: result.ticket,
        });
      }

      return res.status(200).json({
        status: "ticket_created",
        reference: String(reference),
        ticket: result.ticket,
      });
    } catch (err) {
      console.error("Webhook processing failed", { eventType, code: err.code || "unknown" });
      return res.status(500).json({ error: "Internal server error" });
    }
  }
);

// JSON middleware for any non-webhook routes
app.use(express.json());

app.get("/api/dashboard/events", (req, res) => {
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.flushHeaders?.();
  res.write(`data: ${JSON.stringify({ refreshedAt: new Date().toISOString() })}\n\n`);
  dashboardClients.add(res);
  req.on("close", () => dashboardClients.delete(res));
});

app.get("/api/dashboard/deliveries", async (req, res) => {
  try {
    await ensureWebhookDeliveryLog();
    const { rows } = await pool.query(
      `SELECT id, received_at, event_type, payment_reference, outcome, http_status, detail
       FROM webhook_delivery_log
       ORDER BY received_at DESC
       LIMIT 100`
    );
    res.json({ deliveries: rows });
  } catch (err) {
    res.status(500).json({ error: "Failed to load webhook deliveries" });
  }
});

async function ensureWebhookDeliveryLog() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS webhook_delivery_log (
      id BIGSERIAL PRIMARY KEY,
      received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      event_type TEXT,
      payment_reference TEXT,
      outcome TEXT NOT NULL,
      http_status INTEGER,
      detail TEXT
    )
  `);
  await pool.query("CREATE INDEX IF NOT EXISTS idx_webhook_delivery_received_at ON webhook_delivery_log (received_at DESC)");
}

async function ensureReceiptDetailsTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS receipt_details (
      payment_reference TEXT PRIMARY KEY,
      payment_date TEXT,
      student_name TEXT,
      parent_name TEXT,
      student_class TEXT,
      issued_by TEXT,
      notes TEXT,
      items_json JSONB NOT NULL DEFAULT '[]'::jsonb,
      issued_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT fk_receipt_payment
        FOREIGN KEY (payment_reference)
        REFERENCES payment_tickets(payment_reference)
    )
  `);
  await pool.query("CREATE INDEX IF NOT EXISTS idx_receipt_details_issued_at ON receipt_details (issued_at DESC)");
}

async function requireTicket(req, res, next) {
  const reference = String(req.params.reference || "");
  if (!reference) return res.status(400).json({ error: "Missing payment reference" });
  const result = await pool.query(
    "SELECT payment_reference FROM payment_tickets WHERE payment_reference = $1 LIMIT 1",
    [reference]
  );
  if (result.rows.length === 0) {
    return res.status(404).json({ error: "Payment ticket not found" });
  }
  return next(reference);
}

app.post("/api/tickets/:reference/details", async (req, res) => {
  try {
    await requireTicket(req, res, async (reference) => {
      const details = req.body || {};
      const items = Array.isArray(details.itemsList) ? details.itemsList : [];
      await pool.query(
        `INSERT INTO receipt_details
          (payment_reference, payment_date, student_name, parent_name, student_class, issued_by, notes, items_json, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, NOW())
         ON CONFLICT (payment_reference)
         DO UPDATE SET
          payment_date = EXCLUDED.payment_date,
          student_name = EXCLUDED.student_name,
          parent_name = EXCLUDED.parent_name,
          student_class = EXCLUDED.student_class,
          issued_by = EXCLUDED.issued_by,
          notes = EXCLUDED.notes,
          items_json = EXCLUDED.items_json,
          updated_at = NOW()`,
        [
          reference,
          details.date || null,
          details.studentName || null,
          details.parentName || null,
          details.studentClass || null,
          details.issuedBy || null,
          details.notes || null,
          JSON.stringify(items),
        ]
      );
      return res.status(200).json({ status: "details_saved", reference });
    });
  } catch (err) {
    console.error("Receipt details save failed", { code: err.code || "unknown" });
    return res.status(500).json({ error: "Failed to save receipt details" });
  }
});

app.post("/api/tickets/:reference/issue", async (req, res) => {
  try {
    await requireTicket(req, res, async (reference) => {
      await pool.query(
        `INSERT INTO receipt_details (payment_reference, issued_at, updated_at)
         VALUES ($1, NOW(), NOW())
         ON CONFLICT (payment_reference)
         DO UPDATE SET issued_at = COALESCE(receipt_details.issued_at, NOW()), updated_at = NOW()`,
        [reference]
      );
      return res.status(200).json({ status: "issued", reference });
    });
  } catch (err) {
    console.error("Ticket issue state update failed", { code: err.code || "unknown" });
    return res.status(500).json({ error: "Failed to mark ticket issued" });
  }
});

// Protected admin endpoint to inspect recent tickets
app.get("/admin/tickets", requireAdminKey, async (req, res) => {
  try {
    const { table } = await resolveTicketTable();
    const rows = await pool.query(`SELECT * FROM "${table}" ORDER BY 1 DESC LIMIT 50`);
    res.json({ count: rows.rows.length, tickets: rows.rows });
  } catch (err) {
    console.error("Admin ticket query error:", err);
    res.status(500).json({ error: "Failed to fetch tickets" });
  }
});
// Serve the root frontend files (index.html, styles.css, script.js)
app.use(express.static(path.join(__dirname, "..")));

// Read-only ledger endpoint for the dashboard
app.get("/api/dashboard/tickets", async (req, res) => {
  try {
    await ensureReceiptDetailsTable();
    const { rows } = await pool.query(
      `SELECT t.id, t.payment_reference, t.amount_paid, t.currency, t.payer_name,
              t.status, t.created_at,
              r.payment_date, r.student_name, r.parent_name, r.student_class,
              r.issued_by, r.notes, r.items_json,
              r.issued_at
       FROM payment_tickets t
       LEFT JOIN receipt_details r ON r.payment_reference = t.payment_reference
       ORDER BY t.created_at DESC
       LIMIT 100`
    );
    res.json({ tickets: rows });
  } catch (err) {
    console.error("Dashboard query failed:", err);
    res.status(500).json({ error: "Failed to load tickets" });
  }
});

// Start server only when executed directly
if (require.main === module) {
  pool
    .query("SELECT 1")
    .then(() => ensureReceiptDetailsTable())
    .then(() => ensureWebhookDeliveryLog())
    .then(() => {
      app.listen(PORT, () => {
        console.log(`Webhook receiver running on http://localhost:${PORT}`);
      });
    })
    .catch((err) => {
      console.error("Failed to connect to PostgreSQL on startup:", err.message);
      process.exit(1);
    });
}

module.exports = app;
module.exports.verifyMoniepointRequest = verifyMoniepointRequest;
module.exports.extractPaymentEvent = extractPaymentEvent;