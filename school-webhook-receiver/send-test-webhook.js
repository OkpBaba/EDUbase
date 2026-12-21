// Proves your PUBLIC webhook URL works end to end, without touching your ledger.
//
// Usage:  node send-test-webhook.js https://your-public-domain/webhooks/moniepoint
//
// It (1) checks the URL is reachable, then (2) POSTs a correctly signed Moniepoint-format event whose
// transaction is DECLINED (responseCode 51). A healthy server verifies the signature and answers
// "ignored", so NO payment ticket is created (tickets are permanent and cannot be deleted).
// The attempt still appears in the dashboard "Webhook:" badge and in /admin/webhook-capture.

const crypto = require("crypto");
require("dotenv").config();

const url = process.argv[2];
const secret = process.env.MONIEPOINT_WEBHOOK_SECRET || "";

if (!url || !secret) {
  console.error("Usage: node send-test-webhook.js <full webhook URL>");
  console.error("Also needs MONIEPOINT_WEBHOOK_SECRET in .env (it is never printed).");
  process.exit(1);
}

async function main() {
  const parsedUrl = new URL(url);
  if (["localhost", "127.0.0.1", "::1"].includes(parsedUrl.hostname)) {
    console.log("NOTE: this is a local address. It tests your code, but Moniepoint cannot reach it.");
    console.log("      Use your public https:// URL to test what Moniepoint will actually hit.\n");
  } else if (parsedUrl.protocol !== "https:") {
    console.log("WARNING: Moniepoint requires a public HTTPS endpoint, but this URL is not https.\n");
  }

  // 1) Reachability
  try {
    const ping = await fetch(url, { method: "GET", signal: AbortSignal.timeout(15000) });
    console.log(`1. Reachability (GET): HTTP ${ping.status} ${ping.status === 200 ? "OK" : "<- unexpected"}`);
  } catch (err) {
    console.error(`1. Reachability FAILED: ${err.cause?.code || err.message}`);
    console.error("   The URL is not reachable from here. Check the tunnel/domain, that the server is running,");
    console.error("   and that the path is exactly /webhooks/moniepoint.");
    process.exit(2);
  }

  // 2) Signed, declined POS event (Moniepoint scheme: base64 HMAC-SHA256 of `${id}__${timestamp}__${body}`)
  const webhookId = crypto.randomUUID();
  const timestamp = String(Date.now());
  const body = JSON.stringify({
    eventType: "V1_POS_SELFTEST",
    data: {
      amount: 100,
      responseCode: "51",
      responseMessage: "Self-test: declined on purpose, no ticket should be created",
      terminalSerial: "SELFTEST",
      transactionStatus: "DECLINED",
      transactionReference: `SELFTEST-${webhookId}`,
      merchantReference: "",
      retrievalReferenceNumber: "000000000000",
    },
  });
  const signature = crypto
    .createHmac("sha256", secret)
    .update(`${webhookId}__${timestamp}__${body}`)
    .digest("base64");

  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "moniepoint-webhook-id": webhookId,
        "moniepoint-webhook-timestamp": timestamp,
        "moniepoint-webhook-signature": signature,
      },
      body,
      signal: AbortSignal.timeout(15000),
    });
  } catch (err) {
    console.error(`2. Signed POST FAILED: ${err.cause?.code || err.message}`);
    process.exit(2);
  }

  const text = await response.text();
  console.log(`2. Signed POST: HTTP ${response.status} ${text.slice(0, 200)}`);

  if (response.status === 200 && /"status"\s*:\s*"ignored"/.test(text)) {
    console.log("\nPASS: the URL is reachable, the signature verified and the event was processed.");
    console.log("      No ticket was created. If Moniepoint's real delivery still fails, the cause is on");
    console.log("      the Moniepoint side (subscription URL, transaction types, secret), not in this server.");
  } else if (response.status === 401) {
    console.log("\nFAIL: the server rejected the signature. The server is running with a DIFFERENT secret than");
    console.log("      this machine's .env (or an old copy of server.js). Restart it after editing .env, then");
    console.log("      look at /admin/webhook-capture on the server for the exact reason.");
    process.exitCode = 3;
  } else {
    console.log("\nUNEXPECTED response. Check the server console and /admin/webhook-capture.");
    process.exitCode = 3;
  }
}

main();