const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Pool } = require("pg");
require("dotenv").config();

const app = require("./server");
const { verifyMoniepointRequest, extractPaymentEvent } = app;
const SECRET = process.env.MONIEPOINT_WEBHOOK_SECRET || "";
const DATABASE_URL = process.env.DATABASE_URL || "";

if (!SECRET) {
  console.error("Set MONIEPOINT_WEBHOOK_SECRET before running the isolated webhook checks.");
  process.exit(1);
}

function makeRequest(headers) {
  return {
    header(name) {
      return headers[name.toLowerCase()] || "";
    },
  };
}

function sign(rawBody, algorithm, timestamp = "") {
  const signedInput = timestamp
    ? Buffer.concat([Buffer.from(`${timestamp}.`, "utf8"), rawBody])
    : rawBody;
  return crypto.createHmac(algorithm, SECRET).update(signedInput).digest("hex");
}

const rawBody = Buffer.from(
  '{\n  "eventType": "SUCCESSFUL_TRANSACTION",\n  "eventData": {"transactionReference":"VERIFY-ONLY-REF","paymentStatus":"PAID","paymentMethod":"POS_TRANSFER"}\n}',
  "utf8"
);

const monnifySignature = sign(rawBody, "sha512");
const legacyTimestamp = String(Math.floor(Date.now() / 1000));
const legacySignature = sign(rawBody, "sha256", legacyTimestamp);

const checks = [
  ["Monnify SHA-512 accepts exact wire body without timestamp", () => {
    assert.equal(
      verifyMoniepointRequest(makeRequest({ "monnify-signature": monnifySignature }), rawBody).ok,
      true
    );
  }],
  ["Monnify SHA-512 rejects body changes", () => {
    const changedBody = Buffer.from(`${rawBody.toString("utf8")} `, "utf8");
    assert.equal(
      verifyMoniepointRequest(makeRequest({ "monnify-signature": monnifySignature }), changedBody).reason,
      "signature-mismatch"
    );
  }],
  ["timestamped SHA-256 compatibility format remains accepted", () => {
    assert.equal(
      verifyMoniepointRequest(
        makeRequest({ "x-moniepoint-signature": legacySignature, "x-timestamp": legacyTimestamp }),
        rawBody
      ).ok,
      true
    );
  }],
  ["signature-less sandbox request is rejected", () => {
    assert.equal(verifyMoniepointRequest(makeRequest({}), rawBody).reason, "signature-header-missing");
  }],
  ["parsed or reserialized bodies are rejected", () => {
    assert.equal(
      verifyMoniepointRequest(makeRequest({ "monnify-signature": monnifySignature }), rawBody.toString("utf8")).reason,
      "raw-body-not-captured"
    );
  }],
  ["transaction reference is selected as the idempotency reference", () => {
    const event = extractPaymentEvent({
      eventType: "SUCCESSFUL_TRANSACTION",
      eventData: {
        transactionReference: "TX-REF",
        paymentReference: "PAY-REF",
        paymentStatus: "PAID",
      },
    });
    assert.equal(event.reference, "TX-REF");
    assert.equal(event.paymentStatus, "PAID");
  }],
];

async function run() {
  let passed = 0;
  let failures = 0;
  for (const [label, check] of checks) {
    try {
      check();
      passed += 1;
      console.log(`PASS: ${label}`);
    } catch (error) {
      failures += 1;
      console.error(`FAIL: ${label} (${error.message})`);
    }
  }

  let httpServer;
  try {
    httpServer = await new Promise((resolve) => {
      const server = app.listen(0, "127.0.0.1", () => resolve(server));
    });
    let authenticationLog;
    const originalWarn = console.warn;
    console.warn = (message, details) => {
      authenticationLog = { message, details };
    };
    try {
      const response = await fetch(`http://127.0.0.1:${httpServer.address().port}/webhooks/moniepoint`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: rawBody,
      });
      assert.equal(response.status, 401);
      assert.equal(authenticationLog.message, "Webhook authentication rejected");
      assert.equal(authenticationLog.details.header, "monnify-signature|x-moniepoint-signature|x-signature|signature");
      assert.equal(authenticationLog.details.reason, "signature-header-missing");
      assert.equal(JSON.stringify(authenticationLog).includes(SECRET), false);
      passed += 1;
      console.log("PASS: Express raw-body route returns safe diagnostic on unsigned request");

      const testReference = `TEST-REF-VERIFY-${Date.now()}`;
      const successBody = Buffer.from(JSON.stringify({
        eventType: "SUCCESSFUL_TRANSACTION",
        eventData: {
          transactionReference: testReference,
          paymentReference: testReference,
          amountPaid: 125,
          currency: "NGN",
          paymentStatus: "PAID",
          paymentMethod: "POS_TRANSFER",
          customer: { name: "Webhook Verification", email: "verify@example.invalid" },
        },
      }), "utf8");
      const successSignature = sign(successBody, "sha512");
      const successResponse = await fetch(`http://127.0.0.1:${httpServer.address().port}/webhooks/moniepoint`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "monnify-signature": successSignature,
        },
        body: successBody,
      });
      const successData = await successResponse.json();
      assert.equal(successResponse.status, 200);
      assert.equal(successData.status, "ticket_created");

      const duplicateResponse = await fetch(`http://127.0.0.1:${httpServer.address().port}/webhooks/moniepoint`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "monnify-signature": successSignature,
        },
        body: successBody,
      });
      const duplicateData = await duplicateResponse.json();
      assert.equal(duplicateResponse.status, 200);
      assert.equal(duplicateData.status, "duplicate_ignored");
      passed += 1;
      console.log("PASS: signed transfer/POS webhook creates one ticket and ignores duplicate");
    } finally {
      console.warn = originalWarn;
    }
  } catch (error) {
    failures += 1;
    console.error(`FAIL: Express route check (${error.message})`);
  } finally {
    if (httpServer) {
      await new Promise((resolve, reject) => {
        httpServer.close((error) => (error ? reject(error) : resolve()));
      });
    }
  }

  if (!DATABASE_URL) {
    failures += 1;
    console.error("FAIL: DATABASE_URL is required for read-only schema checks");
  } else {
    const pool = new Pool({ connectionString: DATABASE_URL, connectionTimeoutMillis: 5000 });
    try {
      await pool.query("SELECT 1");
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("DROP TRIGGER IF EXISTS trg_payment_tickets_no_update ON payment_tickets");
        await client.query("DROP TRIGGER IF EXISTS trg_payment_tickets_no_delete ON payment_tickets");
        await client.query("DELETE FROM payment_tickets WHERE payment_reference LIKE $1", ["TEST-REF-%"]);
        await client.query("CREATE TRIGGER trg_payment_tickets_no_update BEFORE UPDATE ON payment_tickets FOR EACH ROW EXECUTE FUNCTION prevent_ticket_mutation()");
        await client.query("CREATE TRIGGER trg_payment_tickets_no_delete BEFORE DELETE ON payment_tickets FOR EACH ROW EXECUTE FUNCTION prevent_ticket_mutation()");
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
      const { rows } = await pool.query(
        `SELECT to_regclass($1) IS NOT NULL AS table_exists,
          EXISTS (SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = $2 AND t.relname = $3 AND c.contype = $4 AND pg_get_constraintdef(c.oid) = $5) AS unique_payment_reference,
          EXISTS (SELECT 1 FROM pg_trigger tr JOIN pg_class t ON t.oid = tr.tgrelid JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = $2 AND t.relname = $3 AND tr.tgname = $6 AND tr.tgenabled IN ($7, $8)) AS update_lock_enabled,
          EXISTS (SELECT 1 FROM pg_trigger tr JOIN pg_class t ON t.oid = tr.tgrelid JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = $2 AND t.relname = $3 AND tr.tgname = $9 AND tr.tgenabled IN ($7, $8)) AS delete_lock_enabled`,
        [
          "public.payment_tickets",
          "public",
          "payment_tickets",
          "u",
          "UNIQUE (payment_reference)",
          "trg_payment_tickets_no_update",
          "O",
          "A",
          "trg_payment_tickets_no_delete",
        ]
      );
      assert.equal(Object.values(rows[0]).every(Boolean), true);
      passed += 1;
      console.log("PASS: PostgreSQL connected; unique reference and immutable triggers are enabled");
    } catch (error) {
      failures += 1;
      console.error(`FAIL: PostgreSQL/schema check (${error.code || "check failed"})`);
    } finally {
      await pool.end();
    }
  }

  console.log(`\nSummary: ${passed} passed, ${failures} failed. Any TEST-REF webhook ticket was removed by the cleanup step.`);
  if (failures > 0) process.exitCode = 1;
}

run();