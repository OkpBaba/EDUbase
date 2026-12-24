const assert = require("node:assert/strict");
const { afterEach, test } = require("node:test");
const { dispatchReceiptsForTicket } = require("../receipt-dispatch");

const providerEnvVars = [
  "RESEND_API_KEY",
  "RECEIPT_FROM_EMAIL",
  "WHATSAPP_ACCESS_TOKEN",
  "WHATSAPP_PHONE_NUMBER_ID",
  "WHATSAPP_TEMPLATE_NAME",
];
const originalEnv = Object.fromEntries(providerEnvVars.map((name) => [name, process.env[name]]));
const originalFetch = global.fetch;

afterEach(() => {
  for (const name of providerEnvVars) {
    if (originalEnv[name] === undefined) delete process.env[name];
    else process.env[name] = originalEnv[name];
  }
  global.fetch = originalFetch;
});

function createTestPool() {
  let nextId = 0;
  const updates = [];
  return {
    updates,
    pool: {
      async query(sql, values) {
        if (sql.includes("INSERT INTO receipt_dispatches")) {
          return { rows: [{ id: ++nextId }] };
        }
        if (sql.includes("UPDATE receipt_dispatches")) {
          updates.push(values);
          return { rows: [] };
        }
        throw new Error("Unexpected receipt dispatcher query");
      },
    },
  };
}

function createTicket() {
  return {
    id: 17,
    payment_reference: "TEST-REF-17",
    amount_paid: "125.00",
    currency: "NGN",
    payer_name: "Test payer",
    payer_email: "payer@example.invalid",
    created_at: new Date().toISOString(),
    raw_payload: { data: { customer: { phoneNumber: "+234 801 234 5678" } } },
  };
}

function clearProviderConfig() {
  for (const name of providerEnvVars) delete process.env[name];
}

function setProviderConfig() {
  process.env.RESEND_API_KEY = "test-token";
  process.env.RECEIPT_FROM_EMAIL = "receipts@example.invalid";
  process.env.WHATSAPP_ACCESS_TOKEN = "test-token";
  process.env.WHATSAPP_PHONE_NUMBER_ID = "test-phone-id";
  process.env.WHATSAPP_TEMPLATE_NAME = "approved_receipt";
}

test("records pending dispatches without calling providers when configuration is absent", async () => {
  clearProviderConfig();
  const { pool, updates } = createTestPool();
  let providerCalls = 0;
  global.fetch = async () => {
    providerCalls += 1;
    throw new Error("Dry-run mode must not contact a provider");
  };

  const dispatches = await dispatchReceiptsForTicket({ pool, ticket: createTicket() });

  assert.deepEqual(dispatches.map((dispatch) => dispatch.status), ["pending", "pending"]);
  assert.ok(dispatches.every((dispatch) => dispatch.error_message.startsWith("Dry run:")));
  assert.equal(providerCalls, 0);
  assert.equal(updates.length, 2);
});

test("records sent status and provider message ids for email and WhatsApp", async () => {
  setProviderConfig();
  const { pool, updates } = createTestPool();
  global.fetch = async (url) => ({
    ok: true,
    async json() {
      return url.includes("resend.com") ? { id: "email-message-id" } : { messages: [{ id: "whatsapp-message-id" }] };
    },
  });

  const dispatches = await dispatchReceiptsForTicket({ pool, ticket: createTicket() });

  assert.deepEqual(dispatches.map((dispatch) => dispatch.status), ["sent", "sent"]);
  assert.deepEqual(dispatches.map((dispatch) => dispatch.provider_message_id), ["email-message-id", "whatsapp-message-id"]);
  assert.equal(updates.length, 2);
});

test("records provider rejections as failed dispatches", async () => {
  setProviderConfig();
  const { pool, updates } = createTestPool();
  global.fetch = async () => ({ ok: false, status: 503, async json() { return {}; } });

  const dispatches = await dispatchReceiptsForTicket({ pool, ticket: createTicket() });

  assert.deepEqual(dispatches.map((dispatch) => dispatch.status), ["failed", "failed"]);
  assert.ok(dispatches.every((dispatch) => dispatch.error_message.includes("HTTP 503")));
  assert.equal(updates.length, 2);
});
