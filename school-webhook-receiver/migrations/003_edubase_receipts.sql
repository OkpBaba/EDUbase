-- Receipt delivery attempts are separate from immutable webhook payment tickets.
BEGIN;

CREATE TABLE IF NOT EXISTS receipt_dispatches (
  id BIGSERIAL PRIMARY KEY,
  ticket_id BIGINT NOT NULL
    REFERENCES payment_tickets(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  payment_reference TEXT NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('email', 'whatsapp')),
  recipient TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sent', 'failed')),
  provider_message_id TEXT,
  error_message TEXT,
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_receipt_dispatches_ticket_channel_created
  ON receipt_dispatches (ticket_id, channel, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_receipt_dispatches_payment_reference
  ON receipt_dispatches (payment_reference);

COMMENT ON TABLE receipt_dispatches IS
  'Append-per-attempt delivery history for digital receipts; payment tickets remain immutable.';

COMMIT;
