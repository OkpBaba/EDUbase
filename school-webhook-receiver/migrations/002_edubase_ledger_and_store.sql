-- Apply after schema.sql. Payment tickets remain the immutable source of payment truth.
BEGIN;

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

DROP TRIGGER IF EXISTS trg_payment_tickets_no_delete ON payment_tickets;
CREATE TRIGGER trg_payment_tickets_no_delete
  BEFORE DELETE ON payment_tickets
  FOR EACH ROW
  EXECUTE FUNCTION prevent_ticket_mutation();

DROP TRIGGER IF EXISTS trg_payment_tickets_no_truncate ON payment_tickets;
CREATE TRIGGER trg_payment_tickets_no_truncate
  BEFORE TRUNCATE ON payment_tickets
  FOR EACH STATEMENT
  EXECUTE FUNCTION prevent_ticket_mutation();

CREATE TABLE IF NOT EXISTS ledger_entries (
  id BIGSERIAL PRIMARY KEY,
  school_owner_id TEXT NOT NULL,
  payment_reference TEXT NOT NULL
    REFERENCES payment_tickets(payment_reference) ON UPDATE RESTRICT ON DELETE RESTRICT,
  student_class TEXT NOT NULL,
  receipt_reference TEXT NOT NULL,
  item_name TEXT NOT NULL,
  quantity NUMERIC(12, 3) NOT NULL CHECK (quantity > 0),
  unit_amount NUMERIC(14, 2) NOT NULL CHECK (unit_amount >= 0),
  amount NUMERIC(14, 2) NOT NULL CHECK (amount >= 0),
  currency VARCHAR(10) NOT NULL DEFAULT 'NGN',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_ledger_entry_owner_item UNIQUE (id, school_owner_id, item_name)
);

CREATE INDEX IF NOT EXISTS idx_ledger_entries_owner_class_created
  ON ledger_entries (school_owner_id, student_class, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_payment_reference
  ON ledger_entries (payment_reference);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_receipt_reference
  ON ledger_entries (receipt_reference);

CREATE OR REPLACE FUNCTION prevent_ledger_entry_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries is append-only: % operations are not permitted', TG_OP;
END;
$$;

DROP TRIGGER IF EXISTS trg_ledger_entries_no_update ON ledger_entries;
CREATE TRIGGER trg_ledger_entries_no_update
  BEFORE UPDATE ON ledger_entries
  FOR EACH ROW
  EXECUTE FUNCTION prevent_ledger_entry_mutation();

DROP TRIGGER IF EXISTS trg_ledger_entries_no_delete ON ledger_entries;
CREATE TRIGGER trg_ledger_entries_no_delete
  BEFORE DELETE ON ledger_entries
  FOR EACH ROW
  EXECUTE FUNCTION prevent_ledger_entry_mutation();

CREATE TABLE IF NOT EXISTS store_issuances (
  id BIGSERIAL PRIMARY KEY,
  school_owner_id TEXT NOT NULL,
  ledger_entry_id BIGINT NOT NULL,
  item_name TEXT NOT NULL,
  issued_quantity NUMERIC(12, 3) NOT NULL CHECK (issued_quantity > 0),
  issued_by TEXT,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_store_issuance_ledger_item
    FOREIGN KEY (ledger_entry_id, school_owner_id, item_name)
    REFERENCES ledger_entries(id, school_owner_id, item_name)
    ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_store_issuances_owner_issued
  ON store_issuances (school_owner_id, issued_at DESC);
CREATE INDEX IF NOT EXISTS idx_store_issuances_ledger_entry
  ON store_issuances (ledger_entry_id);

CREATE OR REPLACE FUNCTION enforce_store_issuance_quantity()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  purchased_quantity NUMERIC(12, 3);
  already_issued NUMERIC(12, 3);
BEGIN
  SELECT quantity
    INTO purchased_quantity
    FROM ledger_entries
    WHERE id = NEW.ledger_entry_id
      AND school_owner_id = NEW.school_owner_id
      AND item_name = NEW.item_name
    FOR UPDATE;

  IF purchased_quantity IS NULL THEN
    RAISE EXCEPTION 'store issuance must reference an existing owner-scoped ledger item';
  END IF;

  SELECT COALESCE(SUM(issued_quantity), 0)
    INTO already_issued
    FROM store_issuances
    WHERE ledger_entry_id = NEW.ledger_entry_id;

  IF already_issued + NEW.issued_quantity > purchased_quantity THEN
    RAISE EXCEPTION 'store issuance exceeds purchased quantity';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_store_issuances_quantity_limit ON store_issuances;
CREATE TRIGGER trg_store_issuances_quantity_limit
  BEFORE INSERT ON store_issuances
  FOR EACH ROW
  EXECUTE FUNCTION enforce_store_issuance_quantity();

CREATE OR REPLACE FUNCTION prevent_store_issuance_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'store_issuances is append-only: % operations are not permitted', TG_OP;
END;
$$;

DROP TRIGGER IF EXISTS trg_store_issuances_no_update ON store_issuances;
CREATE TRIGGER trg_store_issuances_no_update
  BEFORE UPDATE ON store_issuances
  FOR EACH ROW
  EXECUTE FUNCTION prevent_store_issuance_mutation();

DROP TRIGGER IF EXISTS trg_store_issuances_no_delete ON store_issuances;
CREATE TRIGGER trg_store_issuances_no_delete
  BEFORE DELETE ON store_issuances
  FOR EACH ROW
  EXECUTE FUNCTION prevent_store_issuance_mutation();

COMMENT ON TABLE ledger_entries IS
  'Append-only class-level payment deductions; filter by school_owner_id for owner-scoped ledger visibility.';
COMMENT ON TABLE store_issuances IS
  'Append-only physical fulfillment records, separate from ledger deductions and scoped by school_owner_id.';

COMMIT;
