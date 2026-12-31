BEGIN;

CREATE TABLE IF NOT EXISTS gateway_settlements (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id),
  provider_name TEXT NOT NULL,
  provider_settlement_reference TEXT,
  period_start DATE,
  period_end DATE,
  gross_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
  gateway_fee NUMERIC(14, 2) NOT NULL DEFAULT 0,
  refund_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
  net_amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'settled', 'failed', 'disputed')),
  settled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_gateway_settlements_school_id
  ON gateway_settlements (school_id, id);

CREATE TABLE IF NOT EXISTS refunds_and_reversals (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id),
  payment_reference TEXT NOT NULL,
  purchase_id BIGINT,
  amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'completed', 'failed')),
  requested_by_staff_id BIGINT REFERENCES staff(id),
  approved_by_staff_id BIGINT REFERENCES staff(id),
  provider_reference TEXT,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_refund_purchase
    FOREIGN KEY (school_id, purchase_id)
    REFERENCES student_purchases(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_refunds_school_id
  ON refunds_and_reversals (school_id, id);

CREATE TABLE IF NOT EXISTS chargebacks (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id),
  payment_reference TEXT NOT NULL,
  amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'under_review', 'won', 'lost', 'closed')),
  provider_reference TEXT,
  opened_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_chargebacks_school_id
  ON chargebacks (school_id, id);

CREATE TABLE IF NOT EXISTS edubase_audit_log (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id),
  actor_staff_id BIGINT REFERENCES staff(id),
  actor_parent_id BIGINT REFERENCES parent_accounts(id),
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  before_json JSONB,
  after_json JSONB,
  ip_address TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_audit_log_school_id
  ON edubase_audit_log (school_id, id);
CREATE INDEX IF NOT EXISTS idx_refunds_payment
  ON refunds_and_reversals (school_id, payment_reference, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_log_entity
  ON edubase_audit_log (school_id, entity_type, entity_id, created_at DESC);

COMMIT;
