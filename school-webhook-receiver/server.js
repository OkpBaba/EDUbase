const crypto = require("crypto");
const express = require("express");
const { Pool } = require("pg");
const path = require("path");
require("dotenv").config();
const { dispatchReceiptsForTicket } = require("./receipt-dispatch");
const { createAuth } = require("./auth");
const teaching = require("./teaching");
const { registerSchoolRoutes } = require("./schools");
const { registerLedgerRoutes } = require("./ledger");
const { registerRecordsRoutes } = require("./records");
const { sslFor } = require("./db-ssl");
const grading = require("./grading");
const scoring = require("./results");
const photoStore = require("./photo-store");

const PORT = Number(process.env.PORT) || 3000;
const DATABASE_URL = process.env.DATABASE_URL;
const WEBHOOK_SECRET = process.env.MONIEPOINT_WEBHOOK_SECRET || "";
const ADMIN_API_KEY = (process.env.ADMIN_API_KEY || "").trim();
const TENANT_BASE_DOMAIN = (process.env.TENANT_BASE_DOMAIN || "").trim().toLowerCase().replace(/^\.+|\.+$/g, "");
const LOCAL_DEFAULT_SCHOOL_ID = /^[1-9]\d*$/.test(process.env.LOCAL_DEFAULT_SCHOOL_ID || "")
  ? process.env.LOCAL_DEFAULT_SCHOOL_ID
  : "1";
const MAX_AGE_SECONDS = Number(process.env.WEBHOOK_MAX_AGE_SECONDS) || 300;

if (!DATABASE_URL) {
  console.error("Missing DATABASE_URL in .env");
  process.exit(1);
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: sslFor(DATABASE_URL),
});

const app = express();
// Compress responses (HTML, JSON, JS, CSS) before they leave the server.
app.use(require("compression")());
const dashboardClients = new Map();

async function logWebhookDelivery({ schoolId, eventType = null, paymentReference = null, outcome, httpStatus, detail = null }) {
  try {
    await ensureWebhookDeliveryLog();
    await pool.query(
      `INSERT INTO webhook_delivery_log
       (school_id, event_type, payment_reference, outcome, http_status, detail)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [schoolId, eventType, paymentReference, outcome, httpStatus, detail]
    );
  } catch (err) {
    console.error("Webhook delivery log failed", { code: err.code || "unknown" });
  }
}

function notifyDashboard(schoolId) {
  const payload = `data: ${JSON.stringify({ refreshedAt: new Date().toISOString() })}\n\n`;
  for (const [response, clientSchoolId] of dashboardClients) {
    if (String(clientSchoolId) === String(schoolId)) response.write(payload);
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

function computeSignature(secret, rawBody, algorithm, timestampStr = "") {
  const signedInput = timestampStr
    ? Buffer.concat([Buffer.from(`${timestampStr}.`, "utf8"), rawBody])
    : rawBody;
  return crypto.createHmac(algorithm, secret).update(signedInput).digest("hex");
}

function verifyMoniepointRequest(req, rawBody, secret = WEBHOOK_SECRET) {
  if (!secret || secret === "replace_with_your_moniepoint_webhook_secret") {
    return { ok: false, header: "monnify-signature", format: "hmac-sha512-raw-body", reason: "secret-not-configured" };
  }

  if (!Buffer.isBuffer(rawBody)) {
    return { ok: false, header: "content-type", format: "raw-body", reason: "raw-body-not-captured" };
  }

  // Moniepoint POS / terminal webhooks (Settings > POS App Developers > Webhooks).
  // Signature = base64(HMAC-SHA256(secret, `${webhook-id}__${webhook-timestamp}__${rawBody}`)).
  const moniepointSignature = req.header("moniepoint-webhook-signature") || "";
  if (moniepointSignature) {
    const format = "moniepoint-hmac-sha256-base64";
    const webhookId = req.header("moniepoint-webhook-id") || "";
    const webhookTimestamp = req.header("moniepoint-webhook-timestamp") || "";
    if (!webhookId || !webhookTimestamp) {
      return { ok: false, header: "moniepoint-webhook-signature", format, reason: "webhook-id-or-timestamp-missing" };
    }
    // No age check here: Moniepoint retries failed deliveries with backoff and the timestamp is the
    // creation time, so a strict window would reject legitimate retries. Idempotency covers replays.
    const signedInput = Buffer.concat([Buffer.from(`${webhookId}__${webhookTimestamp}__`, "utf8"), rawBody]);
    const expected = crypto.createHmac("sha256", secret).update(signedInput).digest("base64");
    return timingSafeEqualText(moniepointSignature.trim(), expected)
      ? { ok: true, header: "moniepoint-webhook-signature", format, webhookId }
      : { ok: false, header: "moniepoint-webhook-signature", format, reason: "signature-mismatch" };
  }

  const monnifySignature = req.header("monnify-signature") || "";
  if (monnifySignature) {
    const format = "hmac-sha512-raw-body";
    const expected = computeSignature(secret, rawBody, "sha512");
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

  const expectedWithTs = computeSignature(secret, rawBody, "sha256", String(tsHeader).trim());
  const expectedRawOnly = computeSignature(secret, rawBody, "sha256");

  if (timingSafeEqualHex(signature, expectedWithTs)) {
    return { ok: true, header: signatureHeaderName, format: "timestamped-hmac-sha256" };
  }
  if (timingSafeEqualHex(signature, expectedRawOnly)) {
    return { ok: true, header: signatureHeaderName, format: "hmac-sha256-raw-body" };
  }
  return { ok: false, header: signatureHeaderName, format: "timestamped-hmac-sha256 or hmac-sha256-raw-body", reason: "signature-mismatch" };
}

function extractPaymentEvent(parsed, webhookId = "") {
  const eventData = parsed.eventData || parsed.data || parsed;
  const eventType = parsed.eventType || eventData.eventType || "";
  const paymentStatus = eventData.paymentStatus || parsed.paymentStatus || "";

  // Moniepoint POS payloads look like { eventType: "V1_POS_..._TRANSACTION", data: { amount (kobo),
  // terminalSerial, transactionStatus, responseCode, transactionReference, merchantReference, ... } }
  const isPosEvent =
    !parsed.eventData &&
    Boolean(parsed.data) &&
    typeof parsed.data === "object" &&
    ("terminalSerial" in parsed.data || "transactionStatus" in parsed.data || "retrievalReferenceNumber" in parsed.data);

  let reference =
    eventData.transactionReference ||
    parsed.transactionReference ||
    eventData.eventReference ||
    parsed.eventReference ||
    eventData.paymentReference ||
    parsed.paymentReference ||
    eventData.reference ||
    parsed.reference;

  if (isPosEvent) {
    // transactionReference "may be empty" per Moniepoint; fall back so the event is never dropped.
    reference =
      eventData.transactionReference ||
      eventData.merchantReference ||
      (webhookId ? `MPWH-${webhookId}` : "");
  }

  return { eventData, eventType, paymentStatus, reference, isPosEvent };
}

function isPosSuccess(eventData) {
  const code = String(eventData.responseCode ?? "").trim();
  if (code) return code === "00";
  const status = String(eventData.transactionStatus ?? "").trim().toUpperCase();
  return ["SUCCESS", "SUCCESSFUL", "APPROVED", "COMPLETED", "PAID"].includes(status);
}

// DIAGNOSTIC ONLY - never used to authorise a request. When a signature is rejected, this tries the
// common signing schemes with our secret and reports which (if any) matches, so a wrong scheme can be
// told apart from a wrong secret. It returns labels only, never the secret or the signature.
function diagnoseSignature(req, rawBody, secret = WEBHOOK_SECRET) {
  const names = ["moniepoint-webhook-signature", "monnify-signature", "x-moniepoint-signature", "x-signature", "signature"];
  const headerName = names.find((n) => req.header(n));
  if (!headerName) return "no-signature-header-sent";
  if (!secret || !Buffer.isBuffer(rawBody)) return "secret-or-body-unavailable";

  const provided = req.header(headerName).trim().replace(/^sha(?:256|512)=/i, "");
  const id = req.header("moniepoint-webhook-id") || "";
  const ts =
    req.header("moniepoint-webhook-timestamp") ||
    req.header("x-moniepoint-timestamp") ||
    req.header("x-timestamp") ||
    req.header("timestamp") ||
    "";
  const body = rawBody.toString("utf8");
  const inputs = {
    body,
    "timestamp.body": `${ts}.${body}`,
    "id__timestamp__body": `${id}__${ts}__${body}`,
    "id.timestamp.body": `${id}.${ts}.${body}`,
  };
  for (const algo of ["sha256", "sha512"]) {
    for (const enc of ["hex", "base64"]) {
      for (const [label, input] of Object.entries(inputs)) {
        const digest = crypto.createHmac(algo, secret).update(input).digest(enc);
        const same = enc === "hex" ? digest === provided.toLowerCase() : digest === provided;
        if (same) return `header=${headerName}; matches ${algo}-${enc} over ${label}`;
      }
    }
  }
  return `header=${headerName}; no known scheme matched (the secret set for this school is probably not the one that signed this request)`;
}

// Records every request that reaches the webhook URL BEFORE any decision is made, so a delivery can
// never silently disappear. Signature values are never stored; the body is truncated.
async function captureInbound(req, rawBody, check, diagnosis) {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS webhook_capture (
        id BIGSERIAL PRIMARY KEY,
        school_id BIGINT NOT NULL REFERENCES schools(id),
        received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        method TEXT,
        path TEXT,
        ip TEXT,
        header_names TEXT,
        headers_seen JSONB,
        body_bytes INTEGER,
        body_preview TEXT,
        verified BOOLEAN,
        reason TEXT,
        diagnosis TEXT
      )
    `);
    const keep = [
      "content-type",
      "content-length",
      "user-agent",
      "moniepoint-webhook-id",
      "moniepoint-webhook-timestamp",
      "x-forwarded-for",
      "x-forwarded-host",
    ];
    const headersSeen = {};
    for (const k of keep) if (req.headers[k]) headersSeen[k] = req.headers[k];
    await pool.query(
      `INSERT INTO webhook_capture
         (school_id, method, path, ip, header_names, headers_seen, body_bytes, body_preview, verified, reason, diagnosis)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11)`,
      [
        req.schoolId,
        req.method,
        req.originalUrl,
        req.ip || null,
        Object.keys(req.headers).join(","),
        JSON.stringify(headersSeen),
        Buffer.isBuffer(rawBody) ? rawBody.length : null,
        Buffer.isBuffer(rawBody) ? rawBody.toString("utf8").slice(0, 8000) : null,
        Boolean(check && check.ok),
        check && check.reason ? check.reason : null,
        diagnosis || null,
      ]
    );
    await pool.query(
      `DELETE FROM webhook_capture
       WHERE school_id = $1 AND id NOT IN (
         SELECT id FROM webhook_capture WHERE school_id = $1 ORDER BY id DESC LIMIT 500
       )`,
      [req.schoolId]
    );
  } catch (err) {
    console.error("Webhook capture failed", { code: err.code || "unknown", message: err.message });
  }
}

function requirePlatformAdminKey(req, res, next) {
  const provided = getProvidedAdminKey(req);
  if (!provided) return res.status(401).json({ error: "Unauthorized" });
  if (!ADMIN_API_KEY || !timingSafeEqualText(provided, ADMIN_API_KEY)) {
    return res.status(403).json({ error: "Forbidden" });
  }
  return next();
}

function getProvidedAdminKey(req) {
  const authorization = req.header("authorization") || "";
  const bearerMatch = authorization.match(/^Bearer\s+(.+)$/i);
  const adminHeader = req.header("x-admin-key") || req.header("x-admin-api-key") || "";
  return (adminHeader || (bearerMatch && bearerMatch[1]) || "").trim();
}

function normalizeHost(host) {
  const value = String(host || "").trim().toLowerCase();
  if (!value || /[\/?#@\s]/.test(value)) return "";
  if (value.startsWith("[")) {
    const closingBracket = value.indexOf("]");
    return closingBracket > 0 ? value.slice(0, closingBracket + 1) : "";
  }
  return value.replace(/:\d+$/, "").replace(/\.$/, "");
}

function isLocalHost(host) {
  return new Set(["localhost", "127.0.0.1", "[::1]"]).has(normalizeHost(host));
}

// Render sets RENDER_EXTERNAL_HOSTNAME; DEFAULT_SCHOOL_HOSTS adds any other address of the first school.
function defaultSchoolHosts() {
  return new Set(`${process.env.DEFAULT_SCHOOL_HOSTS || ""},${process.env.RENDER_EXTERNAL_HOSTNAME || ""}`
    .split(",").map(normalizeHost).filter(Boolean));
}

function parseSchoolSlug(host) {
  const hostname = normalizeHost(host);
  if (!hostname) return null;
  const baseDomain = normalizeHost(TENANT_BASE_DOMAIN);
  if (baseDomain && hostname.endsWith(`.${baseDomain}`)) {
    const slug = hostname.slice(0, -(baseDomain.length + 1));
    return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(slug) ? slug : null;
  }
  const renderHostname = normalizeHost(process.env.RENDER_EXTERNAL_HOSTNAME);
  if (renderHostname && hostname === renderHostname) return "default";
  if (process.env.NODE_ENV !== "production" && isLocalHost(hostname)) return "default";
  if (defaultSchoolHosts().has(hostname)) return "default";
  return null;
}

function tenantIdSql(req) {
  const id = String(req.schoolId || "");
  if (!/^[1-9]\d*$/.test(id)) throw new Error("Resolved school id is invalid");
  return id;
}

async function resolveSchoolTenant(req, res, next) {
  // A school's sign-in page at /school/<slug> sends its slug. Every credential is still checked against that school.
  const sent = req.headers["x-school-slug"];
  const slug = sent !== undefined
    ? (/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(String(sent)) ? String(sent) : null)
    : parseSchoolSlug(req.headers.host);
  if (!slug) return res.status(404).json({ error: "School tenant not found" });
  req.schoolSlug = slug;

  // Local development only: the default school answers on localhost without a sign-in address.
  if (process.env.NODE_ENV !== "production" && isLocalHost(req.headers.host) && slug === "default") {
    req.schoolId = LOCAL_DEFAULT_SCHOOL_ID;
    req.schoolName = "EDUBASE Default School";
    return next();
  }

  try {
    const { rows } = await pool.query(
      "SELECT id, slug, name, webhook_secret FROM schools WHERE slug = $1 AND status = 'active'",
      [slug]
    );
    if (!rows.length) return res.status(404).json({ error: "School tenant not found" });
    req.schoolId = rows[0].id;
    req.schoolName = rows[0].name;
    req.schoolWebhookSecret = rows[0].webhook_secret || "";
    return next();
  } catch (err) {
    console.error("School tenant resolution failed", { code: err.code || "unknown" });
    return res.status(500).json({ error: "Unable to resolve school tenant" });
  }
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

async function insertTicketIdempotent({ schoolId, reference, amount, currency, payerName, payerEmail, rawPayload }) {
  const { table, columns } = await resolveTicketTable();

  if (!columns.has("school_id")) {
    throw new Error(`Table "${table}" is missing the required school_id tenant column.`);
  }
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

  const insertCols = ["school_id", refCol];
  const values = [schoolId, reference];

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
    `SELECT * FROM "${table}" WHERE "${refCol}" = $1 AND school_id = $2 LIMIT 1`,
    [reference, schoolId]
  );
  return {
    duplicate: true,
    ticket: existing.rows[0] || null,
    crossTenantReferenceConflict: existing.rows.length === 0,
  };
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

// Shows in the server console whenever ANYTHING hits a webhook URL. If this never prints while the
// bank says it is sending, the request is not reaching this machine (URL / tunnel / firewall problem).
app.set("trust proxy", 1);
app.use("/webhooks", resolveSchoolTenant);
app.use("/webhooks", (req, res, next) => {
  console.info("Webhook request arrived", {
    method: req.method,
    path: req.originalUrl,
    ip: req.ip,
    userAgent: req.header("user-agent") || "",
    headerNames: Object.keys(req.headers),
  });
  next();
});

// Open this URL in a browser (from your phone, on mobile data) to confirm the public URL reaches the server.
app.get("/webhooks/moniepoint", (req, res) => {
  res.status(200).json({ status: "ok", message: "Webhook endpoint reachable. Deliveries must be POST." });
});

// Raw body route for Moniepoint webhook verification
app.post(
  "/webhooks/moniepoint",
  express.raw({ type: "*/*", limit: "2mb" }),
  async (req, res) => {
    let eventType = "unknown";
    try {
      if (!Buffer.isBuffer(req.body)) {
        await logWebhookDelivery({ schoolId: req.schoolId, outcome: "rejected", httpStatus: 400, detail: "raw-body-not-captured" });
        return res.status(400).json({ error: "Raw request body was not captured" });
      }

      const rawBody = req.body;
      // A school uses its own secret. Only the default school falls back to the server-wide one.
      const secret = req.schoolWebhookSecret || (req.schoolSlug === "default" ? WEBHOOK_SECRET : "");
      const check = verifyMoniepointRequest(req, rawBody, secret);
      const diagnosis = check.ok ? null : diagnoseSignature(req, rawBody, secret);
      await captureInbound(req, rawBody, check, diagnosis);
      if (!check.ok) {
        console.warn("Webhook authentication rejected", {
          header: check.header,
          format: check.format,
          reason: check.reason,
          diagnosis,
        });
        // Header NAMES only (never values) so a mismatch between what the sender sends and what we expect is visible.
        await logWebhookDelivery({
          schoolId: req.schoolId,
          outcome: "rejected",
          httpStatus: 401,
          detail: `${check.reason}; ${diagnosis}; headers=${Object.keys(req.headers).join(",")}`.slice(0, 500),
        });
        return res.status(401).json({ error: "Unauthorized" });
      }

      let parsed;
      try {
        parsed = JSON.parse(rawBody.toString("utf8"));
      } catch {
        await logWebhookDelivery({ schoolId: req.schoolId, outcome: "rejected", httpStatus: 400, detail: "invalid-json" });
        return res.status(400).json({ error: "Invalid JSON payload" });
      }

      const {
        eventData,
        eventType: parsedEventType,
        paymentStatus,
        reference,
        isPosEvent,
      } = extractPaymentEvent(parsed, check.webhookId);
      eventType = String(parsedEventType).trim().toUpperCase();

      if (isPosEvent) {
        // POS event types vary (e.g. V1_POS_AIRTIME_TRANSACTION), so judge success from the transaction itself.
        if (!isPosSuccess(eventData)) {
          await logWebhookDelivery({
            schoolId: req.schoolId,
            eventType,
            paymentReference: reference ? String(reference) : null,
            outcome: "ignored",
            httpStatus: 200,
            detail: `pos-not-successful (status=${eventData.transactionStatus ?? "n/a"}, code=${eventData.responseCode ?? "n/a"})`,
          });
          console.info("Webhook event ignored", { eventType, reason: "pos-not-successful" });
          return res.status(200).json({ status: "ignored", reason: "transaction_not_successful" });
        }
      } else {
        const successfulEventTypes = new Set([
          "SUCCESSFUL_TRANSACTION",
          "COMPLETED_OFFLINE_PAYMENT",
          "COMPLETED_OFFLINE_PAYMENTS",
        ]);
        if (!successfulEventTypes.has(eventType)) {
          await logWebhookDelivery({ schoolId: req.schoolId, eventType, outcome: "ignored", httpStatus: 200, detail: `unsupported-event: ${eventType || "missing"}` });
          console.info("Webhook event ignored", { eventType: eventType || "missing", reason: "unsupported-event" });
          return res.status(200).json({ status: "ignored", reason: "unsupported_event" });
        }
      }

      if (paymentStatus && String(paymentStatus).trim().toUpperCase() !== "PAID") {
        await logWebhookDelivery({ schoolId: req.schoolId, eventType, paymentReference: reference ? String(reference) : null, outcome: "ignored", httpStatus: 200, detail: "payment-not-paid" });
        console.info("Webhook event ignored", { eventType, reason: "payment-not-paid" });
        return res.status(200).json({ status: "ignored", reason: "payment_not_paid" });
      }

      if (!reference) {
        await logWebhookDelivery({ schoolId: req.schoolId, eventType, outcome: "rejected", httpStatus: 400, detail: "missing-reference" });
        return res.status(400).json({ error: "Missing payment reference in payload" });
      }

      // Moniepoint POS amounts are integers in kobo; Monnify amounts are already in naira.
      const amount = isPosEvent
        ? Number(eventData.amount || 0) / 100
        : eventData.amountPaid ?? eventData.amount ?? parsed.amountPaid ?? parsed.amount ?? 0;
      const currency = eventData.currency || parsed.currency || "NGN";
      const payerName = eventData.customer?.name || eventData.payerName || null;
      const payerEmail = eventData.customer?.email || eventData.payerEmail || null;

      const result = await insertTicketIdempotent({
        schoolId: req.schoolId,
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
        schoolId: req.schoolId,
        eventType,
        paymentReference: String(reference),
        outcome: result.crossTenantReferenceConflict
          ? "reference-conflict"
          : result.duplicate ? "duplicate" : "ticket-created",
        httpStatus: result.crossTenantReferenceConflict ? 409 : 200,
      });

      if (result.duplicate) {
        if (result.crossTenantReferenceConflict) {
          return res.status(409).json({ error: "Payment reference conflicts with an existing ticket" });
        }
        notifyDashboard(req.schoolId);
        return res.status(200).json({
          status: "duplicate_ignored",
          reference: String(reference),
          ticket: result.ticket,
        });
      }

      if (result.ticket) {
        try {
          const dispatches = await dispatchReceiptsForTicket({ pool, ticket: result.ticket });
          console.info("Receipt dispatch attempts recorded", {
            reference: String(reference),
            count: dispatches.length,
            statuses: dispatches.map((dispatch) => dispatch.status),
          });
        } catch (err) {
          console.error("Receipt dispatch setup failed", { code: err.code || "unknown" });
        }
      }

      notifyDashboard(req.schoolId);
      return res.status(200).json({
        status: "ticket_created",
        reference: String(reference),
        ticket: result.ticket,
      });
    } catch (err) {
      console.error("Webhook processing failed", { eventType, code: err.code || "unknown", message: err.message });
      await logWebhookDelivery({ schoolId: req.schoolId, eventType, outcome: "error", httpStatus: 500, detail: `${err.code || "unknown"}: ${err.message}`.slice(0, 300) });
      return res.status(500).json({ error: "Internal server error" });
    }
  }
);

// JSON middleware for any non-webhook routes
app.use(express.json({ limit: "3mb" }));

const auth = createAuth({ pool, requirePlatformAdminKey });

// Sign-in routes sit before the dashboard guard.
function requireSchoolLoginLink(req, res, next) {
  const slug = req.headers["x-school-slug"];
  if (typeof slug !== "string" || !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(slug)) {
    return res.status(400).json({ error: "Use your school's sign-in link." });
  }
  return next();
}

app.post("/api/auth/login", requireSchoolLoginLink, resolveSchoolTenant, auth.login);
app.post("/api/auth/logout", auth.logout);
app.post("/api/auth/platform-key-login", (req, res) => {
  const key = typeof req.body?.key === "string" ? req.body.key.trim() : "";
  if (!key || key.length > 300) return res.status(400).json({ error: "Enter your key" });
  if (!auth.allowKeyAttempt(req)) return res.status(429).json({ error: "Too many attempts. Try again in 15 minutes." });
  if (!ADMIN_API_KEY || !timingSafeEqualText(key, ADMIN_API_KEY)) {
    return res.status(401).json({ error: "Developer key was not recognised." });
  }
  return auth.platformLogin(req, res);
});
app.get("/api/auth/me", resolveSchoolTenant, (req, res, next) => {
  req.originalUrl = "/api/dashboard/school";
  return auth.requireAuth(req, res, () => res.json({ actor: req.actor, school: req.schoolName }));
});

// Each school's public home and sign-in pages, e.g. /school/riverside/home and /school/riverside.
app.get("/school/:slug/home", (req, res) => {
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(req.params.slug)) return res.status(404).send("Not found");
  return res.sendFile(path.join(FRONTEND_DIR, "school-home.html"));
});
app.get("/school/:slug", (req, res) => {
  if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(req.params.slug)) return res.status(404).send("Not found");
  return res.sendFile(path.join(FRONTEND_DIR, "login.html"));
});

registerSchoolRoutes(app, { pool, requirePlatformAdminKey: auth.requirePlatform });
app.get("/platform/me", auth.requirePlatform, (req, res) => res.json({ actor: req.actor }));

// Resolve each host tenant, then check the staff session and role.
app.use("/api/dashboard", resolveSchoolTenant, auth.requireAuth);
app.post("/api/dashboard/staff/:id/password", auth.setPassword);
// Each signed-in person changes their own password and login code.
app.post("/api/dashboard/account/password", auth.changeOwnPassword);
registerLedgerRoutes(app, { pool });
registerRecordsRoutes(app, { pool });

async function uploadProfilePhoto(req, res, table) {
  if (!["owner", "admin"].includes(req.actor.role)) {
    return res.status(403).json({ error: "Only owners and admins can update passport photos" });
  }
  const id = requiredAcademicId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid profile id" });
  const raw = req.body?.passport_photo_url || req.body?.photo;
  const parsed = photoStore.parsePhoto(raw);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  try {
    const record = await pool.query(
      `SELECT id FROM ${table} WHERE id = $1 AND school_id = $2`,
      [id, req.schoolId]
    );
    if (!record.rows.length) return res.status(404).json({ error: "Profile not found" });
    const url = await photoStore.storePhoto({
      ...parsed.value,
      schoolId: req.schoolId,
      recordType: table,
      recordId: id,
    });
    await pool.query(
      `UPDATE ${table} SET passport_photo_url = $1, updated_at = NOW() WHERE id = $2 AND school_id = $3`,
      [url, id, req.schoolId]
    );
    return res.json({ passport_photo_url: url });
  } catch (err) {
    console.error("Passport photo upload failed", { code: err.code || "unknown" });
    return res.status(500).json({ error: "Unable to store passport photo" });
  }
}

app.post("/api/students/:id/photo", resolveSchoolTenant, auth.requireAuth, (req, res) =>
  uploadProfilePhoto(req, res, "students"));
app.post("/api/staff/:id/photo", resolveSchoolTenant, auth.requireAuth, (req, res) =>
  uploadProfilePhoto(req, res, "staff"));

const STAFF_ROLES = new Set(["owner", "admin", "bursar", "storekeeper", "teacher", "receptionist", "secretary"]);
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isObjectBody(body) {
  return body !== null && typeof body === "object" && !Array.isArray(body);
}

function requiredProfileText(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function optionalProfileText(value) {
  if (value === undefined || value === null) return { valid: true, value: null };
  if (typeof value !== "string") return { valid: false, value: null };
  return { valid: true, value: value.trim() || null };
}

function optionalProfileId(value) {
  if (value === undefined || value === null || value === "") return { valid: true, value: null };
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0
    ? { valid: true, value: id }
    : { valid: false, value: null };
}

const STUDENT_BIODATA_FIELDS = [
  "sex", "date_of_birth", "religion", "house_address", "medical_conditions",
  "blood_group", "genotype", "emergency_contact_name", "emergency_contact_phone",
  "next_of_kin_name", "next_of_kin_phone", "passport_photo_url",
];

const STAFF_BIODATA_FIELDS = [...STUDENT_BIODATA_FIELDS];

function validOptionalEmail(value) {
  return value === null || value === undefined || value === "" || (typeof value === "string" && EMAIL_PATTERN.test(value));
}

function hasUnexpectedFields(body, allowedFields) {
  return Object.keys(body).some((field) => !allowedFields.has(field));
}

function handleProfileWriteError(res, error, action) {
  if (error.code === "23505") return res.status(409).json({ error: "A profile with that code or admission number already exists" });
  if (error.code === "23503") return res.status(400).json({ error: "A referenced class, student, or staff profile does not exist" });
  console.error(`${action} failed`, { code: error.code || "unknown" });
  return res.status(500).json({ error: action });
}

app.get("/api/dashboard/classes", async (req, res) => {
  try {
    const scope = await teacherScope(req);
    const only = scope ? ` AND id IN (${[...scope.classIds].filter((i) => /^\d+$/.test(i)).join(",") || "0"})` : "";
    const { rows } = await pool.query(
      `SELECT id, name, level, section, created_at
       FROM classes WHERE school_id = ${tenantIdSql(req)}${only}
       ORDER BY level, name, section NULLS FIRST, id`
    );
    return res.json({ classes: rows });
  } catch (err) {
    return handleProfileWriteError(res, err, "Failed to load classes");
  }
});

app.get("/api/dashboard/class-subjects", async (req, res) => {
  const classId = requiredAcademicId(req.query.class_id);
  if (!classId) return res.status(400).json({ error: "class_id is required" });
  try {
    const { rows } = await pool.query(
      `SELECT cs.id, cs.subject_id, s.name, s.code
       FROM class_subjects cs
       JOIN subjects s ON s.id = cs.subject_id AND s.school_id = cs.school_id
       WHERE cs.school_id = ${tenantIdSql(req)} AND cs.class_id = $1
       ORDER BY s.name, s.code`,
      [classId]
    );
    return res.json({ subjects: rows });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to load class subjects");
  }
});

app.post("/api/dashboard/class-subjects", async (req, res) => {
  const body = req.body;
  if (!isObjectBody(body) || hasUnexpectedFields(body, new Set(["class_id", "subject_ids", "copy_from_class_id"]))) {
    return res.status(400).json({ error: "Invalid class subject fields" });
  }
  const classId = requiredAcademicId(body.class_id);
  const copyFromId = requiredAcademicId(body.copy_from_class_id);
  if (!classId) return res.status(400).json({ error: "A valid class_id is required" });
  if (!Array.isArray(body.subject_ids) && !copyFromId) {
    return res.status(400).json({ error: "subject_ids must be a list" });
  }
  const subjectIds = Array.isArray(body.subject_ids)
    ? body.subject_ids.map(requiredAcademicId).filter(Boolean)
    : [];
  if (subjectIds.length !== new Set(subjectIds).size || subjectIds.length > 100) {
    return res.status(400).json({ error: "Subject ids are invalid" });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const school = tenantIdSql(req);
    const classCheck = await client.query(
      `SELECT id FROM classes WHERE school_id = ${school} AND id = $1`, [classId]
    );
    if (!classCheck.rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Class not found" });
    }
    let ids = subjectIds;
    if (copyFromId) {
      const copied = await client.query(
        `SELECT subject_id FROM class_subjects WHERE school_id = ${school} AND class_id = $1`, [copyFromId]
      );
      ids = copied.rows.map((row) => row.subject_id);
    }
    if (ids.length) {
      const valid = await client.query(
        `SELECT id FROM subjects WHERE school_id = ${school} AND id = ANY($1::bigint[])`, [ids]
      );
      if (valid.rows.length !== new Set(ids).size) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Some subjects do not belong to this school" });
      }
    }
    await client.query(`DELETE FROM class_subjects WHERE school_id = ${school} AND class_id = $1`, [classId]);
    for (const subjectId of new Set(ids)) {
      await client.query(
        `INSERT INTO class_subjects (school_id, class_id, subject_id) VALUES (${school}, $1, $2)
         ON CONFLICT (school_id, class_id, subject_id) DO NOTHING`,
        [classId, subjectId]
      );
    }
    await client.query("COMMIT");
    return res.json({ ok: true, subject_ids: [...new Set(ids)] });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    return handleAcademicError(res, err, "Failed to save class subjects");
  } finally {
    client.release();
  }
});

app.get("/api/classes/:classId/subjects", resolveSchoolTenant, auth.requireAuth, async (req, res) => {
  const classId = requiredAcademicId(req.params.classId);
  if (!classId) return res.status(400).json({ error: "Invalid class id" });
  try {
    const classRows = await pool.query(
      "SELECT id FROM classes WHERE id = $1 AND school_id = $2",
      [classId, req.schoolId]
    );
    if (!classRows.rows.length) return res.status(404).json({ error: "Class not found" });
    const { rows } = await pool.query(
      `SELECT cs.id, cs.subject_id, cs.is_compulsory, s.name, s.code
       FROM class_subjects cs
       JOIN subjects s ON s.id = cs.subject_id AND s.school_id = cs.school_id
       WHERE cs.school_id = $1 AND cs.class_id = $2
       ORDER BY s.name, s.code`,
      [req.schoolId, classId]
    );
    return res.json({ subjects: rows });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to load class subjects");
  }
});

app.post("/api/classes/:classId/subjects", resolveSchoolTenant, auth.requireAuth, async (req, res) => {
  if (!["owner", "admin"].includes(req.actor.role)) return res.status(403).json({ error: "Only owners and admins can assign subjects" });
  const classId = requiredAcademicId(req.params.classId);
  if (!classId) return res.status(400).json({ error: "Invalid class id" });
  const subjectIds = Array.isArray(req.body?.subject_ids)
    ? req.body.subject_ids.map(requiredAcademicId).filter(Boolean)
    : [];
  const copyFromClassId = requiredAcademicId(req.body?.copy_from_class_id);
  if (!Array.isArray(req.body?.subject_ids) && !copyFromClassId) {
    return res.status(400).json({ error: "subject_ids must be a list" });
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const classRows = await client.query(
      "SELECT id FROM classes WHERE id = $1 AND school_id = $2", [classId, req.schoolId]
    );
    if (!classRows.rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Class not found" });
    }
    let ids = subjectIds;
    if (copyFromClassId) {
      const copyRows = await client.query(
        "SELECT subject_id FROM class_subjects WHERE school_id = $1 AND class_id = $2",
        [req.schoolId, copyFromClassId]
      );
      ids = copyRows.rows.map((row) => row.subject_id);
    }
    if (ids.length) {
      const valid = await client.query(
        "SELECT id FROM subjects WHERE school_id = $1 AND id = ANY($2::bigint[])",
        [req.schoolId, ids]
      );
      if (valid.rows.length !== new Set(ids).size) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Some subjects do not belong to this school" });
      }
    }
    await client.query(
      "DELETE FROM class_subjects WHERE school_id = $1 AND class_id = $2",
      [req.schoolId, classId]
    );
    for (const subjectId of new Set(ids)) {
      await client.query(
        `INSERT INTO class_subjects (school_id, class_id, subject_id)
         VALUES ($1, $2, $3) ON CONFLICT (school_id, class_id, subject_id) DO NOTHING`,
        [req.schoolId, classId, subjectId]
      );
    }
    await client.query("COMMIT");
    return res.json({ ok: true, subject_ids: [...new Set(ids)] });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    return handleAcademicError(res, err, "Failed to save class subjects");
  } finally {
    client.release();
  }
});

app.delete("/api/classes/:classId/subjects/:subjectId", resolveSchoolTenant, auth.requireAuth, async (req, res) => {
  if (!["owner", "admin"].includes(req.actor.role)) return res.status(403).json({ error: "Only owners and admins can assign subjects" });
  const classId = requiredAcademicId(req.params.classId);
  const subjectId = requiredAcademicId(req.params.subjectId);
  if (!classId || !subjectId) return res.status(400).json({ error: "Invalid class or subject id" });
  try {
    const result = await pool.query(
      "DELETE FROM class_subjects WHERE school_id = $1 AND class_id = $2 AND subject_id = $3",
      [req.schoolId, classId, subjectId]
    );
    if (!result.rowCount) return res.status(404).json({ error: "Class subject not found" });
    return res.json({ ok: true });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to remove class subject");
  }
});

const {
  cleanSignInPage,
  cleanHomePage,
  cleanPortalPage,
  publicSignInPage,
  publicHomePage,
  publicPortalPage,
} = require("./signin-page");

// Public: the sign-in page of the school whose address was used. Display settings only.
app.get("/api/school-page", resolveSchoolTenant, async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT name, sign_in_page FROM schools WHERE id = $1", [req.schoolId]);
    return res.json({
      slug: req.schoolSlug,
      ...publicSignInPage(rows[0]?.name || req.schoolName || "EDUBASE", rows[0]?.sign_in_page),
    });
  } catch (err) {
    console.error("Sign-in page failed", { code: err.code || "unknown" });
    return res.status(500).json({ error: "Unable to load the sign-in page" });
  }
});

app.get("/api/dashboard/sign-in-page", async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT sign_in_page FROM schools WHERE id = $1`, [tenantIdSql(req)]);
    return res.json({ settings: publicSignInPage("", rows[0]?.sign_in_page) });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to load the sign-in page");
  }
});

app.post("/api/dashboard/sign-in-page", async (req, res) => {
  const cleaned = cleanSignInPage(req.body);
  if (cleaned.error) return res.status(400).json({ error: cleaned.error });
  try {
    const { rows } = await pool.query(
      `UPDATE schools SET sign_in_page = $1::jsonb, updated_at = NOW() WHERE id = $2 RETURNING sign_in_page`,
      [JSON.stringify(cleaned.value), tenantIdSql(req)]
    );
    if (!rows.length) return res.status(404).json({ error: "School not found" });
    return res.json({ settings: publicSignInPage("", rows[0].sign_in_page) });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to save the sign-in page");
  }
});

app.get("/api/school-home", resolveSchoolTenant, async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT name, home_page FROM schools WHERE id = $1", [req.schoolId]);
    if (!rows.length) return res.status(404).json({ error: "School not found" });
    return res.json(publicHomePage(rows[0].name, rows[0].home_page));
  } catch (err) {
    console.error("School home page failed", { code: err.code || "unknown" });
    return res.status(500).json({ error: "Unable to load the school home page" });
  }
});

app.get("/api/dashboard/home-page", async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT name, home_page FROM schools WHERE id = $1", [tenantIdSql(req)]);
    if (!rows.length) return res.status(404).json({ error: "School not found" });
    return res.json({ settings: publicHomePage(rows[0].name, rows[0].home_page) });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to load the school home page");
  }
});

app.post("/api/dashboard/home-page", async (req, res) => {
  const cleaned = cleanHomePage(req.body);
  if (cleaned.error) return res.status(400).json({ error: cleaned.error });
  try {
    const { rows } = await pool.query(
      "UPDATE schools SET home_page = $1::jsonb, updated_at = NOW() WHERE id = $2 RETURNING name, home_page",
      [JSON.stringify(cleaned.value), tenantIdSql(req)]
    );
    if (!rows.length) return res.status(404).json({ error: "School not found" });
    return res.json({ settings: publicHomePage(rows[0].name, rows[0].home_page) });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to save the school home page");
  }
});

app.get("/api/dashboard/portal-page", async (req, res) => {
  try {
    const { rows } = await pool.query("SELECT name, portal_page FROM schools WHERE id = $1", [tenantIdSql(req)]);
    if (!rows.length) return res.status(404).json({ error: "School not found" });
    return res.json({ settings: publicPortalPage(rows[0].name, rows[0].portal_page) });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to load the school portal");
  }
});

app.post("/api/dashboard/portal-page", async (req, res) => {
  const cleaned = cleanPortalPage(req.body);
  if (cleaned.error) return res.status(400).json({ error: cleaned.error });
  try {
    const { rows } = await pool.query(
      "UPDATE schools SET portal_page = $1::jsonb, updated_at = NOW() WHERE id = $2 RETURNING name, portal_page",
      [JSON.stringify(cleaned.value), tenantIdSql(req)]
    );
    if (!rows.length) return res.status(404).json({ error: "School not found" });
    return res.json({ settings: publicPortalPage(rows[0].name, rows[0].portal_page) });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to save the school portal");
  }
});

app.get("/api/dashboard/school", (req, res) => {
  return res.json({
    school: {
      id: req.schoolId,
      slug: req.schoolSlug,
      name: req.schoolName,
    },
  });
});

app.post("/api/dashboard/classes", async (req, res) => {
  const body = req.body;
  const allowedFields = new Set(["name", "level", "section"]);
  if (!isObjectBody(body) || hasUnexpectedFields(body, allowedFields)) {
    return res.status(400).json({ error: "Invalid class fields" });
  }
  const name = requiredProfileText(body.name);
  const level = requiredProfileText(body.level);
  const section = optionalProfileText(body.section);
  if (!name || !level || !section.valid) {
    return res.status(400).json({ error: "Class name and level are required; section must be text" });
  }

  try {
    const { rows } = await pool.query(
      `INSERT INTO classes (name, level, section, school_id)
       VALUES ($1, $2, $3, ${tenantIdSql(req)})
       RETURNING id, name, level, section, created_at`,
      [name, level, section.value]
    );
    return res.status(201).json({ class: rows[0] });
  } catch (err) {
    return handleProfileWriteError(res, err, "Failed to create class");
  }
});

app.get("/api/dashboard/students", async (req, res) => {
  try {
    const scope = await teacherScope(req);
    const only = scope ? ` AND s.current_class_id IN (${[...scope.classIds].filter((i) => /^\d+$/.test(i)).join(",") || "0"})` : "";
    const { rows } = await pool.query(
      `SELECT s.*, c.name AS current_class_name, c.level AS current_class_level, c.section AS current_class_section
       FROM students s
       LEFT JOIN classes c ON c.id = s.current_class_id AND c.school_id = s.school_id
       WHERE s.school_id = ${tenantIdSql(req)}${only}
       ORDER BY s.last_name, s.first_name, s.admission_number`
    );
    if (scope) {
      for (const row of rows) for (const key of Object.keys(row)) if (key.startsWith("guardian_")) delete row[key];
    }
    return res.json({ students: rows });
  } catch (err) {
    return handleProfileWriteError(res, err, "Failed to load students");
  }
});

app.post("/api/dashboard/students", async (req, res) => {
  const body = req.body;
  const allowedFields = new Set([
    "admission_number", "first_name", "last_name", "current_class_id",
    "guardian_name", "guardian_phone", "guardian_email", "status",
    ...STUDENT_BIODATA_FIELDS,
  ]);
  if (!isObjectBody(body) || hasUnexpectedFields(body, allowedFields)) {
    return res.status(400).json({ error: "Invalid student fields" });
  }
  const admissionNumber = requiredProfileText(body.admission_number);
  const firstName = requiredProfileText(body.first_name);
  const lastName = requiredProfileText(body.last_name);
  const classId = optionalProfileId(body.current_class_id);
  const guardianName = optionalProfileText(body.guardian_name);
  const guardianPhone = optionalProfileText(body.guardian_phone);
  const guardianEmail = optionalProfileText(body.guardian_email);
  const status = body.status === undefined ? "active" : requiredProfileText(body.status);
  const biodata = {};
  for (const field of STUDENT_BIODATA_FIELDS) {
    if (field === "passport_photo_url") {
      const photo = photoStore.parsePhoto(body[field]);
      if (photo.error) return res.status(400).json({ error: photo.error });
      biodata[field] = photo.value?.dataUrl || null;
    } else {
      const value = optionalProfileText(body[field]);
      if (!value.valid) return res.status(400).json({ error: `Invalid ${field}` });
      biodata[field] = value.value;
    }
  }
  if (
    !admissionNumber || !firstName || !lastName || !classId.valid ||
    !guardianName.valid || !guardianPhone.valid || !guardianEmail.valid ||
    !validOptionalEmail(guardianEmail.value) || !status
  ) {
    return res.status(400).json({ error: "Admission number, first name, and last name are required; check optional fields" });
  }

  try {
    const { rows } = await pool.query(
      `INSERT INTO students
        (admission_number, first_name, last_name, current_class_id, guardian_name, guardian_phone, guardian_email, status,
         sex, date_of_birth, religion, house_address, medical_conditions, blood_group, genotype,
         emergency_contact_name, emergency_contact_phone, next_of_kin_name, next_of_kin_phone, passport_photo_url, school_id)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, ${tenantIdSql(req)}
       WHERE $4::BIGINT IS NULL OR EXISTS (
         SELECT 1 FROM classes WHERE id = $4 AND school_id = ${tenantIdSql(req)}
       )
       RETURNING *`,
      [
        admissionNumber,
        firstName,
        lastName,
        classId.value,
        guardianName.value,
        guardianPhone.value,
        guardianEmail.value,
        status,
        biodata.sex,
        biodata.date_of_birth,
        biodata.religion,
        biodata.house_address,
        biodata.medical_conditions,
        biodata.blood_group,
        biodata.genotype,
        biodata.emergency_contact_name,
        biodata.emergency_contact_phone,
        biodata.next_of_kin_name,
        biodata.next_of_kin_phone,
        biodata.passport_photo_url,
      ]
    );
    if (!rows.length) return res.status(404).json({ error: "Class not found" });
    return res.status(201).json({ student: rows[0] });
  } catch (err) {
    return handleProfileWriteError(res, err, "Failed to create student");
  }
});

app.patch("/api/dashboard/students", async (req, res) => {
  const body = req.body;
  const fields = new Set([
    "id", "admission_number", "first_name", "last_name", "current_class_id",
    "guardian_name", "guardian_phone", "guardian_email", "status",
    ...STUDENT_BIODATA_FIELDS,
  ]);
  if (!isObjectBody(body) || hasUnexpectedFields(body, fields)) {
    return res.status(400).json({ error: "Invalid student fields" });
  }
  const id = optionalProfileId(body.id);
  if (!id.valid || id.value === null) return res.status(400).json({ error: "A valid student id is required" });

  const updates = [];
  const values = [];
  for (const field of ["admission_number", "first_name", "last_name", "status"]) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
    const value = requiredProfileText(body[field]);
    if (!value) return res.status(400).json({ error: `${field} must be a non-empty string` });
    updates.push(`${field} = $${values.length + 1}`);
    values.push(value);
  }
  if (Object.prototype.hasOwnProperty.call(body, "current_class_id")) {
    const value = optionalProfileId(body.current_class_id);
    if (!value.valid) return res.status(400).json({ error: "current_class_id must be a positive id or null" });
    updates.push(`current_class_id = $${values.length + 1}`);
    values.push(value.value);
  }
  for (const field of ["guardian_name", "guardian_phone", "guardian_email"]) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
    const value = optionalProfileText(body[field]);
    if (!value.valid || (field === "guardian_email" && !validOptionalEmail(value.value))) {
      return res.status(400).json({ error: `${field} is invalid` });
    }
    updates.push(`${field} = $${values.length + 1}`);
    values.push(value.value);
  }
  for (const field of STUDENT_BIODATA_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
    const value = field === "passport_photo_url"
      ? photoStore.parsePhoto(body[field])
      : optionalProfileText(body[field]);
    if (field === "passport_photo_url" && value.error) return res.status(400).json({ error: value.error });
    if (field !== "passport_photo_url" && !value.valid) return res.status(400).json({ error: `${field} is invalid` });
    updates.push(`${field} = $${values.length + 1}`);
    values.push(field === "passport_photo_url" ? value.value.dataUrl : value.value);
  }
  if (!updates.length) return res.status(400).json({ error: "At least one student field must be provided" });
  let classCondition = "";
  const classUpdate = updates.find((assignment) => assignment.startsWith("current_class_id = "));
  if (classUpdate) {
    const classParameter = Number(classUpdate.match(/\$(\d+)$/)[1]);
    if (values[classParameter - 1] !== null) {
      classCondition = ` AND EXISTS (SELECT 1 FROM classes WHERE id = $${classParameter} AND school_id = ${tenantIdSql(req)})`;
    }
  }
  values.push(id.value);

  try {
    const { rows } = await pool.query(
      `UPDATE students SET ${updates.join(", ")}, updated_at = NOW()
       WHERE id = $${values.length} AND school_id = ${tenantIdSql(req)}${classCondition}
       RETURNING *`,
      values
    );
    if (!rows.length) return res.status(404).json({ error: "Student not found" });
    return res.json({ student: rows[0] });
  } catch (err) {
    return handleProfileWriteError(res, err, "Failed to update student");
  }
});

app.get("/api/dashboard/students/:id", async (req, res) => {
  const id = optionalProfileId(req.params.id);
  if (!id.valid || id.value === null) return res.status(400).json({ error: "Invalid student id" });

  try {
    const studentResult = await pool.query(
      `SELECT s.*, c.name AS current_class_name, c.level AS current_class_level, c.section AS current_class_section
       FROM students s
       LEFT JOIN classes c ON c.id = s.current_class_id AND c.school_id = s.school_id
       WHERE s.id = $1 AND s.school_id = ${tenantIdSql(req)}`,
      [id.value]
    );
    if (!studentResult.rows.length) return res.status(404).json({ error: "Student not found" });
    const [ledgerResult, issuanceResult] = await Promise.all([
      pool.query(`SELECT * FROM ledger_entries WHERE student_id = $1 AND school_id = ${tenantIdSql(req)} ORDER BY created_at DESC, id DESC`, [id.value]),
      pool.query(`SELECT * FROM store_issuances WHERE student_id = $1 AND school_id = ${tenantIdSql(req)} ORDER BY issued_at DESC, id DESC`, [id.value]),
    ]);
    return res.json({
      student: studentResult.rows[0],
      ledger_entries: ledgerResult.rows,
      store_issuances: issuanceResult.rows,
    });
  } catch (err) {
    return handleProfileWriteError(res, err, "Failed to load student profile");
  }
});

app.get("/api/dashboard/staff", async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, staff_code, first_name, last_name, role, email, phone, status,
              sex, date_of_birth, religion, house_address, medical_conditions, blood_group, genotype,
              emergency_contact_name, emergency_contact_phone, next_of_kin_name, next_of_kin_phone,
              passport_photo_url, created_at, updated_at,
              (password_hash IS NOT NULL) AS has_login
       FROM staff WHERE school_id = ${tenantIdSql(req)}
       ORDER BY last_name, first_name, staff_code`
    );
    // Only owners and admins see everyone's contact details.
    const seesAll = ["owner", "admin"].includes(req.actor.role);
    return res.json({ staff: seesAll ? rows : rows.filter((row) => String(row.id) === String(req.actor.staffId)) });
  } catch (err) {
    return handleProfileWriteError(res, err, "Failed to load staff");
  }
});

app.post("/api/dashboard/staff", async (req, res) => {
  const body = req.body;
  const allowedFields = new Set(["staff_code", "first_name", "last_name", "role", "email", "phone", "status", "class_ids", ...STAFF_BIODATA_FIELDS]);
  if (!isObjectBody(body) || hasUnexpectedFields(body, allowedFields)) {
    return res.status(400).json({ error: "Invalid staff fields" });
  }
  const staffCode = requiredProfileText(body.staff_code);
  const firstName = requiredProfileText(body.first_name);
  const lastName = requiredProfileText(body.last_name);
  const role = requiredProfileText(body.role);
  const email = optionalProfileText(body.email);
  const phone = optionalProfileText(body.phone);
  const status = body.status === undefined ? "active" : requiredProfileText(body.status);
  const biodata = {};
  for (const field of STAFF_BIODATA_FIELDS) {
    if (field === "passport_photo_url") {
      const photo = photoStore.parsePhoto(body[field]);
      if (photo.error) return res.status(400).json({ error: photo.error });
      biodata[field] = photo.value?.dataUrl || null;
    } else {
      const value = optionalProfileText(body[field]);
      if (!value.valid) return res.status(400).json({ error: `Invalid ${field}` });
      biodata[field] = value.value;
    }
  }
  const classIds = body.class_ids === undefined ? [] : body.class_ids;
  if (
    !staffCode || !firstName || !lastName || !role || !STAFF_ROLES.has(role) ||
    !email.valid || !validOptionalEmail(email.value) || !phone.valid || !status ||
    !Array.isArray(classIds) || classIds.length > 100 ||
    classIds.some((id) => !Number.isSafeInteger(id) || id < 1) ||
    new Set(classIds).size !== classIds.length ||
    (role !== "teacher" && classIds.length > 0)
  ) {
    return res.status(400).json({ error: "Staff details and class assignments are invalid" });
  }

  if (req.actor.role !== "owner" && role === "owner") {
    return res.status(403).json({ error: "Only an owner can add an owner", code: "role_forbidden" });
  }

  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    // TCH01 and tch01 are the same code.
    const sameCode = await client.query(
      "SELECT 1 FROM staff WHERE school_id = $1 AND lower(staff_code) = lower($2)", [req.schoolId, staffCode]);
    if (sameCode.rows.length) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "That staff code is already used in this school" });
    }
    if (classIds.length) {
      const validClasses = await client.query(
        `SELECT id FROM classes WHERE school_id = $1 AND id = ANY($2::bigint[])`,
        [req.schoolId, classIds]
      );
      if (validClasses.rows.length !== classIds.length) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Choose classes that belong to this school" });
      }
    }
    const { rows } = await client.query(
      `INSERT INTO staff (staff_code, first_name, last_name, role, email, phone, status,
         sex, date_of_birth, religion, house_address, medical_conditions, blood_group, genotype,
         emergency_contact_name, emergency_contact_phone, next_of_kin_name, next_of_kin_phone, passport_photo_url, school_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, ${tenantIdSql(req)})
       RETURNING id, staff_code, first_name, last_name, role, email, phone, status,
         sex, date_of_birth, religion, house_address, medical_conditions, blood_group, genotype,
         emergency_contact_name, emergency_contact_phone, next_of_kin_name, next_of_kin_phone, passport_photo_url,
         created_at, updated_at`,
      [staffCode, firstName, lastName, role, email.value, phone.value, status,
       biodata.sex, biodata.date_of_birth, biodata.religion, biodata.house_address,
       biodata.medical_conditions, biodata.blood_group, biodata.genotype,
       biodata.emergency_contact_name, biodata.emergency_contact_phone,
       biodata.next_of_kin_name, biodata.next_of_kin_phone, biodata.passport_photo_url]
    );
    if (classIds.length) {
      await client.query(
        `INSERT INTO teaching_assignments (school_id, staff_id, class_id)
         SELECT $1, $2, class_id FROM UNNEST($3::bigint[]) AS assigned(class_id)`,
        [req.schoolId, rows[0].id, classIds]
      );
    }
    await client.query("COMMIT");
    return res.status(201).json({ staff: rows[0], assigned_class_count: classIds.length });
  } catch (err) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    return handleProfileWriteError(res, err, "Failed to create staff");
  } finally {
    if (client) client.release();
  }
});

app.patch("/api/dashboard/staff", async (req, res) => {
  const body = req.body;
  const fields = new Set(["id", "staff_code", "first_name", "last_name", "role", "email", "phone", "status", ...STAFF_BIODATA_FIELDS]);
  if (!isObjectBody(body) || hasUnexpectedFields(body, fields)) {
    return res.status(400).json({ error: "Invalid staff fields" });
  }
  const id = optionalProfileId(body.id);
  if (!id.valid || id.value === null) return res.status(400).json({ error: "A valid staff id is required" });
  // Staff codes are set by the developer only; school users change their own password.
  if (Object.prototype.hasOwnProperty.call(body, "staff_code")) {
    return res.status(403).json({ error: "Only the developer can change a staff code", code: "role_forbidden" });
  }

  const updates = [];
  const values = [];
  for (const field of ["staff_code", "first_name", "last_name", "role", "status"]) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
    const value = requiredProfileText(body[field]);
    if (!value || (field === "role" && !STAFF_ROLES.has(value))) {
      return res.status(400).json({ error: `${field} is invalid` });
    }
    updates.push(`${field} = $${values.length + 1}`);
    values.push(value);
  }
  for (const field of ["email", "phone"]) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
    const value = optionalProfileText(body[field]);
    if (!value.valid || (field === "email" && !validOptionalEmail(value.value))) {
      return res.status(400).json({ error: `${field} is invalid` });
    }
    updates.push(`${field} = $${values.length + 1}`);
    values.push(value.value);
  }
  for (const field of STAFF_BIODATA_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
    const value = field === "passport_photo_url"
      ? photoStore.parsePhoto(body[field])
      : optionalProfileText(body[field]);
    if (field === "passport_photo_url" && value.error) return res.status(400).json({ error: value.error });
    if (field !== "passport_photo_url" && !value.valid) return res.status(400).json({ error: `${field} is invalid` });
    updates.push(`${field} = $${values.length + 1}`);
    values.push(field === "passport_photo_url" ? value.value.dataUrl : value.value);
  }
  if (!updates.length) return res.status(400).json({ error: "At least one staff field must be provided" });
  values.push(id.value);
  // An admin may not promote anyone to owner, or change an owner.
  let ownerGuard = "";
  if (req.actor.role !== "owner") {
    if (body.role === "owner") return res.status(403).json({ error: "Only an owner can make an owner", code: "role_forbidden" });
    ownerGuard = " AND role <> 'owner'";
  }

  try {
    const { rows } = await pool.query(
      `UPDATE staff SET ${updates.join(", ")}, updated_at = NOW()
       WHERE id = $${values.length} AND school_id = ${tenantIdSql(req)}${ownerGuard}
       RETURNING id, staff_code, first_name, last_name, role, email, phone, status, created_at, updated_at`,
      values
    );
    if (!rows.length) return res.status(404).json({ error: "Staff member not found" });
    return res.json({ staff: rows[0] });
  } catch (err) {
    return handleProfileWriteError(res, err, "Failed to update staff");
  }
});

const ASSESSMENT_TYPES = new Set(["ca", "test", "exam"]);

async function teacherScope(req) {
  return teaching.scopeFor(pool, req);
}

// SQL fragment limiting rows to what a teacher handles; "" for everyone else.
function teacherAssessmentFilter(scope, classCol, subjectCol) {
  if (!scope) return "";
  const forms = [...scope.formClasses].filter((id) => /^\d+$/.test(id));
  const pairs = [...scope.pairs].map((p) => p.split(":")).filter(([c, sId]) => /^\d+$/.test(c) && /^\d+$/.test(sId));
  const parts = [];
  if (forms.length) parts.push(`${classCol} IN (${forms.join(",")})`);
  for (const [c, sId] of pairs) parts.push(`(${classCol} = ${c} AND ${subjectCol} = ${sId})`);
  return ` AND (${parts.length ? parts.join(" OR ") : "FALSE"})`;
}

function notAssigned(res) {
  return res.status(403).json({ error: "You are not assigned to that class or subject", code: "not_assigned" });
}

function handleAcademicError(res, error, action) {
  if (error.code === "23505") return res.status(409).json({ error: "Duplicate academic record" });
  if (error.code === "23503") return res.status(400).json({ error: "A referenced academic record does not exist" });
  if (error.code === "23514" || error.code === "22P02") return res.status(400).json({ error: "Academic record validation failed" });
  console.error(`${action} failed`, { code: error.code || "unknown" });
  return res.status(500).json({ error: action });
}

function requiredAcademicId(value) {
  const parsed = optionalProfileId(value);
  return parsed.valid && parsed.value !== null ? parsed.value : null;
}

function validAcademicScore(value) {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  const score = Number(value);
  return Number.isFinite(score) ? score : null;
}

app.get("/api/dashboard/subjects", async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, name, code, created_at FROM subjects
       WHERE school_id = ${tenantIdSql(req)} ORDER BY name, code`
    );
    return res.json({ subjects: rows });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to load subjects");
  }
});

app.post("/api/dashboard/subjects", async (req, res) => {
  const body = req.body;
  if (!isObjectBody(body) || hasUnexpectedFields(body, new Set(["name", "code"]))) {
    return res.status(400).json({ error: "Invalid subject fields" });
  }
  const name = requiredProfileText(body.name);
  const code = requiredProfileText(body.code);
  if (!name || !code) return res.status(400).json({ error: "Subject name and code are required" });

  try {
    const { rows } = await pool.query(
      `INSERT INTO subjects (name, code, school_id)
       VALUES ($1, $2, ${tenantIdSql(req)}) RETURNING id, name, code, created_at`,
      [name, code]
    );
    return res.status(201).json({ subject: rows[0] });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to create subject");
  }
});

app.get("/api/dashboard/sessions", async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, session_name, term, is_current, created_at FROM academic_sessions
       WHERE school_id = ${tenantIdSql(req)}
       ORDER BY is_current DESC, created_at DESC`
    );
    return res.json({ sessions: rows });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to load academic sessions");
  }
});

app.get("/api/dashboard/grading-scale", async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT grading_scale FROM schools WHERE id = ${tenantIdSql(req)}`
    );
    if (!rows.length) return res.status(404).json({ error: "School not found" });
    return res.json({ grading_scale: grading.publicGradingScale(rows[0].grading_scale) });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to load grading settings");
  }
});

app.post("/api/dashboard/grading-scale", async (req, res) => {
  const cleaned = grading.cleanGradingScale(req.body);
  if (cleaned.error) return res.status(400).json({ error: cleaned.error });
  try {
    const { rows } = await pool.query(
      `UPDATE schools SET grading_scale = $1::jsonb, updated_at = NOW()
       WHERE id = $2 RETURNING grading_scale`,
      [JSON.stringify(cleaned.value), tenantIdSql(req)]
    );
    if (!rows.length) return res.status(404).json({ error: "School not found" });
    return res.json({ grading_scale: grading.publicGradingScale(rows[0].grading_scale) });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to save grading settings");
  }
});

app.post("/api/dashboard/sessions", async (req, res) => {
  const body = req.body;
  if (!isObjectBody(body) || hasUnexpectedFields(body, new Set(["session_name", "term", "is_current"]))) {
    return res.status(400).json({ error: "Invalid academic session fields" });
  }
  const sessionName = requiredProfileText(body.session_name);
  const term = requiredProfileText(body.term);
  const isCurrent = body.is_current === undefined ? false : body.is_current;
  if (!sessionName || !term || typeof isCurrent !== "boolean") {
    return res.status(400).json({ error: "Session name and term are required; is_current must be boolean" });
  }

  try {
    const { rows } = await pool.query(
      `INSERT INTO academic_sessions (session_name, term, is_current, school_id)
       VALUES ($1, $2, $3, ${tenantIdSql(req)})
       RETURNING id, session_name, term, is_current, created_at`,
      [sessionName, term, isCurrent]
    );
    return res.status(201).json({ session: rows[0] });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to create academic session");
  }
});

app.get("/api/dashboard/my-assignments", async (req, res) => {
  try {
    if (req.actor.role !== "teacher") return res.json({ unrestricted: true, assignments: [] });
    const assignments = await teaching.loadAssignments(pool, req.schoolId, req.actor.staffId);
    return res.json({ unrestricted: false, assignments, traits: teaching.TRAITS });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to load assignments");
  }
});

app.get("/api/dashboard/teaching-assignments", async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT ta.id, ta.staff_id, ta.class_id, c.name AS class_name, ta.subject_id, sub.name AS subject_name
       FROM teaching_assignments ta
       JOIN classes c ON c.id = ta.class_id AND c.school_id = ta.school_id
       LEFT JOIN subjects sub ON sub.id = ta.subject_id AND sub.school_id = ta.school_id
       WHERE ta.school_id = ${tenantIdSql(req)}
       ORDER BY ta.staff_id, c.level, c.name, sub.name NULLS FIRST`
    );
    return res.json({ assignments: rows });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to load teaching assignments");
  }
});

// A teacher either takes a whole class (every subject, plus attendance and skills) or up to
// MAX_SUBJECTS_PER_CLASS named subjects in that class. Primary and nursery teachers usually take the whole class.
const MAX_SUBJECTS_PER_CLASS = 6;

app.post("/api/dashboard/teaching-assignments", async (req, res) => {
  const body = req.body;
  if (!isObjectBody(body) || hasUnexpectedFields(body, new Set(["staff_id", "class_id", "subject_id"]))) {
    return res.status(400).json({ error: "Invalid assignment fields" });
  }
  const staffId = requiredAcademicId(body.staff_id);
  const classId = requiredAcademicId(body.class_id);
  const hasSubject = body.subject_id !== undefined && body.subject_id !== null && body.subject_id !== "";
  const subjectId = hasSubject ? requiredAcademicId(body.subject_id) : null;
  if (!staffId || !classId || (hasSubject && !subjectId)) {
    return res.status(400).json({ error: "Teacher and class are required; subject must be a valid id" });
  }
  const school = tenantIdSql(req);
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    // Lock the teacher's row so two admins adding subjects at once cannot exceed the limit.
    const { rows: teacherRows } = await client.query(
      `SELECT id FROM staff WHERE id = $1 AND school_id = $2 AND role = 'teacher' FOR UPDATE`, [staffId, req.schoolId]
    );
    const { rows: classRows } = await client.query(`SELECT id FROM classes WHERE id = $1 AND school_id = $2`, [classId, req.schoolId]);
    if (!teacherRows.length || !classRows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Teacher, class or subject not found (only staff with the teacher role can be assigned)" });
    }
    const { rows: existing } = await client.query(
      `SELECT COUNT(*) FILTER (WHERE subject_id IS NULL)::int AS whole_class,
              COUNT(*) FILTER (WHERE subject_id IS NOT NULL)::int AS subjects
       FROM teaching_assignments WHERE school_id = $1 AND staff_id = $2 AND class_id = $3`,
      [req.schoolId, staffId, classId]
    );
    const { whole_class: wholeClass, subjects } = existing[0];
    if (subjectId === null && subjects > 0) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "This teacher already takes subjects in that class. Remove those first to assign the whole class." });
    }
    if (subjectId !== null && wholeClass > 0) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "This teacher already takes the whole class. Remove that first to pick subjects." });
    }
    if (subjectId !== null && subjects >= MAX_SUBJECTS_PER_CLASS) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: `A teacher can take up to ${MAX_SUBJECTS_PER_CLASS} subjects in one class.` });
    }
    const { rows } = await client.query(
      `INSERT INTO teaching_assignments (school_id, staff_id, class_id, subject_id)
       SELECT ${school}, $1, $2, $3
       WHERE ($3::bigint IS NULL OR EXISTS (SELECT 1 FROM subjects WHERE id = $3 AND school_id = ${school}))
       RETURNING id, staff_id, class_id, subject_id`,
      [staffId, classId, subjectId]
    );
    if (!rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Subject not found" });
    }
    await client.query("COMMIT");
    return res.status(201).json({ assignment: rows[0] });
  } catch (err) {
    if (client) await client.query("ROLLBACK").catch(() => {});
    if (err.code === "23505") return res.status(409).json({ error: "That assignment already exists" });
    return handleAcademicError(res, err, "Failed to save assignment");
  } finally {
    if (client) client.release();
  }
});

app.delete("/api/dashboard/teaching-assignments/:id", async (req, res) => {
  const id = requiredAcademicId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid assignment id" });
  try {
    const { rowCount } = await pool.query(
      `DELETE FROM teaching_assignments WHERE id = $1 AND school_id = ${tenantIdSql(req)}`, [id]
    );
    if (!rowCount) return res.status(404).json({ error: "Assignment not found" });
    return res.json({ ok: true });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to remove assignment");
  }
});

async function skillsStudent(req, res, studentId) {
  const { rows } = await pool.query(
    `SELECT id, first_name, last_name, current_class_id FROM students WHERE id = $1 AND school_id = ${tenantIdSql(req)}`,
    [studentId]
  );
  if (!rows.length) { res.status(404).json({ error: "Student not found" }); return null; }
  const scope = await teacherScope(req);
  if (scope && !scope.isFormTeacher(rows[0].current_class_id)) { notAssigned(res); return null; }
  return rows[0];
}

app.get("/api/dashboard/skills", async (req, res) => {
  const studentId = requiredAcademicId(req.query.student_id);
  const sessionId = requiredAcademicId(req.query.session_id);
  if (!studentId || !sessionId) return res.status(400).json({ error: "student_id and session_id are required" });
  try {
    if (!(await skillsStudent(req, res, studentId))) return;
    const school = tenantIdSql(req);
    const [ratings, note] = await Promise.all([
      pool.query(
        `SELECT domain, trait, rating FROM student_skill_records
         WHERE school_id = ${school} AND student_id = $1 AND session_id = $2`, [studentId, sessionId]),
      pool.query(
        `SELECT strengths FROM student_term_notes
         WHERE school_id = ${school} AND student_id = $1 AND session_id = $2`, [studentId, sessionId]),
    ]);
    return res.json({ ratings: ratings.rows, strengths: note.rows[0]?.strengths || "", traits: teaching.TRAITS });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to load skills records");
  }
});

app.post("/api/dashboard/skills", async (req, res) => {
  const body = req.body;
  if (!isObjectBody(body) || hasUnexpectedFields(body, new Set(["student_id", "session_id", "ratings", "strengths"]))) {
    return res.status(400).json({ error: "Invalid skills fields" });
  }
  const studentId = requiredAcademicId(body.student_id);
  const sessionId = requiredAcademicId(body.session_id);
  if (!studentId || !sessionId) return res.status(400).json({ error: "student_id and session_id are required" });
  const strengths = body.strengths === undefined ? null : String(body.strengths).trim().slice(0, 1000);
  const entries = [];
  if (body.ratings !== undefined) {
    if (!isObjectBody(body.ratings)) return res.status(400).json({ error: "ratings must be an object" });
    for (const [domain, traits] of Object.entries(body.ratings)) {
      if (!teaching.TRAITS[domain] || !isObjectBody(traits)) return res.status(400).json({ error: "Unknown skills area" });
      for (const [trait, rating] of Object.entries(traits)) {
        const value = Number(rating);
        if (!teaching.TRAITS[domain].includes(trait)) return res.status(400).json({ error: `Unknown trait: ${trait}` });
        if (!Number.isInteger(value) || value < 1 || value > 5) return res.status(400).json({ error: "Ratings must be whole numbers from 1 to 5" });
        entries.push([domain, trait, value]);
      }
    }
  }
  const client = await pool.connect();
  try {
    if (!(await skillsStudent(req, res, studentId))) return;
    const school = tenantIdSql(req);
    const sessionCheck = await client.query(
      `SELECT 1 FROM academic_sessions WHERE id = $1 AND school_id = ${school}`, [sessionId]);
    if (!sessionCheck.rows.length) return res.status(404).json({ error: "Academic session not found" });
    await client.query("BEGIN");
    for (const [domain, trait, rating] of entries) {
      await client.query(
        `INSERT INTO student_skill_records (school_id, student_id, session_id, domain, trait, rating, recorded_by_staff_id)
         VALUES (${school}, $1, $2, $3, $4, $5, $6)
         ON CONFLICT (school_id, student_id, session_id, domain, trait)
         DO UPDATE SET rating = EXCLUDED.rating, recorded_by_staff_id = EXCLUDED.recorded_by_staff_id, updated_at = NOW()`,
        [studentId, sessionId, domain, trait, rating, req.actor.staffId]
      );
    }
    if (strengths !== null) {
      await client.query(
        `INSERT INTO student_term_notes (school_id, student_id, session_id, strengths, recorded_by_staff_id)
         VALUES (${school}, $1, $2, $3, $4)
         ON CONFLICT (school_id, student_id, session_id)
         DO UPDATE SET strengths = EXCLUDED.strengths, recorded_by_staff_id = EXCLUDED.recorded_by_staff_id, updated_at = NOW()`,
        [studentId, sessionId, strengths, req.actor.staffId]
      );
    }
    await client.query("COMMIT");
    return res.json({ ok: true, saved: entries.length });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    return handleAcademicError(res, err, "Failed to save skills records");
  } finally {
    client.release();
  }
});

// ---- Class-and-subject results, comment bank, score ratios, enrolment, attendance ----

async function schoolScoreRatio(req, client = pool) {
  const { rows } = await client.query(`SELECT score_ratio FROM schools WHERE id = ${tenantIdSql(req)}`);
  return scoring.publicScoreRatio(rows[0]?.score_ratio);
}

async function schoolGradingScale(req) {
  const { rows } = await pool.query(`SELECT grading_scale FROM schools WHERE id = ${tenantIdSql(req)}`);
  return grading.publicGradingScale(rows[0]?.grading_scale);
}

async function loadCommentBank(req) {
  const { rows } = await pool.query(
    `SELECT id, comment_text, min_percentage FROM result_comments
     WHERE school_id = ${tenantIdSql(req)} ORDER BY min_percentage DESC NULLS LAST, id`
  );
  return rows;
}

// Checks the session, class and subject all belong to this school. Returns the ids, or null if any is missing.
async function academicTriple(req, body) {
  const sessionId = requiredAcademicId(body.session_id);
  const classId = requiredAcademicId(body.class_id);
  const subjectId = requiredAcademicId(body.subject_id);
  if (!sessionId || !classId || !subjectId) return null;
  const school = tenantIdSql(req);
  const { rows } = await pool.query(
    `SELECT
       EXISTS (SELECT 1 FROM academic_sessions WHERE id = $1 AND school_id = ${school}) AS session_ok,
       EXISTS (SELECT 1 FROM classes WHERE id = $2 AND school_id = ${school}) AS class_ok,
       EXISTS (SELECT 1 FROM subjects WHERE id = $3 AND school_id = ${school}) AS subject_ok`,
    [sessionId, classId, subjectId]
  );
  const ok = rows[0];
  if (!ok.session_ok || !ok.class_ok || !ok.subject_ok) return null;
  return { sessionId, classId, subjectId };
}

app.get("/api/dashboard/score-ratio", async (req, res) => {
  try {
    return res.json({ score_ratio: await schoolScoreRatio(req) });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to load score ratio");
  }
});

app.post("/api/dashboard/score-ratio", async (req, res) => {
  const cleaned = scoring.cleanScoreRatio(req.body);
  if (cleaned.error) return res.status(400).json({ error: cleaned.error });
  try {
    const { rows } = await pool.query(
      `UPDATE schools SET score_ratio = $1::jsonb, updated_at = NOW() WHERE id = ${tenantIdSql(req)} RETURNING score_ratio`,
      [JSON.stringify(cleaned.value)]
    );
    if (!rows.length) return res.status(404).json({ error: "School not found" });
    return res.json({ score_ratio: scoring.publicScoreRatio(rows[0].score_ratio) });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to save score ratio");
  }
});

app.get("/api/dashboard/result-comments", async (req, res) => {
  try {
    return res.json({ comments: await loadCommentBank(req) });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to load comments");
  }
});

app.post("/api/dashboard/result-comments", async (req, res) => {
  const body = req.body;
  if (!isObjectBody(body) || hasUnexpectedFields(body, new Set(["comment_text", "min_percentage"]))) {
    return res.status(400).json({ error: "Invalid comment fields" });
  }
  const cleaned = scoring.cleanComment(body.comment_text);
  if (cleaned.error || !cleaned.value) return res.status(400).json({ error: cleaned.error || "Write the comment text" });
  let minimum = null;
  if (body.min_percentage !== undefined && body.min_percentage !== null && body.min_percentage !== "") {
    minimum = Number(body.min_percentage);
    if (!Number.isInteger(minimum) || minimum < 0 || minimum > 100) {
      return res.status(400).json({ error: "Minimum percentage must be a whole number from 0 to 100, or left blank" });
    }
  }
  try {
    const { rows } = await pool.query(
      `INSERT INTO result_comments (school_id, comment_text, min_percentage)
       VALUES (${tenantIdSql(req)}, $1, $2) RETURNING id, comment_text, min_percentage`,
      [cleaned.value, minimum]
    );
    return res.status(201).json({ comment: rows[0] });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to save comment");
  }
});

app.delete("/api/dashboard/result-comments/:id", async (req, res) => {
  const id = requiredAcademicId(req.params.id);
  if (!id) return res.status(400).json({ error: "Invalid comment id" });
  try {
    const { rowCount } = await pool.query(
      `DELETE FROM result_comments WHERE id = $1 AND school_id = ${tenantIdSql(req)}`, [id]
    );
    if (!rowCount) return res.status(404).json({ error: "Comment not found" });
    return res.json({ ok: true });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to remove comment");
  }
});

// Admin and owner set which students of a class take a subject in a term.
app.get("/api/dashboard/subject-enrolments", async (req, res) => {
  const triple = await academicTriple(req, req.query);
  if (!triple) return res.status(400).json({ error: "Choose a valid session, class and subject" });
  try {
    const school = tenantIdSql(req);
    const [students, enrolled] = await Promise.all([
      pool.query(
        `SELECT id, admission_number, first_name, last_name FROM students
         WHERE school_id = ${school} AND current_class_id = $1 AND status = 'active'
         ORDER BY last_name, first_name`, [triple.classId]),
      pool.query(
        `SELECT student_id FROM subject_enrolments
         WHERE school_id = ${school} AND session_id = $1 AND class_id = $2 AND subject_id = $3`,
        [triple.sessionId, triple.classId, triple.subjectId]),
    ]);
    return res.json({ students: students.rows, enrolled: enrolled.rows.map((row) => row.student_id) });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to load enrolment");
  }
});

app.post("/api/dashboard/subject-enrolments", async (req, res) => {
  const body = req.body;
  if (!isObjectBody(body) || hasUnexpectedFields(body, new Set(["session_id", "class_id", "subject_id", "student_ids"]))) {
    return res.status(400).json({ error: "Invalid enrolment fields" });
  }
  const triple = await academicTriple(req, body);
  if (!triple) return res.status(400).json({ error: "Choose a valid session, class and subject" });
  if (!Array.isArray(body.student_ids) || body.student_ids.length > 500) {
    return res.status(400).json({ error: "student_ids must be a list of students" });
  }
  const studentIds = [];
  for (const value of body.student_ids) {
    const id = requiredAcademicId(value);
    if (!id) return res.status(400).json({ error: "Each student must be a valid id" });
    studentIds.push(id);
  }
  const client = await pool.connect();
  try {
    const school = tenantIdSql(req);
    await client.query("BEGIN");
    // Only students who belong to this class can be enrolled in its subjects.
    const valid = await client.query(
      `SELECT id FROM students WHERE school_id = ${school} AND current_class_id = $1 AND id = ANY($2::bigint[])`,
      [triple.classId, studentIds]
    );
    if (valid.rows.length !== new Set(studentIds).size) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Some students are not in this class" });
    }
    await client.query(
      `DELETE FROM subject_enrolments
       WHERE school_id = ${school} AND session_id = $1 AND class_id = $2 AND subject_id = $3
         AND NOT (student_id = ANY($4::bigint[]))`,
      [triple.sessionId, triple.classId, triple.subjectId, studentIds]
    );
    for (const studentId of new Set(studentIds)) {
      await client.query(
        `INSERT INTO subject_enrolments (school_id, session_id, class_id, subject_id, student_id)
         VALUES (${school}, $1, $2, $3, $4)
         ON CONFLICT (school_id, session_id, class_id, subject_id, student_id) DO NOTHING`,
        [triple.sessionId, triple.classId, triple.subjectId, studentId]
      );
    }
    await client.query("COMMIT");
    return res.json({ ok: true, enrolled: new Set(studentIds).size });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    return handleAcademicError(res, err, "Failed to save enrolment");
  } finally {
    client.release();
  }
});

// Teachers see the students enrolled in a subject they teach (form teachers see every subject of their class).
app.get("/api/dashboard/subject-results", async (req, res) => {
  const triple = await academicTriple(req, req.query);
  if (!triple) return res.status(400).json({ error: "Choose a valid session, class and subject" });
  try {
    const scope = await teacherScope(req);
    if (scope && !scope.canTeach(triple.classId, triple.subjectId)) return notAssigned(res);
    const school = tenantIdSql(req);
    const mapped = await pool.query(
      `SELECT 1 FROM class_subjects WHERE school_id = ${school} AND class_id = $1 AND subject_id = $2`,
      [triple.classId, triple.subjectId]
    );
    if (!mapped.rows.length) return res.status(400).json({ error: "This subject is not assigned to the class" });
    await pool.query(
      `INSERT INTO subject_enrolments (school_id, session_id, class_id, subject_id, student_id)
       SELECT ${school}, $1, $2, $3, id
       FROM students
       WHERE school_id = ${school} AND current_class_id = $2 AND status = 'active'
       ON CONFLICT (school_id, session_id, class_id, subject_id, student_id) DO NOTHING`,
      [triple.sessionId, triple.classId, triple.subjectId]
    );
    const [students, ratio, comments, scale] = await Promise.all([
      pool.query(
        `SELECT s.id AS student_id, s.admission_number, s.first_name, s.last_name,
                r.ca1, r.ca2, r.exam, r.total, r.grade, r.comment
         FROM subject_enrolments e
         JOIN students s ON s.id = e.student_id AND s.school_id = e.school_id
         LEFT JOIN subject_results r ON r.school_id = e.school_id AND r.session_id = e.session_id
           AND r.class_id = e.class_id AND r.subject_id = e.subject_id AND r.student_id = e.student_id
         WHERE e.school_id = ${school} AND e.session_id = $1 AND e.class_id = $2 AND e.subject_id = $3
         ORDER BY s.last_name, s.first_name`,
        [triple.sessionId, triple.classId, triple.subjectId]
      ),
      schoolScoreRatio(req),
      loadCommentBank(req),
      schoolGradingScale(req),
    ]);
    return res.json({ students: students.rows, score_ratio: ratio, comments, grading_scale: scale });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to load results");
  }
});

app.post("/api/dashboard/subject-results", async (req, res) => {
  const body = req.body;
  if (!isObjectBody(body) || hasUnexpectedFields(body, new Set(["session_id", "class_id", "subject_id", "rows"]))) {
    return res.status(400).json({ error: "Invalid results fields" });
  }
  const triple = await academicTriple(req, body);
  if (!triple) return res.status(400).json({ error: "Choose a valid session, class and subject" });
  if (!Array.isArray(body.rows) || body.rows.length === 0 || body.rows.length > 500) {
    return res.status(400).json({ error: "Send the scores for at least one student" });
  }
  const client = await pool.connect();
  try {
    const scope = await teacherScope(req);
    if (scope && !scope.canTeach(triple.classId, triple.subjectId)) return notAssigned(res);
    const school = tenantIdSql(req);
    const ratio = await schoolScoreRatio(req, client);
    const scale = await schoolGradingScale(req);
    const comments = await loadCommentBank(req);

    const entries = [];
    for (const row of body.rows) {
      const studentId = requiredAcademicId(row && row.student_id);
      if (!studentId) return res.status(400).json({ error: "Each row needs a valid student" });
      const cleaned = scoring.cleanScorePatch(row, ratio);
      if (cleaned.error) return res.status(400).json({ error: cleaned.error });
      if (cleaned.value) entries.push({ studentId, patch: cleaned.value });
    }
    if (!entries.length) return res.status(400).json({ error: "Enter a score or a comment for at least one student" });

    const enrolled = await client.query(
      `SELECT student_id FROM subject_enrolments
       WHERE school_id = ${school} AND session_id = $1 AND class_id = $2 AND subject_id = $3 AND student_id = ANY($4::bigint[])`,
      [triple.sessionId, triple.classId, triple.subjectId, entries.map((entry) => entry.studentId)]
    );
    if (enrolled.rows.length !== new Set(entries.map((entry) => entry.studentId)).size) {
      return res.status(400).json({ error: "Some students are not enrolled in this subject for this term" });
    }

    await client.query("BEGIN");
    const existing = await client.query(
      `SELECT student_id, ca1, ca2, exam, comment FROM subject_results
       WHERE school_id = ${school} AND session_id = $1 AND class_id = $2 AND subject_id = $3 AND student_id = ANY($4::bigint[])`,
      [triple.sessionId, triple.classId, triple.subjectId, entries.map((entry) => entry.studentId)]
    );
    const current = new Map(existing.rows.map((row) => [String(row.student_id), row]));
    const saved = [];
    for (const entry of entries) {
      const old = current.get(String(entry.studentId)) || {};
      const scores = {};
      for (const field of scoring.RATIO_FIELDS) {
        if (field in entry.patch) scores[field] = entry.patch[field];
        else scores[field] = old[field] === null || old[field] === undefined ? null : Number(old[field]);
      }
      const complete = scoring.RATIO_FIELDS.every((field) => scores[field] !== null);
      const total = complete ? scoring.totalOf(scores) : null;
      const band = complete ? grading.gradeForScore(total, 100, scale) : null;
      let comment = "comment" in entry.patch ? entry.patch.comment : (old.comment || "");
      if (complete && !comment) comment = scoring.suggestComment(comments, total) || band.suggested_comment;
      const { rows } = await client.query(
        `INSERT INTO subject_results (school_id, session_id, class_id, subject_id, student_id, ca1, ca2, exam, total, grade, comment, recorded_by_staff_id)
         VALUES (${school}, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (school_id, session_id, class_id, subject_id, student_id)
         DO UPDATE SET ca1 = EXCLUDED.ca1, ca2 = EXCLUDED.ca2, exam = EXCLUDED.exam, total = EXCLUDED.total,
           grade = EXCLUDED.grade, comment = EXCLUDED.comment, recorded_by_staff_id = EXCLUDED.recorded_by_staff_id, updated_at = NOW()
         RETURNING student_id, ca1, ca2, exam, total, grade, comment`,
        [triple.sessionId, triple.classId, triple.subjectId, entry.studentId, scores.ca1, scores.ca2, scores.exam, total, band ? band.grade : null, comment, req.actor.staffId]
      );
      saved.push(rows[0]);
    }
    await client.query("COMMIT");
    return res.json({ ok: true, saved });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    return handleAcademicError(res, err, "Failed to save results");
  } finally {
    client.release();
  }
});

// The class broadsheet: every pupil in the class with each subject's total and grade for the term.
// Teachers see it for classes they are assigned to, the same as the term report.
app.get("/api/dashboard/class-broadsheet", async (req, res) => {
  const sessionId = requiredAcademicId(req.query.session_id);
  const classId = requiredAcademicId(req.query.class_id);
  if (!sessionId || !classId) return res.status(400).json({ error: "Choose a valid term and class" });
  try {
    const scope = await teacherScope(req);
    if (scope && !scope.classIds.has(String(classId))) return notAssigned(res);
    const school = tenantIdSql(req);
    const [subjects, students, results] = await Promise.all([
      pool.query(
        `SELECT sub.id, sub.name, sub.code FROM class_subjects cs
         JOIN subjects sub ON sub.id = cs.subject_id AND sub.school_id = cs.school_id
         WHERE cs.school_id = ${school} AND cs.class_id = $1
         ORDER BY sub.name`,
        [classId]
      ),
      pool.query(
        `SELECT id AS student_id, admission_number, first_name, last_name FROM students
         WHERE school_id = ${school} AND current_class_id = $1
         ORDER BY last_name, first_name`,
        [classId]
      ),
      pool.query(
        `SELECT student_id, subject_id, total, grade FROM subject_results
         WHERE school_id = ${school} AND session_id = $1 AND class_id = $2`,
        [sessionId, classId]
      ),
    ]);
    const scores = new Map();
    for (const row of results.rows) {
      const key = String(row.student_id);
      if (!scores.has(key)) scores.set(key, {});
      scores.get(key)[String(row.subject_id)] = { total: row.total === null ? null : Number(row.total), grade: row.grade };
    }
    return res.json({
      subjects: subjects.rows,
      students: students.rows.map((student) => ({ ...student, scores: scores.get(String(student.student_id)) || {} })),
    });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to load the broadsheet");
  }
});

// Attendance is kept by the class (form) teacher, the owner or the admin.
app.get("/api/dashboard/attendance", async (req, res) => {
  const sessionId = requiredAcademicId(req.query.session_id);
  const classId = requiredAcademicId(req.query.class_id);
  if (!sessionId || !classId) return res.status(400).json({ error: "session_id and class_id are required" });
  try {
    const scope = await teacherScope(req);
    if (scope && !scope.isFormTeacher(classId)) return notAssigned(res);
    const school = tenantIdSql(req);
    const { rows } = await pool.query(
      `SELECT s.id AS student_id, s.admission_number, s.first_name, s.last_name,
              a.times_present, a.times_school_opened
       FROM students s
       LEFT JOIN student_attendance a ON a.student_id = s.id AND a.session_id = $1 AND a.school_id = s.school_id
       WHERE s.school_id = ${school} AND s.current_class_id = $2 AND s.status = 'active'
       ORDER BY s.last_name, s.first_name`,
      [sessionId, classId]
    );
    return res.json({ students: rows });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to load attendance");
  }
});

app.get("/api/dashboard/class-print-roster", async (req, res) => {
  const classId = requiredAcademicId(req.query.class_id);
  const sessionId = requiredAcademicId(req.query.session_id);
  if (!classId || !sessionId) return res.status(400).json({ error: "class_id and session_id are required" });
  try {
    const scope = await teacherScope(req);
    if (scope && !scope.classIds.has(String(classId))) return notAssigned(res);
    const { rows } = await pool.query(
      `SELECT id, admission_number, first_name, last_name
       FROM students
       WHERE school_id = ${tenantIdSql(req)} AND current_class_id = $1 AND status = 'active'
       ORDER BY last_name, first_name, admission_number`,
      [classId]
    );
    const session = await pool.query(
      `SELECT id, session_name, term FROM academic_sessions
       WHERE id = $1 AND school_id = ${tenantIdSql(req)}`,
      [sessionId]
    );
    if (!session.rows.length) return res.status(404).json({ error: "Term not found" });
    return res.json({ students: rows, session: session.rows[0] });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to load class print roster");
  }
});

app.post("/api/dashboard/attendance", async (req, res) => {
  const body = req.body;
  if (!isObjectBody(body) || hasUnexpectedFields(body, new Set(["session_id", "class_id", "rows"]))) {
    return res.status(400).json({ error: "Invalid attendance fields" });
  }
  const sessionId = requiredAcademicId(body.session_id);
  const classId = requiredAcademicId(body.class_id);
  if (!sessionId || !classId) return res.status(400).json({ error: "session_id and class_id are required" });
  if (!Array.isArray(body.rows) || body.rows.length === 0 || body.rows.length > 500) {
    return res.status(400).json({ error: "Send attendance for at least one student" });
  }
  const entries = [];
  for (const row of body.rows) {
    const studentId = requiredAcademicId(row && row.student_id);
    const present = Number(row && row.times_present);
    const opened = Number(row && row.times_school_opened);
    if (!studentId) return res.status(400).json({ error: "Each row needs a valid student" });
    if (!Number.isInteger(present) || !Number.isInteger(opened) || present < 0 || opened < 0 || present > 1000 || opened > 1000) {
      return res.status(400).json({ error: "Attendance counts must be whole numbers" });
    }
    if (present > opened) return res.status(400).json({ error: "Times present cannot be more than times school opened" });
    entries.push({ studentId, present, opened });
  }
  const client = await pool.connect();
  try {
    const scope = await teacherScope(req);
    if (scope && !scope.isFormTeacher(classId)) return notAssigned(res);
    const school = tenantIdSql(req);
    const members = await client.query(
      `SELECT id FROM students WHERE school_id = ${school} AND current_class_id = $1 AND id = ANY($2::bigint[])`,
      [classId, entries.map((entry) => entry.studentId)]
    );
    if (members.rows.length !== new Set(entries.map((entry) => entry.studentId)).size) {
      return res.status(400).json({ error: "Some students are not in this class" });
    }
    await client.query("BEGIN");
    for (const entry of entries) {
      await client.query(
        `INSERT INTO student_attendance (school_id, session_id, student_id, times_present, times_school_opened, recorded_by_staff_id)
         VALUES (${school}, $1, $2, $3, $4, $5)
         ON CONFLICT (school_id, session_id, student_id)
         DO UPDATE SET times_present = EXCLUDED.times_present, times_school_opened = EXCLUDED.times_school_opened,
           recorded_by_staff_id = EXCLUDED.recorded_by_staff_id, updated_at = NOW()`,
        [sessionId, entry.studentId, entry.present, entry.opened, req.actor.staffId]
      );
    }
    await client.query("COMMIT");
    return res.json({ ok: true, saved: entries.length });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    return handleAcademicError(res, err, "Failed to save attendance");
  } finally {
    client.release();
  }
});

// A printable-style term summary for one student, limited to the classes the teacher handles.
app.get("/api/dashboard/term-report", async (req, res) => {
  const studentId = requiredAcademicId(req.query.student_id);
  const sessionId = requiredAcademicId(req.query.session_id);
  if (!studentId || !sessionId) return res.status(400).json({ error: "student_id and session_id are required" });
  try {
    const school = tenantIdSql(req);
    const student = await pool.query(
      `SELECT s.id, s.admission_number, s.first_name, s.last_name, s.current_class_id, s.sex, s.date_of_birth,
              s.house_address, s.passport_photo_url, c.name AS class_name, c.level AS class_level, c.section AS class_section
       FROM students s
       LEFT JOIN classes c ON c.id = s.current_class_id AND c.school_id = s.school_id
       WHERE s.id = $1 AND s.school_id = ${school}`,
      [studentId]
    );
    if (!student.rows.length) return res.status(404).json({ error: "Student not found" });
    const scope = await teacherScope(req);
    if (scope && !scope.classIds.has(String(student.rows[0].current_class_id))) return notAssigned(res);
    const [subjects, attendance, ratings, note, schoolRow, termRow, classSummary] = await Promise.all([
      pool.query(
        `SELECT sub.id AS subject_id, sub.name AS subject_name, r.ca1, r.ca2, r.exam, r.total, r.grade, r.comment
         FROM (
           SELECT DISTINCT subject_id FROM class_subjects
           WHERE school_id = ${school} AND class_id = $3
           UNION
           SELECT DISTINCT subject_id FROM subject_results
           WHERE school_id = ${school} AND student_id = $1 AND session_id = $2
         ) assigned
         JOIN subjects sub ON sub.id = assigned.subject_id AND sub.school_id = ${school}
         LEFT JOIN subject_results r ON r.school_id = ${school} AND r.student_id = $1
           AND r.session_id = $2 AND r.class_id = $3 AND r.subject_id = assigned.subject_id
         ORDER BY sub.name`,
        [studentId, sessionId, student.rows[0].current_class_id]),
      pool.query(
        `SELECT times_present, times_school_opened FROM student_attendance
         WHERE school_id = ${school} AND student_id = $1 AND session_id = $2`, [studentId, sessionId]),
      pool.query(
        `SELECT domain, trait, rating FROM student_skill_records
         WHERE school_id = ${school} AND student_id = $1 AND session_id = $2`, [studentId, sessionId]),
      pool.query(
        `SELECT strengths FROM student_term_notes WHERE school_id = ${school} AND student_id = $1 AND session_id = $2`,
        [studentId, sessionId]),
      pool.query(`SELECT name, home_page, portal_page FROM schools WHERE id = ${school}`),
      pool.query(
        `SELECT id, session_name, term FROM academic_sessions WHERE id = $1 AND school_id = ${school}`,
        [sessionId]
      ),
      pool.query(
        `SELECT student_id, AVG(total) AS average
         FROM subject_results
         WHERE school_id = ${school} AND session_id = $1 AND class_id = $2 AND total IS NOT NULL
         GROUP BY student_id
         ORDER BY average DESC`,
        [sessionId, student.rows[0].current_class_id]
      ),
    ]);
    const totals = subjects.rows.map((row) => Number(row.total)).filter(Number.isFinite);
    const overallTotal = totals.reduce((sum, value) => sum + value, 0);
    const averages = classSummary.rows.map((row) => Number(row.average));
    const position = classSummary.rows.findIndex((row) => String(row.student_id) === String(studentId)) + 1;
    const settings = schoolRow.rows[0]?.home_page || schoolRow.rows[0]?.portal_page || {};
    const subjectRows = subjects.rows.map((row) => ({
      ...row,
      average: row.total === null ? null : Number(row.total),
      position: row.total === null ? null : position,
    }));
    return res.json({
      student: student.rows[0],
      student_class: {
        name: [student.rows[0].class_level, student.rows[0].class_name, student.rows[0].class_section].filter(Boolean).join(" "),
      },
      term: termRow.rows[0] || null,
      subjects: subjectRows,
      summary: {
        overall_total: overallTotal,
        overall_average: totals.length ? Number((overallTotal / totals.length).toFixed(2)) : 0,
        position: position || null,
        class_average: averages.length ? Number((averages.reduce((sum, value) => sum + value, 0) / averages.length).toFixed(2)) : 0,
      },
      school: {
        name: schoolRow.rows[0]?.name || "",
        motto: settings.motto || settings.tagline || "",
        address: settings.address || "",
        contact: settings.contact || "",
        logo_url: settings.logo_url || "",
        accent_color: settings.accent_color || settings.primary_color || "#d4af37",
        principal_name: settings.principal_name || "",
        principal_signature_url: settings.principal_signature_url || "",
        next_term_resumption_date: settings.next_term_resumption_date || "",
      },
      attendance: attendance.rows[0] || null,
      ratings: ratings.rows,
      strengths: note.rows[0]?.strengths || "",
    });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to load term report");
  }
});

app.get("/api/dashboard/assessments", async (req, res) => {
  try {
    const scope = await teacherScope(req);
    const { rows } = await pool.query(
      `SELECT a.id, a.class_id, c.name AS class_name, a.subject_id, sub.name AS subject_name,
              a.session_id, ses.session_name, ses.term, a.created_by_staff_id,
              a.title, a.type, a.max_score, a.created_at
       FROM assessments a
       JOIN classes c ON c.id = a.class_id AND c.school_id = a.school_id
       JOIN subjects sub ON sub.id = a.subject_id AND sub.school_id = a.school_id
       JOIN academic_sessions ses ON ses.id = a.session_id AND ses.school_id = a.school_id
       WHERE a.school_id = ${tenantIdSql(req)}${teacherAssessmentFilter(scope, "a.class_id", "a.subject_id")}
       ORDER BY a.created_at DESC, a.id DESC`
    );
    return res.json({ assessments: rows });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to load assessments");
  }
});

app.post("/api/dashboard/assessments", async (req, res) => {
  const body = req.body;
  const fields = new Set(["class_id", "subject_id", "session_id", "created_by_staff_id", "title", "type", "max_score"]);
  if (!isObjectBody(body) || hasUnexpectedFields(body, fields)) {
    return res.status(400).json({ error: "Invalid assessment fields" });
  }
  const classId = requiredAcademicId(body.class_id);
  const subjectId = requiredAcademicId(body.subject_id);
  const sessionId = requiredAcademicId(body.session_id);
  const createdByStaffId = requiredAcademicId(body.created_by_staff_id);
  const title = requiredProfileText(body.title);
  const type = requiredProfileText(body.type);
  const maxScore = validAcademicScore(body.max_score);
  if (
    !classId || !subjectId || !sessionId || !createdByStaffId ||
    !title || !ASSESSMENT_TYPES.has(type) || maxScore === null || maxScore <= 0
  ) {
    return res.status(400).json({ error: "Assessment references, title, type, and positive max_score are required" });
  }

  try {
    const scope = await teacherScope(req);
    if (scope && !scope.canTeach(classId, subjectId)) return notAssigned(res);
    const { rows } = await pool.query(
      `INSERT INTO assessments
        (class_id, subject_id, session_id, created_by_staff_id, title, type, max_score, school_id)
       SELECT $1, $2, $3, $4, $5, $6, $7, ${tenantIdSql(req)}
       WHERE EXISTS (SELECT 1 FROM classes WHERE id = $1 AND school_id = ${tenantIdSql(req)})
         AND EXISTS (SELECT 1 FROM subjects WHERE id = $2 AND school_id = ${tenantIdSql(req)})
         AND EXISTS (SELECT 1 FROM academic_sessions WHERE id = $3 AND school_id = ${tenantIdSql(req)})
         AND EXISTS (SELECT 1 FROM staff WHERE id = $4 AND school_id = ${tenantIdSql(req)})
       RETURNING *`,
      [classId, subjectId, sessionId, createdByStaffId, title, type, maxScore]
    );
    if (!rows.length) return res.status(404).json({ error: "One or more assessment references were not found" });
    return res.status(201).json({ assessment: rows[0] });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to create assessment");
  }
});

app.get("/api/dashboard/scores", async (req, res) => {
  const conditions = [];
  const values = [];
  for (const [parameter, column] of [["assessment_id", "ss.assessment_id"], ["student_id", "ss.student_id"]]) {
    if (req.query[parameter] === undefined) continue;
    const id = requiredAcademicId(req.query[parameter]);
    if (!id) return res.status(400).json({ error: `${parameter} must be a positive id` });
    values.push(id);
    conditions.push(`${column} = $${values.length}`);
  }
  conditions.push(`ss.school_id = ${tenantIdSql(req)}`);
  try {
    const scope = await teacherScope(req);
    const where = `WHERE ${conditions.join(" AND ")}${teacherAssessmentFilter(scope, "a.class_id", "a.subject_id")}`;
    const [scoresResult, scaleResult] = await Promise.all([
      pool.query(
      `SELECT ss.*, st.admission_number, st.first_name, st.last_name,
              a.title AS assessment_title, a.type AS assessment_type, a.max_score,
              a.session_id, ses.session_name, ses.term
       FROM student_scores ss
       JOIN students st ON st.id = ss.student_id AND st.school_id = ss.school_id
       JOIN assessments a ON a.id = ss.assessment_id AND a.school_id = ss.school_id
       JOIN academic_sessions ses ON ses.id = a.session_id AND ses.school_id = a.school_id
       ${where}
       ORDER BY ss.created_at DESC, ss.id DESC`,
      values
      ),
      pool.query(`SELECT grading_scale FROM schools WHERE id = ${tenantIdSql(req)}`),
    ]);
    const scale = grading.publicGradingScale(scaleResult.rows[0]?.grading_scale);
    const scores = scoresResult.rows.map((row) => {
      const computed = grading.gradeForScore(row.score, row.max_score, scale);
      return {
        ...row,
        ...computed,
        grade: row.grade_override || computed.grade,
        suggested_comment: computed.suggested_comment,
        remark: row.remark || computed.suggested_comment,
      };
    });
    return res.json({ scores });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to load scores");
  }
});

app.post("/api/dashboard/scores", async (req, res) => {
  const body = req.body;
  const fields = new Set(["assessment_id", "student_id", "score", "remark", "grade_override", "recorded_by_staff_id"]);
  if (!isObjectBody(body) || hasUnexpectedFields(body, fields)) {
    return res.status(400).json({ error: "Invalid score fields" });
  }
  const assessmentId = requiredAcademicId(body.assessment_id);
  const studentId = requiredAcademicId(body.student_id);
  const recordedByStaffId = requiredAcademicId(body.recorded_by_staff_id);
  const score = validAcademicScore(body.score);
  const remark = optionalProfileText(body.remark);
  const gradeOverride = body.grade_override === undefined || body.grade_override === null
    ? { valid: true, value: null }
    : optionalProfileText(body.grade_override);
  if (
    !assessmentId || !studentId || !recordedByStaffId ||
    score === null || score < 0 || !remark.valid || !gradeOverride.valid ||
    (remark.value && remark.value.length > 500) ||
    (gradeOverride.value && gradeOverride.value.length > 12)
  ) {
    return res.status(400).json({ error: "Assessment, student, staff, and a non-negative score are required" });
  }

  try {
    const [assessmentResult, studentResult, scaleResult] = await Promise.all([
      pool.query(`SELECT id, class_id, subject_id, max_score FROM assessments WHERE id = $1 AND school_id = ${tenantIdSql(req)}`, [assessmentId]),
      pool.query(`SELECT id, current_class_id FROM students WHERE id = $1 AND school_id = ${tenantIdSql(req)}`, [studentId]),
      pool.query(`SELECT grading_scale FROM schools WHERE id = ${tenantIdSql(req)}`),
    ]);
    if (!assessmentResult.rows.length) return res.status(404).json({ error: "Assessment not found" });
    if (!studentResult.rows.length) return res.status(404).json({ error: "Student not found" });
    const assessment = assessmentResult.rows[0];
    const student = studentResult.rows[0];
    const scope = await teacherScope(req);
    if (scope && !scope.canTeach(assessment.class_id, assessment.subject_id)) return notAssigned(res);
    if (Number(student.current_class_id) !== Number(assessment.class_id)) {
      return res.status(400).json({ error: "Student is not assigned to the assessment class" });
    }
    if (score > Number(assessment.max_score)) {
      return res.status(400).json({ error: "Score cannot exceed the assessment max_score" });
    }
    const scale = grading.publicGradingScale(scaleResult.rows[0]?.grading_scale);
    const suggested = grading.gradeForScore(score, assessment.max_score, scale);
    const savedRemark = remark.value;

    const { rows } = await pool.query(
      `INSERT INTO student_scores (assessment_id, student_id, score, remark, grade_override, recorded_by_staff_id, school_id)
       SELECT $1, $2, $3, $4, $5, $6, ${tenantIdSql(req)}
       WHERE EXISTS (SELECT 1 FROM staff WHERE id = $6 AND school_id = ${tenantIdSql(req)})
       ON CONFLICT (assessment_id, student_id)
       DO UPDATE SET score = EXCLUDED.score,
                     remark = EXCLUDED.remark,
                     grade_override = EXCLUDED.grade_override,
                     recorded_by_staff_id = EXCLUDED.recorded_by_staff_id,
                     updated_at = NOW()
       RETURNING *`,
      [assessmentId, studentId, score, savedRemark, gradeOverride.value, recordedByStaffId]
    );
    if (!rows.length) return res.status(404).json({ error: "Recording staff member not found" });
    return res.status(200).json({
      score: {
        ...rows[0],
        ...suggested,
        grade: gradeOverride.value || suggested.grade,
        suggested_comment: suggested.suggested_comment,
        remark: savedRemark || suggested.suggested_comment,
      },
    });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to record score");
  }
});

app.get("/api/dashboard/students/:id/results", async (req, res) => {
  const studentId = requiredAcademicId(req.params.id);
  if (!studentId) return res.status(400).json({ error: "Invalid student id" });
  let sessionId = null;
  if (req.query.session_id !== undefined) {
    sessionId = requiredAcademicId(req.query.session_id);
    if (!sessionId) return res.status(400).json({ error: "session_id must be a positive id" });
  }

  try {
    const studentResult = await pool.query(
      `SELECT id, admission_number, first_name, last_name, current_class_id
       FROM students WHERE id = $1 AND school_id = ${tenantIdSql(req)}`,
      [studentId]
    );
    if (!studentResult.rows.length) return res.status(404).json({ error: "Student not found" });
    const scope = await teacherScope(req);
    if (scope && !scope.isFormTeacher(studentResult.rows[0].current_class_id)) return notAssigned(res);
    const values = [studentId];
    const sessionCondition = sessionId ? " AND a.session_id = $2" : "";
    if (sessionId) values.push(sessionId);
    const [resultsResult, scaleResult] = await Promise.all([
      pool.query(
      `SELECT ss.id AS student_score_id, ss.assessment_id, a.title AS assessment_title,
              a.type AS assessment_type, a.max_score, ss.score, ss.remark, ss.grade_override, ss.created_at,
              sub.id AS subject_id, sub.name AS subject_name, sub.code AS subject_code,
              ses.id AS session_id, ses.session_name, ses.term
       FROM student_scores ss
       JOIN assessments a ON a.id = ss.assessment_id AND a.school_id = ss.school_id
       JOIN subjects sub ON sub.id = a.subject_id AND sub.school_id = a.school_id
       JOIN academic_sessions ses ON ses.id = a.session_id AND ses.school_id = a.school_id
       WHERE ss.student_id = $1 AND ss.school_id = ${tenantIdSql(req)}${sessionCondition}
       ORDER BY ses.created_at DESC, sub.name, a.created_at, a.id`,
      values
      ),
      pool.query(`SELECT grading_scale FROM schools WHERE id = ${tenantIdSql(req)}`),
    ]);
    const scale = grading.publicGradingScale(scaleResult.rows[0]?.grading_scale);
    let totalScore = 0;
    let totalMaxScore = 0;
    const results = resultsResult.rows.map((row) => {
      const score = Number(row.score);
      const maxScore = Number(row.max_score);
      totalScore += score;
      totalMaxScore += maxScore;
      const computed = grading.gradeForScore(score, maxScore, scale);
      return {
        ...row,
        ...computed,
        grade: row.grade_override || computed.grade,
        suggested_comment: computed.suggested_comment,
        remark: row.remark || computed.suggested_comment,
      };
    });
    return res.json({
      student: studentResult.rows[0],
      results,
      summary: {
        assessment_count: results.length,
        total_score: Number(totalScore.toFixed(2)),
        total_max_score: Number(totalMaxScore.toFixed(2)),
        percentage: totalMaxScore ? Number(((totalScore / totalMaxScore) * 100).toFixed(2)) : 0,
      },
    });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to load student results");
  }
});

app.get("/api/dashboard/questions", async (req, res) => {
  try {
    const scope = await teacherScope(req);
    const { rows } = await pool.query(
      `SELECT q.*, c.name AS class_name, sub.name AS subject_name, ses.session_name, ses.term
       FROM question_bank q
       JOIN classes c ON c.id = q.class_id AND c.school_id = q.school_id
       JOIN subjects sub ON sub.id = q.subject_id AND sub.school_id = q.school_id
       JOIN academic_sessions ses ON ses.id = q.session_id AND ses.school_id = q.school_id
       WHERE q.school_id = ${tenantIdSql(req)}${teacherAssessmentFilter(scope, "q.class_id", "q.subject_id")}
       ORDER BY q.created_at DESC, q.id DESC`
    );
    return res.json({ questions: rows });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to load questions");
  }
});

app.post("/api/dashboard/questions", async (req, res) => {
  const body = req.body;
  const fields = new Set([
    "class_id", "subject_id", "session_id", "assessment_type",
    "question_text", "options_json", "correct_answer", "created_by_staff_id",
  ]);
  if (!isObjectBody(body) || hasUnexpectedFields(body, fields)) {
    return res.status(400).json({ error: "Invalid question fields" });
  }
  const classId = requiredAcademicId(body.class_id);
  const subjectId = requiredAcademicId(body.subject_id);
  const sessionId = requiredAcademicId(body.session_id);
  const createdByStaffId = requiredAcademicId(body.created_by_staff_id);
  const assessmentType = requiredProfileText(body.assessment_type);
  const questionText = requiredProfileText(body.question_text);
  const correctAnswer = requiredProfileText(body.correct_answer);
  const options = body.options_json === undefined ? [] : body.options_json;
  if (
    !classId || !subjectId || !sessionId || !createdByStaffId ||
    !ASSESSMENT_TYPES.has(assessmentType) || !questionText || !correctAnswer ||
    !Array.isArray(options) || !options.every((option) => typeof option === "string" && option.trim())
  ) {
    return res.status(400).json({ error: "Question references, type, text, answer, and valid options are required" });
  }

  try {
    const scope = await teacherScope(req);
    if (scope && !scope.canTeach(classId, subjectId)) return notAssigned(res);
    const { rows } = await pool.query(
      `INSERT INTO question_bank
        (class_id, subject_id, session_id, assessment_type, question_text, options_json, correct_answer, created_by_staff_id, school_id)
       SELECT $1, $2, $3, $4, $5, $6::jsonb, $7, $8, ${tenantIdSql(req)}
       WHERE EXISTS (SELECT 1 FROM classes WHERE id = $1 AND school_id = ${tenantIdSql(req)})
         AND EXISTS (SELECT 1 FROM subjects WHERE id = $2 AND school_id = ${tenantIdSql(req)})
         AND EXISTS (SELECT 1 FROM academic_sessions WHERE id = $3 AND school_id = ${tenantIdSql(req)})
         AND EXISTS (SELECT 1 FROM staff WHERE id = $8 AND school_id = ${tenantIdSql(req)})
       RETURNING *`,
      [classId, subjectId, sessionId, assessmentType, questionText, JSON.stringify(options), correctAnswer, createdByStaffId]
    );
    if (!rows.length) return res.status(404).json({ error: "One or more question references were not found" });
    return res.status(201).json({ question: rows[0] });
  } catch (err) {
    return handleAcademicError(res, err, "Failed to create question");
  }
});

function parseReportingDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value ? null : value;
}

function getReportingFilters(query) {
  const sessionId = query.session_id === undefined ? null : requiredAcademicId(query.session_id);
  const from = query.from === undefined ? null : parseReportingDate(query.from);
  const to = query.to === undefined ? null : parseReportingDate(query.to);
  if (query.session_id !== undefined && sessionId === null) return { error: "session_id must be a positive id" };
  if (query.from !== undefined && from === null) return { error: "from must be a valid YYYY-MM-DD date" };
  if (query.to !== undefined && to === null) return { error: "to must be a valid YYYY-MM-DD date" };
  if (from && to && from > to) return { error: "from must be on or before to" };
  return { filters: { session_id: sessionId, from, to } };
}

function appendReportDateFilters(column, filters, values, conditions) {
  if (filters.from) {
    values.push(filters.from);
    conditions.push(`${column} >= ($${values.length}::date::timestamp AT TIME ZONE 'UTC')`);
  }
  if (filters.to) {
    values.push(filters.to);
    conditions.push(`${column} < (($${values.length}::date + INTERVAL '1 day') AT TIME ZONE 'UTC')`);
  }
}

function csvCell(value) {
  let text = value === null || value === undefined ? "" : String(value);
  if (/^[\t\r ]*[=+\-@]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

function toCsv(rows) {
  return rows.map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

function overviewCsvRows(report) {
  const rows = [["section", "metric", "dimension", "value"]];
  const add = (section, metric, dimension, value) => rows.push([section, metric, dimension || "", value ?? ""]);
  add("students", "total", "", report.students.total);
  add("students", "active", "", report.students.active);
  for (const item of report.students.by_class) {
    add("students", "by_class", `${item.level || ""} ${item.name}`.trim(), `total=${item.total}; active=${item.active}`);
  }
  add("staff", "by_role", "total", report.staff.total);
  for (const item of report.staff.by_role) add("staff", "by_role", item.role, `total=${item.total}; active=${item.active}`);
  add("payments", "ticket_count", "", report.payments.ticket_count);
  for (const item of report.payments.total_amount_by_currency) {
    add("payments", "total_amount", item.currency, `${item.count} tickets; ${item.amount}`);
  }
  for (const [status, count] of Object.entries(report.payments.by_status)) add("payments", "status", status, count);
  add("ledger", "entry_count", "", report.ledger.entry_count);
  for (const item of report.ledger.total_amount_by_currency) {
    add("ledger", "total_amount", item.currency, `${item.count} entries; ${item.amount}`);
  }
  add("store", "issuance_count_in_period", "", report.store.issuance_count);
  add("store", "quantity_issued_in_period", "", report.store.quantity_issued_in_period);
  for (const [status, count] of Object.entries(report.store.ledger_items_by_status)) add("store", "ledger_item_status", status, count);
  add("receipts", "dispatch_count", "", report.receipts.dispatch_count);
  for (const [status, count] of Object.entries(report.receipts.by_status)) add("receipts", "status", status, count);
  add("receipts", "dry_run_count", "", report.receipts.dry_run_count);
  add("receipts", "provider_attempt_count", "", report.receipts.provider_attempt_count);
  add("academics", "subject_count", "", report.academics.subject_count);
  add("academics", "assessment_count", "", report.academics.assessment_count);
  add("academics", "recorded_score_count", "", report.academics.recorded_score_count);
  add("academics", "average_score_percentage", "", report.academics.average_score_percentage);
  add("academics", "weighted_score_percentage", "", report.academics.weighted_score_percentage);
  return rows;
}

function reconciliationCsvRows(report) {
  const rows = [[
    "flag_type", "record_type", "record_id", "related_id", "reference",
    "student_id", "recorded_by_staff_id", "details",
  ]];
  for (const row of report.flags.tickets_missing_receipt_dispatches) {
    rows.push([
      "ticket_missing_receipt_dispatch", "payment_ticket", row.ticket_id, "",
      row.payment_reference, "", "", `created_at=${row.created_at}; status=${row.status}`,
    ]);
  }
  for (const row of report.flags.ledger_rows_missing_links) {
    rows.push([
      "ledger_missing_link", "ledger_entry", row.id, row.payment_reference,
      row.receipt_reference, row.student_id, row.recorded_by_staff_id,
      `student_id_missing=${row.student_id === null}; recorded_by_staff_id_missing=${row.recorded_by_staff_id === null}`,
    ]);
  }
  for (const row of report.flags.store_issuance_rows_missing_links) {
    rows.push([
      "store_issuance_missing_link", "store_issuance", row.id, row.ledger_entry_id,
      row.item_name, row.student_id, row.recorded_by_staff_id,
      `student_id_missing=${row.student_id === null}; recorded_by_staff_id_missing=${row.recorded_by_staff_id === null}`,
    ]);
  }
  for (const row of report.flags.students_missing_active_assessment_scores) {
    rows.push([
      "active_assessment_score_missing", "student_assessment", row.student_id, row.assessment_id,
      row.admission_number, row.student_id, "", `${row.first_name} ${row.last_name}; ${row.assessment_title}; ${row.session_name} ${row.term}`,
    ]);
  }
  return rows;
}

function handleReportingError(res, error, action) {
  console.error(`${action} failed`, { code: error.code || "unknown" });
  return res.status(500).json({ error: action });
}

app.get("/api/dashboard/overview", async (req, res) => {
  const parsedFilters = getReportingFilters(req.query);
  if (parsedFilters.error) return res.status(400).json({ error: parsedFilters.error });
  const filters = parsedFilters.filters;
  const format = req.query.format || "json";
  if (format !== "json" && format !== "csv") return res.status(400).json({ error: "format must be json or csv" });

  const ticketValues = [];
  const ticketConditions = [`t.school_id = ${tenantIdSql(req)}`];
  const ledgerValues = [];
  const ledgerConditions = [`le.school_id = ${tenantIdSql(req)}`];
  const issuanceValues = [];
  const issuanceConditions = [`si.school_id = ${tenantIdSql(req)}`];
  const storeItemValues = [];
  const storeItemConditions = [`le.school_id = ${tenantIdSql(req)}`];
  const receiptValues = [];
  const receiptConditions = [`rd.school_id = ${tenantIdSql(req)}`];
  const subjectValues = [];
  const subjectConditions = [`school_id = ${tenantIdSql(req)}`];
  const assessmentValues = [];
  const assessmentConditions = [`a.school_id = ${tenantIdSql(req)}`];
  const scoreValues = [];
  const scoreConditions = [`ss.school_id = ${tenantIdSql(req)}`];
  appendReportDateFilters("t.created_at", filters, ticketValues, ticketConditions);
  appendReportDateFilters("le.created_at", filters, ledgerValues, ledgerConditions);
  appendReportDateFilters("si.issued_at", filters, issuanceValues, issuanceConditions);
  appendReportDateFilters("le.created_at", filters, storeItemValues, storeItemConditions);
  appendReportDateFilters("rd.created_at", filters, receiptValues, receiptConditions);
  appendReportDateFilters("created_at", filters, subjectValues, subjectConditions);
  appendReportDateFilters("a.created_at", filters, assessmentValues, assessmentConditions);
  appendReportDateFilters("ss.created_at", filters, scoreValues, scoreConditions);
  if (filters.session_id !== null) {
    assessmentValues.push(filters.session_id);
    assessmentConditions.push(`a.session_id = $${assessmentValues.length}`);
    scoreValues.push(filters.session_id);
    scoreConditions.push(`a.session_id = $${scoreValues.length}`);
  }
  const whereClause = (conditions) => conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  try {
    const [
      studentTotalsResult,
      studentsByClassResult,
      staffByRoleResult,
      paymentsResult,
      ledgerResult,
      storeItemsResult,
      issuancesResult,
      receiptsResult,
      subjectsResult,
      assessmentsResult,
      scoresResult,
    ] = await Promise.all([
      pool.query(
        `SELECT COUNT(*)::bigint AS total,
                COUNT(*) FILTER (WHERE status = 'active')::bigint AS active
         FROM students
         WHERE school_id = ${tenantIdSql(req)}`
      ),
      pool.query(
        `SELECT c.id AS class_id, c.name, c.level, c.section,
                COUNT(s.id)::bigint AS total,
                COUNT(s.id) FILTER (WHERE s.status = 'active')::bigint AS active
         FROM classes c
         LEFT JOIN students s ON s.current_class_id = c.id AND s.school_id = c.school_id
         WHERE c.school_id = ${tenantIdSql(req)}
         GROUP BY c.id, c.name, c.level, c.section
         UNION ALL
         SELECT NULL::bigint AS class_id, 'Unassigned'::text AS name, NULL::text AS level, NULL::text AS section,
                COUNT(*)::bigint AS total,
                COUNT(*) FILTER (WHERE status = 'active')::bigint AS active
         FROM students
         WHERE school_id = ${tenantIdSql(req)} AND current_class_id IS NULL
         HAVING COUNT(*) > 0
         ORDER BY level NULLS LAST, name, section NULLS FIRST`
      ),
      pool.query(
        `SELECT role, COUNT(*)::bigint AS total,
                COUNT(*) FILTER (WHERE status = 'active')::bigint AS active
         FROM staff
         WHERE school_id = ${tenantIdSql(req)}
         GROUP BY role
         ORDER BY role`
      ),
      pool.query(
        `WITH grouped AS (
           SELECT currency, status, COUNT(*)::bigint AS status_count, SUM(amount_paid) AS status_amount
           FROM payment_tickets t
           ${whereClause(ticketConditions)}
           GROUP BY currency, status
         )
         SELECT currency, status, status_count, status_amount,
                SUM(status_count) OVER (PARTITION BY currency) AS currency_count,
                SUM(status_amount) OVER (PARTITION BY currency) AS currency_total
         FROM grouped
         ORDER BY currency, status`,
        ticketValues
      ),
      pool.query(
        `SELECT currency, COUNT(*)::bigint AS entry_count,
                COALESCE(SUM(amount), 0)::text AS total_amount
         FROM ledger_entries le
         ${whereClause(ledgerConditions)}
         GROUP BY currency
         ORDER BY currency`,
        ledgerValues
      ),
      pool.query(
        `WITH ledger_items AS (
           SELECT le.id, le.quantity, COALESCE(SUM(si.issued_quantity), 0) AS issued_quantity
           FROM ledger_entries le
           LEFT JOIN store_issuances si ON si.ledger_entry_id = le.id AND si.school_id = le.school_id
           ${whereClause(storeItemConditions)}
           GROUP BY le.id, le.quantity
         )
         SELECT COUNT(*)::bigint AS item_count,
                COUNT(*) FILTER (WHERE issued_quantity = 0)::bigint AS pending,
                COUNT(*) FILTER (WHERE issued_quantity > 0 AND issued_quantity < quantity)::bigint AS partial,
                COUNT(*) FILTER (WHERE issued_quantity >= quantity)::bigint AS issued,
                COALESCE(SUM(quantity), 0)::text AS quantity_sold,
                COALESCE(SUM(issued_quantity), 0)::text AS quantity_issued
         FROM ledger_items`,
        storeItemValues
      ),
      pool.query(
        `SELECT COUNT(*)::bigint AS issuance_count,
                COALESCE(SUM(issued_quantity), 0)::text AS quantity_issued
         FROM store_issuances si
         ${whereClause(issuanceConditions)}`,
        issuanceValues
      ),
      pool.query(
        `SELECT channel, status, COUNT(*)::bigint AS dispatch_count,
                COUNT(*) FILTER (WHERE COALESCE(error_message, '') LIKE 'Dry run:%')::bigint AS dry_run_count,
                COUNT(*) FILTER (WHERE COALESCE(error_message, '') NOT LIKE 'Dry run:%')::bigint AS provider_attempt_count
         FROM receipt_dispatches rd
         ${whereClause(receiptConditions)}
         GROUP BY channel, status
         ORDER BY channel, status`,
        receiptValues
      ),
      pool.query(
        `SELECT COUNT(*)::bigint AS subject_count
         FROM subjects
         ${whereClause(subjectConditions)}`,
        subjectValues
      ),
      pool.query(
        `SELECT type, COUNT(*)::bigint AS assessment_count
         FROM assessments a
         ${whereClause(assessmentConditions)}
         GROUP BY type
         ORDER BY type`,
        assessmentValues
      ),
      pool.query(
        `SELECT COUNT(*)::bigint AS recorded_score_count,
                COALESCE(ROUND(AVG((ss.score / a.max_score) * 100), 2), 0)::float8 AS average_score_percentage,
                COALESCE(ROUND(SUM(ss.score) / NULLIF(SUM(a.max_score), 0) * 100, 2), 0)::float8 AS weighted_score_percentage,
                COALESCE(SUM(ss.score), 0)::text AS total_score,
                COALESCE(SUM(a.max_score), 0)::text AS total_possible_score
         FROM student_scores ss
         JOIN assessments a ON a.id = ss.assessment_id AND a.school_id = ss.school_id
         ${whereClause(scoreConditions)}`,
        scoreValues
      ),
    ]);

    const paymentGroups = paymentsResult.rows;
    const paymentCurrencies = new Map();
    const paymentStatuses = {};
    for (const row of paymentGroups) {
      if (!paymentCurrencies.has(row.currency)) {
        paymentCurrencies.set(row.currency, {
          currency: row.currency,
          count: Number(row.currency_count),
          amount: String(row.currency_total || "0"),
        });
      }
      paymentStatuses[row.status] = (paymentStatuses[row.status] || 0) + Number(row.status_count);
    }
    const ledgerCurrencies = ledgerResult.rows.map((row) => ({
      currency: row.currency,
      count: Number(row.entry_count),
      amount: String(row.total_amount),
    }));
    const staffRoleCounts = new Map(staffByRoleResult.rows.map((row) => [row.role, row]));
    const staffByRole = [...STAFF_ROLES].sort().map((role) => {
      const row = staffRoleCounts.get(role);
      return {
        role,
        total: Number(row?.total || 0),
        active: Number(row?.active || 0),
      };
    });
    const receiptByStatus = { pending: 0, sent: 0, failed: 0 };
    const receiptsByChannel = {};
    let dryRunCount = 0;
    let providerAttemptCount = 0;
    for (const row of receiptsResult.rows) {
      const count = Number(row.dispatch_count);
      receiptByStatus[row.status] = (receiptByStatus[row.status] || 0) + count;
      dryRunCount += Number(row.dry_run_count);
      providerAttemptCount += Number(row.provider_attempt_count);
      receiptsByChannel[row.channel] = (receiptsByChannel[row.channel] || 0) + count;
    }
    const assessmentCounts = { ca: 0, test: 0, exam: 0 };
    for (const row of assessmentsResult.rows) assessmentCounts[row.type] = Number(row.assessment_count);
    const storeItems = storeItemsResult.rows[0] || {};
    const issuanceTotals = issuancesResult.rows[0] || {};
    const scoreTotals = scoresResult.rows[0] || {};
    const report = {
      filters,
      students: {
        total: Number(studentTotalsResult.rows[0]?.total || 0),
        active: Number(studentTotalsResult.rows[0]?.active || 0),
        by_class: studentsByClassResult.rows.map((row) => ({
          class_id: row.class_id === null ? null : Number(row.class_id),
          name: row.name,
          level: row.level,
          section: row.section,
          total: Number(row.total),
          active: Number(row.active),
        })),
      },
      staff: {
        total: staffByRole.reduce((total, row) => total + row.total, 0),
        by_role: staffByRole,
      },
      payments: {
        ticket_count: paymentGroups.reduce((total, row) => total + Number(row.status_count), 0),
        total_amount_by_currency: [...paymentCurrencies.values()],
        by_status: paymentStatuses,
      },
      ledger: {
        entry_count: ledgerCurrencies.reduce((total, row) => total + row.count, 0),
        total_amount_by_currency: ledgerCurrencies,
      },
      store: {
        issuance_count: Number(issuanceTotals.issuance_count || 0),
        quantity_issued_in_period: String(issuanceTotals.quantity_issued || "0"),
        ledger_item_count: Number(storeItems.item_count || 0),
        quantity_sold: String(storeItems.quantity_sold || "0"),
        quantity_issued_for_filtered_items: String(storeItems.quantity_issued || "0"),
        ledger_items_by_status: {
          pending: Number(storeItems.pending || 0),
          partial: Number(storeItems.partial || 0),
          issued: Number(storeItems.issued || 0),
        },
      },
      receipts: {
        dispatch_count: Object.values(receiptByStatus).reduce((total, count) => total + count, 0),
        by_status: receiptByStatus,
        by_channel: receiptsByChannel,
        dry_run_count: dryRunCount,
        provider_attempt_count: providerAttemptCount,
      },
      academics: {
        subject_count: Number(subjectsResult.rows[0]?.subject_count || 0),
        assessment_count: Object.values(assessmentCounts).reduce((total, count) => total + count, 0),
        assessments_by_type: assessmentCounts,
        recorded_score_count: Number(scoreTotals.recorded_score_count || 0),
        average_score_percentage: Number(scoreTotals.average_score_percentage || 0),
        weighted_score_percentage: Number(scoreTotals.weighted_score_percentage || 0),
        total_score: String(scoreTotals.total_score || "0"),
        total_possible_score: String(scoreTotals.total_possible_score || "0"),
      },
    };

    if (format === "csv") {
      res.type("text/csv");
      res.attachment("edubase-overview.csv");
      return res.send(toCsv(overviewCsvRows(report)));
    }
    return res.json(report);
  } catch (err) {
    return handleReportingError(res, err, "Failed to load dashboard overview");
  }
});

app.get("/api/dashboard/reconciliation", async (req, res) => {
  const format = req.query.format || "json";
  if (format !== "json" && format !== "csv") return res.status(400).json({ error: "format must be json or csv" });

  try {
    const [
      ticketsResult,
      ledgerResult,
      issuancesResult,
      missingScoresResult,
    ] = await Promise.all([
      pool.query(
        `SELECT t.id AS ticket_id, t.payment_reference, t.status, t.created_at
         FROM payment_tickets t
        WHERE t.school_id = ${tenantIdSql(req)} AND NOT EXISTS (
          SELECT 1 FROM receipt_dispatches rd
          WHERE rd.ticket_id = t.id AND rd.school_id = t.school_id
         )
         ORDER BY t.created_at DESC, t.id DESC`
      ),
      pool.query(
        `SELECT id, payment_reference, receipt_reference, student_id, recorded_by_staff_id, created_at
         FROM ledger_entries
        WHERE school_id = ${tenantIdSql(req)}
          AND (student_id IS NULL OR recorded_by_staff_id IS NULL)
         ORDER BY created_at DESC, id DESC`
      ),
      pool.query(
        `SELECT id, ledger_entry_id, item_name, student_id, recorded_by_staff_id, issued_at
         FROM store_issuances
        WHERE school_id = ${tenantIdSql(req)}
          AND (student_id IS NULL OR recorded_by_staff_id IS NULL)
         ORDER BY issued_at DESC, id DESC`
      ),
      pool.query(
        `SELECT st.id AS student_id, st.admission_number, st.first_name, st.last_name,
                a.id AS assessment_id, a.title AS assessment_title, ses.session_name, ses.term
         FROM assessments a
         JOIN academic_sessions ses ON ses.id = a.session_id AND ses.school_id = a.school_id AND ses.is_current = TRUE
         JOIN students st ON st.current_class_id = a.class_id AND st.school_id = a.school_id AND st.status = 'active'
         WHERE a.school_id = ${tenantIdSql(req)} AND NOT EXISTS (
           SELECT 1 FROM student_scores ss
           WHERE ss.assessment_id = a.id AND ss.student_id = st.id AND ss.school_id = a.school_id
         )
         ORDER BY ses.session_name, ses.term, a.title, st.last_name, st.first_name`
      ),
    ]);
    const flags = {
      tickets_missing_receipt_dispatches: ticketsResult.rows,
      ledger_rows_missing_links: ledgerResult.rows,
      store_issuance_rows_missing_links: issuancesResult.rows,
      students_missing_active_assessment_scores: missingScoresResult.rows,
    };
    const summary = Object.fromEntries(
      Object.entries(flags).map(([name, rows]) => [name, rows.length])
    );
    summary.total = Object.values(summary).reduce((total, count) => total + count, 0);
    const report = { summary, flags };
    if (format === "csv") {
      res.type("text/csv");
      res.attachment("edubase-reconciliation.csv");
      return res.send(toCsv(reconciliationCsvRows(report)));
    }
    return res.json(report);
  } catch (err) {
    return handleReportingError(res, err, "Failed to load dashboard reconciliation");
  }
});

app.get("/api/dashboard/events", (req, res) => {
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
  });
  res.flushHeaders?.();
  res.write(`data: ${JSON.stringify({ refreshedAt: new Date().toISOString() })}\n\n`);
  dashboardClients.set(res, req.schoolId);
  req.on("close", () => dashboardClients.delete(res));
});

app.get("/api/dashboard/deliveries", async (req, res) => {
  try {
    await ensureWebhookDeliveryLog();
    const { rows } = await pool.query(
      `SELECT id, received_at, event_type, payment_reference, outcome, http_status, detail
       FROM webhook_delivery_log
       WHERE school_id = ${tenantIdSql(req)}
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
      school_id BIGINT NOT NULL REFERENCES schools(id),
      received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      event_type TEXT,
      payment_reference TEXT,
      outcome TEXT NOT NULL,
      http_status INTEGER,
      detail TEXT
    )
  `);
  await pool.query("CREATE INDEX IF NOT EXISTS idx_webhook_delivery_log_school_received ON webhook_delivery_log (school_id, received_at DESC)");
}

async function ensureReceiptDetailsTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS receipt_details (
      school_id BIGINT NOT NULL REFERENCES schools(id),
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
  await pool.query("CREATE INDEX IF NOT EXISTS idx_receipt_details_school_issued ON receipt_details (school_id, issued_at DESC)");
}

async function requireTicket(req, res, next) {
  const reference = String(req.params.reference || "");
  if (!reference) return res.status(400).json({ error: "Missing payment reference" });
  const result = await pool.query(
    `SELECT payment_reference FROM payment_tickets
     WHERE payment_reference = $1 AND school_id = ${tenantIdSql(req)} LIMIT 1`,
    [reference]
  );
  if (result.rows.length === 0) {
    return res.status(404).json({ error: "Payment ticket not found" });
  }
  return next(reference);
}

// Dashboard receipt mutations use the same admin credential as the read-only dashboard APIs.
app.use("/api/tickets", resolveSchoolTenant);
app.post("/api/tickets/:reference/details", auth.requireAuth, async (req, res) => {
  try {
    await requireTicket(req, res, async (reference) => {
      const details = req.body || {};
      const items = Array.isArray(details.itemsList) ? details.itemsList : [];
      await pool.query(
        `INSERT INTO receipt_details
          (payment_reference, payment_date, student_name, parent_name, student_class, issued_by, notes, items_json, updated_at, school_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, NOW(), ${tenantIdSql(req)})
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

app.post("/api/tickets/:reference/issue", auth.requireAuth, async (req, res) => {
  try {
    await requireTicket(req, res, async (reference) => {
      await pool.query(
        `INSERT INTO receipt_details (payment_reference, issued_at, updated_at, school_id)
         VALUES ($1, NOW(), NOW(), ${tenantIdSql(req)})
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

app.post("/api/dashboard/tickets/:id/resend-receipt", async (req, res) => {
  const ticketId = String(req.params.id || "");
  if (!/^[1-9]\d*$/.test(ticketId)) {
    return res.status(400).json({ error: "Invalid ticket id" });
  }

  try {
    const result = await pool.query(
      `SELECT id, payment_reference, amount_paid, currency, payer_name, payer_email, raw_payload, created_at
       FROM payment_tickets
       WHERE id = $1 AND school_id = ${tenantIdSql(req)}`,
      [ticketId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Payment ticket not found" });
    }

    const dispatches = await dispatchReceiptsForTicket({ pool, ticket: result.rows[0] });
    return res.status(200).json({ status: "receipt_dispatches_recorded", dispatches });
  } catch (err) {
    console.error("Receipt resend failed", { code: err.code || "unknown" });
    return res.status(500).json({ error: "Failed to create receipt dispatches" });
  }
});

// Protected admin endpoint to inspect recent tickets
app.get("/admin/tickets", requirePlatformAdminKey, async (req, res) => {
  try {
    const { table } = await resolveTicketTable();
    const rows = await pool.query(`SELECT * FROM "${table}" ORDER BY 1 DESC LIMIT 50`);
    res.json({ count: rows.rows.length, tickets: rows.rows });
  } catch (err) {
    console.error("Admin ticket query error:", err);
    res.status(500).json({ error: "Failed to fetch tickets" });
  }
});
// Protected: the last 20 raw webhook requests that reached this server (verified or not).
app.get("/admin/webhook-capture", requirePlatformAdminKey, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, received_at, method, path, ip, header_names, headers_seen, body_bytes, body_preview,
              verified, reason, diagnosis
       FROM webhook_capture ORDER BY id DESC LIMIT 20`
    );
    res.json({ count: rows.length, captures: rows });
  } catch (err) {
    res.status(500).json({ error: "No captures yet or table unavailable", code: err.code || "unknown" });
  }
});

// Serve only the listed frontend files. Never serve the repository folder itself.
const FRONTEND_DIR = path.join(__dirname, "..");
app.get("/", (req, res) => {
  const host = normalizeHost(req.headers.host);
  const renderHost = normalizeHost(process.env.RENDER_EXTERNAL_HOSTNAME);
  const isDeveloperHost =
    (process.env.NODE_ENV !== "production" && isLocalHost(host)) ||
    (renderHost && host === renderHost);
  if (!isDeveloperHost) {
    const slug = parseSchoolSlug(host);
    if (slug) return res.redirect(`/school/${encodeURIComponent(slug)}`);
  }
  return res.sendFile(path.join(FRONTEND_DIR, "login.html"));
});

for (const [route, file] of [
  ["/login", "login.html"],
  ["/login.js", "login.js"],
  ["/dashboard", "index.html"],
  ["/index.html", "index.html"],
  ["/script.js", "script.js"],
  ["/styles.css", "styles.css"],
  ["/platform", "platform.html"],
  ["/platform.js", "platform.js"],
  ["/platform/school", "school.html"],
  ["/school.js", "school.js"],
  ["/school-home.js", "school-home.js"],
  ["/branding.js", "branding.js"],
  ["/routes.js", "routes.js"],
  ["/action-bar.js", "action-bar.js"],
  ["/results-entry.js", "results-entry.js"],
  ["/account.js", "account.js"],
  ["/records.js", "records.js"],
  ["/result-print.js", "result-print.js"],
]) {
  app.get(route, (req, res) => res.sendFile(path.join(FRONTEND_DIR, file)));
}

app.get(/^\/results\/print(?:\/class)?\/[^/]+\/[^/]+$/, (req, res) =>
  res.sendFile(path.join(FRONTEND_DIR, "result-print.html")));

// Self-hosted interface font (Inter), so pages do not depend on an outside font service.
app.get(/^\/fonts\/inter-latin-(400|500|600|700)-normal\.woff2$/, (req, res) => {
  res.set("Cache-Control", "public, max-age=2592000, immutable");
  res.type("font/woff2");
  return res.sendFile(path.join(FRONTEND_DIR, "fonts", path.basename(req.path)));
});

// Each dashboard section has its own address (/dashboard/students, /dashboard/academics/score-entry).
// The page itself is the same dashboard file; the browser script opens the right section.
app.get(/^\/dashboard\/.+$/, (req, res) => res.sendFile(path.join(FRONTEND_DIR, "index.html")));

// Read-only ledger endpoint for the dashboard
app.get("/api/dashboard/tickets", async (req, res) => {
  try {
    await ensureReceiptDetailsTable();
    const { rows } = await pool.query(
      `SELECT t.id, t.payment_reference, t.amount_paid, t.currency, t.payer_name,
              t.status, t.created_at,
              r.payment_date, r.student_name, r.parent_name, r.student_class,
              r.issued_by, r.notes, r.items_json,
              r.issued_at,
              COALESCE(receipt.receipt_dispatches, '[]'::jsonb) AS receipt_dispatches
       FROM payment_tickets t
       LEFT JOIN receipt_details r
         ON r.payment_reference = t.payment_reference AND r.school_id = t.school_id
       LEFT JOIN LATERAL (
         SELECT jsonb_agg(
           jsonb_build_object(
             'id', latest.id,
             'channel', latest.channel,
             'status', latest.status,
             'sent_at', latest.sent_at,
             'created_at', latest.created_at
           )
           ORDER BY latest.created_at DESC
         ) AS receipt_dispatches
         FROM (
           SELECT DISTINCT ON (channel)
             id, channel, status, sent_at, created_at
           FROM receipt_dispatches
           WHERE ticket_id = t.id AND school_id = t.school_id
           ORDER BY channel, created_at DESC, id DESC
         ) latest
       ) receipt ON TRUE
       WHERE t.school_id = ${tenantIdSql(req)}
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
module.exports.parseSchoolSlug = parseSchoolSlug;
module.exports.verifyMoniepointRequest = verifyMoniepointRequest;
module.exports.extractPaymentEvent = extractPaymentEvent;
module.exports.isPosSuccess = isPosSuccess;
module.exports.diagnoseSignature = diagnoseSignature;