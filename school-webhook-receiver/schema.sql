-- Immutable payment tickets table for Moniepoint webhook ingestion
CREATE TABLE IF NOT EXISTS payment_tickets (
  id BIGSERIAL PRIMARY KEY,
  payment_reference TEXT NOT NULL UNIQUE,
  amount_paid NUMERIC(14, 2) NOT NULL DEFAULT 0,
  currency VARCHAR(10) NOT NULL DEFAULT 'NGN',
  payer_name TEXT,
  payer_email TEXT,
  status VARCHAR(32) NOT NULL DEFAULT 'PAID_UNISSUED',
  raw_payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payment_tickets_created_at
  ON payment_tickets (created_at DESC);

-- Prevent any UPDATE or DELETE on payment_tickets to preserve audit immutability
CREATE OR REPLACE FUNCTION prevent_ticket_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'payment_tickets is immutable: % operations are not permitted', TG_OP;
END;
$$;

DROP TRIGGER IF EXISTS trg_payment_tickets_no_update ON payment_tickets;
CREATE TRIGGER trg_payment_tickets_no_update
  BEFORE UPDATE ON payment_tickets
  FOR EACH ROW
  EXECUTE FUNCTION prevent_ticket_mutation();
-- Receipt details may be updated while the source payment ticket stays immutable.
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
);

CREATE INDEX IF NOT EXISTS idx_receipt_details_issued_at
  ON receipt_details (issued_at DESC);

CREATE TABLE IF NOT EXISTS webhook_delivery_log (
  id BIGSERIAL PRIMARY KEY,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  event_type TEXT,
  payment_reference TEXT,
  outcome TEXT NOT NULL,
  http_status INTEGER,
  detail TEXT
);

CREATE INDEX IF NOT EXISTS idx_webhook_delivery_received_at
  ON webhook_delivery_log (received_at DESC);

-- Raw record of every request that reaches the webhook URL (signature values are never stored).
CREATE TABLE IF NOT EXISTS webhook_capture (
  id BIGSERIAL PRIMARY KEY,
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
);
DROP TRIGGER IF EXISTS trg_payment_tickets_no_delete ON payment_tickets;
CREATE TRIGGER trg_payment_tickets_no_delete
  BEFORE DELETE ON payment_tickets
  FOR EACH ROW
  EXECUTE FUNCTION prevent_ticket_mutation();