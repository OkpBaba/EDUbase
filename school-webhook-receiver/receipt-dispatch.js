const EMAIL_API_URL = "https://api.resend.com/emails";

function getEnv(name) {
  return (process.env[name] || "").trim();
}

function parsePayload(rawPayload) {
  if (rawPayload && typeof rawPayload === "object") return rawPayload;
  if (typeof rawPayload !== "string") return {};
  try {
    return JSON.parse(rawPayload);
  } catch {
    return {};
  }
}

function firstValue(objects, names) {
  for (const object of objects) {
    if (!object || typeof object !== "object") continue;
    for (const name of names) {
      const value = object[name];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  return "";
}

function getRecipientAddresses(ticket) {
  const payload = parsePayload(ticket.raw_payload);
  const eventData = payload.eventData || {};
  const data = payload.data || {};
  const customers = [
    eventData.customer,
    data.customer,
    payload.customer,
    eventData.payer,
    data.payer,
    payload.payer,
  ];
  const email = String(
    ticket.payer_email ||
    firstValue([eventData, data, payload], ["payerEmail", "customerEmail"]) ||
    firstValue(customers, ["email"])
  ).trim();
  const rawPhone = firstValue(customers, ["phoneNumber", "phone", "mobileNumber", "mobile", "msisdn", "telephone"]) ||
    firstValue([eventData, data], ["customerPhone", "payerPhone", "customerMobile", "customerMobileNumber"]);
  const phone = rawPhone.replace(/[^\d]/g, "");

  return [
    ...(email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? [{ channel: "email", recipient: email }] : []),
    ...(phone.length >= 8 && phone.length <= 15 ? [{ channel: "whatsapp", recipient: phone }] : []),
  ];
}

function getReceiptText(ticket) {
  const amount = Number(ticket.amount_paid || 0).toFixed(2);
  const currency = ticket.currency || "NGN";
  const name = ticket.payer_name || "Customer";
  return {
    subject: "EDUBASE payment receipt",
    text: `Hello ${name},\n\nWe have received your payment.\nReference: ${ticket.payment_reference}\nAmount: ${currency} ${amount}\nDate: ${ticket.created_at || new Date().toISOString()}\n\nThank you.`,
  };
}

function getProviderConfig(channel) {
  if (channel === "email") {
    const apiKey = getEnv("RESEND_API_KEY");
    const from = getEnv("RECEIPT_FROM_EMAIL");
    return apiKey && from
      ? { configured: true, apiKey, from }
      : { configured: false, missing: ["RESEND_API_KEY", "RECEIPT_FROM_EMAIL"].filter((key) => !getEnv(key)) };
  }

  const accessToken = getEnv("WHATSAPP_ACCESS_TOKEN");
  const phoneNumberId = getEnv("WHATSAPP_PHONE_NUMBER_ID");
  const templateName = getEnv("WHATSAPP_TEMPLATE_NAME");
  return accessToken && phoneNumberId && templateName
    ? {
        configured: true,
        accessToken,
        phoneNumberId,
        templateName,
        templateLanguage: getEnv("WHATSAPP_TEMPLATE_LANGUAGE") || "en",
        apiVersion: getEnv("WHATSAPP_API_VERSION") || "v23.0",
      }
    : {
        configured: false,
        missing: ["WHATSAPP_ACCESS_TOKEN", "WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_TEMPLATE_NAME"]
          .filter((key) => !process.env[key]),
      };
}

async function fetchWithTimeout(url, options) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}

async function sendEmail(ticket, recipient, config) {
  const receipt = getReceiptText(ticket);
  const response = await fetchWithTimeout(EMAIL_API_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: config.from,
      to: [recipient],
      subject: receipt.subject,
      text: receipt.text,
    }),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`Email provider returned HTTP ${response.status}`);
  return result.id || null;
}

async function sendWhatsApp(ticket, recipient, config) {
  const response = await fetchWithTimeout(
    `https://graph.facebook.com/${config.apiVersion}/${encodeURIComponent(config.phoneNumberId)}/messages`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: recipient,
        type: "template",
        template: {
          name: config.templateName,
          language: { code: config.templateLanguage },
          components: [{
            type: "body",
            parameters: [
              { type: "text", text: String(ticket.payer_name || "Customer") },
              { type: "text", text: String(ticket.payment_reference) },
              { type: "text", text: `${ticket.currency || "NGN"} ${Number(ticket.amount_paid || 0).toFixed(2)}` },
            ],
          }],
        },
      }),
    }
  );
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`WhatsApp provider returned HTTP ${response.status}`);
  return result.messages && result.messages[0] ? result.messages[0].id || null : null;
}

async function updateDispatch(pool, id, { schoolId, status, providerMessageId = null, errorMessage = null }) {
  await pool.query(
    `UPDATE receipt_dispatches
     SET status = $2,
         provider_message_id = $3,
         error_message = $4,
         sent_at = CASE WHEN $2 = 'sent' THEN NOW() ELSE NULL END
     WHERE id = $1 AND school_id = $5`,
    [id, status, providerMessageId, errorMessage, schoolId]
  );
}

async function dispatchReceiptsForTicket({ pool, ticket }) {
  const dispatches = [];
  for (const { channel, recipient } of getRecipientAddresses(ticket)) {
    const inserted = await pool.query(
      `INSERT INTO receipt_dispatches (school_id, ticket_id, payment_reference, channel, recipient)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [ticket.school_id, ticket.id, ticket.payment_reference, channel, recipient]
    );
    const id = inserted.rows[0].id;
    const config = getProviderConfig(channel);

    if (!config.configured) {
      const errorMessage = `Dry run: missing ${config.missing.join(", ")}`;
      await updateDispatch(pool, id, { schoolId: ticket.school_id, status: "pending", errorMessage });
      dispatches.push({ id, channel, recipient, status: "pending", error_message: errorMessage });
      continue;
    }

    try {
      const providerMessageId = channel === "email"
        ? await sendEmail(ticket, recipient, config)
        : await sendWhatsApp(ticket, recipient, config);
      await updateDispatch(pool, id, { schoolId: ticket.school_id, status: "sent", providerMessageId });
      dispatches.push({ id, channel, recipient, status: "sent", provider_message_id: providerMessageId });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message.slice(0, 500) : "Provider request failed";
      await updateDispatch(pool, id, { schoolId: ticket.school_id, status: "failed", errorMessage });
      dispatches.push({ id, channel, recipient, status: "failed", error_message: errorMessage });
    }
  }
  return dispatches;
}

module.exports = { dispatchReceiptsForTicket };
