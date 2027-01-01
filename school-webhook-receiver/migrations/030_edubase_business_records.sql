-- Business records: receipts, invoices and expenses entered by front-desk staff, with the books they feed.
-- Independent of the payment webhook. Every record table is append-only; mistakes are fixed by reversals.
BEGIN;

-- Front-desk roles. Existing roles are kept as they were.
ALTER TABLE staff DROP CONSTRAINT IF EXISTS staff_role_check;
ALTER TABLE staff
  ADD CONSTRAINT staff_role_check
  CHECK (role IN ('owner', 'admin', 'bursar', 'storekeeper', 'teacher', 'receptionist', 'secretary'));

-- Gapless numbering per school and document type. The only mutable table here, changed only under a row lock.
CREATE TABLE IF NOT EXISTS records_number_sequences (
  school_id BIGINT NOT NULL REFERENCES schools(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  doc_type TEXT NOT NULL CHECK (doc_type IN ('receipt', 'invoice', 'expense')),
  last_number BIGINT NOT NULL DEFAULT 0 CHECK (last_number >= 0),
  PRIMARY KEY (school_id, doc_type)
);

CREATE TABLE IF NOT EXISTS records_documents (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  doc_type TEXT NOT NULL CHECK (doc_type IN ('receipt', 'invoice', 'expense')),
  doc_number BIGINT NOT NULL CHECK (doc_number > 0),
  term_id BIGINT NOT NULL REFERENCES academic_sessions(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  paid_at TIMESTAMPTZ NOT NULL,
  entered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  late BOOLEAN NOT NULL,
  entered_by_staff_id BIGINT NOT NULL REFERENCES staff(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  entered_by_name TEXT NOT NULL CHECK (length(btrim(entered_by_name)) BETWEEN 1 AND 160),
  party_name TEXT NOT NULL CHECK (length(btrim(party_name)) BETWEEN 1 AND 160),
  category TEXT CHECK (category IS NULL OR length(btrim(category)) BETWEEN 1 AND 80),
  payment_method TEXT NOT NULL CHECK (payment_method IN ('cash', 'bank_transfer', 'pos', 'cheque', 'other')),
  financial_institution TEXT NOT NULL CHECK (length(btrim(financial_institution)) BETWEEN 1 AND 120),
  total NUMERIC(14, 2) NOT NULL CHECK (total > 0),
  notes TEXT CHECK (notes IS NULL OR length(notes) <= 500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_records_documents_number UNIQUE (school_id, doc_type, doc_number),
  CONSTRAINT uq_records_documents_school_id UNIQUE (school_id, id),
  CONSTRAINT ck_records_expense_category CHECK ((doc_type = 'expense') = (category IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_records_documents_term
  ON records_documents (school_id, term_id, doc_type);
CREATE INDEX IF NOT EXISTS idx_records_documents_entered_by
  ON records_documents (school_id, entered_by_staff_id, entered_at);
CREATE INDEX IF NOT EXISTS idx_records_documents_late
  ON records_documents (school_id, late) WHERE late;

CREATE TABLE IF NOT EXISTS records_document_lines (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  document_id BIGINT NOT NULL,
  line_no INTEGER NOT NULL CHECK (line_no > 0),
  inventory_item_id BIGINT,
  inventory_item_variation_id BIGINT,
  description TEXT NOT NULL CHECK (length(btrim(description)) BETWEEN 1 AND 200),
  quantity NUMERIC(12, 3) NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(14, 2) NOT NULL CHECK (unit_price >= 0),
  amount NUMERIC(14, 2) NOT NULL CHECK (amount >= 0),
  CONSTRAINT ck_records_line_amount CHECK (amount = ROUND(quantity * unit_price, 2)),
  CONSTRAINT uq_records_document_line UNIQUE (document_id, line_no),
  CONSTRAINT fk_records_line_document
    FOREIGN KEY (school_id, document_id)
    REFERENCES records_documents(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT fk_records_line_item
    FOREIGN KEY (school_id, inventory_item_id)
    REFERENCES inventory_items(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT fk_records_line_variation
    FOREIGN KEY (school_id, inventory_item_variation_id)
    REFERENCES inventory_item_variations(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT uq_records_document_lines_school_id UNIQUE (school_id, id)
);

CREATE TABLE IF NOT EXISTS records_reversals (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  document_id BIGINT NOT NULL,
  reason TEXT NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  reversed_by_staff_id BIGINT NOT NULL REFERENCES staff(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  reversed_by_name TEXT NOT NULL CHECK (length(btrim(reversed_by_name)) BETWEEN 1 AND 160),
  reversed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_records_reversal_document UNIQUE (document_id),
  CONSTRAINT fk_records_reversal_document
    FOREIGN KEY (school_id, document_id)
    REFERENCES records_documents(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS records_stock_counts (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  inventory_item_id BIGINT NOT NULL,
  inventory_item_variation_id BIGINT,
  system_quantity NUMERIC(12, 3) NOT NULL,
  counted_quantity NUMERIC(12, 3) NOT NULL CHECK (counted_quantity >= 0),
  difference NUMERIC(12, 3) NOT NULL,
  counted_by_staff_id BIGINT NOT NULL REFERENCES staff(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  counted_by_name TEXT NOT NULL CHECK (length(btrim(counted_by_name)) BETWEEN 1 AND 160),
  counted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_records_count_difference CHECK (difference = counted_quantity - system_quantity),
  CONSTRAINT uq_records_stock_counts_school_id UNIQUE (school_id, id),
  CONSTRAINT fk_records_count_item
    FOREIGN KEY (school_id, inventory_item_id)
    REFERENCES inventory_items(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT fk_records_count_variation
    FOREIGN KEY (school_id, inventory_item_variation_id)
    REFERENCES inventory_item_variations(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT
);

-- Every change to stock is one entry here. Stock on hand is the signed sum of these entries.
CREATE TABLE IF NOT EXISTS records_stock_entries (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  inventory_item_id BIGINT NOT NULL,
  inventory_item_variation_id BIGINT,
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  reason TEXT NOT NULL CHECK (reason IN ('stock_in', 'sale', 'sale_reversal', 'count_adjustment')),
  quantity NUMERIC(12, 3) NOT NULL CHECK (quantity > 0),
  document_id BIGINT,
  stock_count_id BIGINT,
  recorded_by_staff_id BIGINT NOT NULL REFERENCES staff(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  recorded_by_name TEXT NOT NULL CHECK (length(btrim(recorded_by_name)) BETWEEN 1 AND 160),
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_records_stock_direction CHECK (
    (reason IN ('stock_in', 'sale_reversal') AND direction = 'in')
    OR (reason = 'sale' AND direction = 'out')
    OR reason = 'count_adjustment'
  ),
  CONSTRAINT ck_records_stock_source CHECK (
    (reason IN ('sale', 'sale_reversal') AND document_id IS NOT NULL AND stock_count_id IS NULL)
    OR (reason = 'count_adjustment' AND stock_count_id IS NOT NULL AND document_id IS NULL)
    OR (reason = 'stock_in' AND document_id IS NULL AND stock_count_id IS NULL)
  ),
  CONSTRAINT fk_records_stock_item
    FOREIGN KEY (school_id, inventory_item_id)
    REFERENCES inventory_items(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT fk_records_stock_variation
    FOREIGN KEY (school_id, inventory_item_variation_id)
    REFERENCES inventory_item_variations(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT fk_records_stock_document
    FOREIGN KEY (school_id, document_id)
    REFERENCES records_documents(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT fk_records_stock_count
    FOREIGN KEY (school_id, stock_count_id)
    REFERENCES records_stock_counts(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_records_stock_entries_item
  ON records_stock_entries (school_id, inventory_item_id, inventory_item_variation_id);

-- Append-only guards, the same pattern as migration 026.
CREATE OR REPLACE FUNCTION prevent_records_mutation()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % operations are not permitted', TG_TABLE_NAME, TG_OP;
END;
$$;

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'records_documents', 'records_document_lines', 'records_reversals',
    'records_stock_counts', 'records_stock_entries'
  ] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_%I_no_update ON %I', t, t);
    EXECUTE format('CREATE TRIGGER trg_%I_no_update BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION prevent_records_mutation()', t, t);
    EXECUTE format('DROP TRIGGER IF EXISTS trg_%I_no_delete ON %I', t, t);
    EXECUTE format('CREATE TRIGGER trg_%I_no_delete BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION prevent_records_mutation()', t, t);
    EXECUTE format('DROP TRIGGER IF EXISTS trg_%I_no_truncate ON %I', t, t);
    EXECUTE format('CREATE TRIGGER trg_%I_no_truncate BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION prevent_records_mutation()', t, t);
  END LOOP;
END;
$$;

COMMIT;
