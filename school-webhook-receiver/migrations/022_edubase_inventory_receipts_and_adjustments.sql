BEGIN;

CREATE TABLE IF NOT EXISTS inventory_receipts (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  supplier_source TEXT NOT NULL CHECK (length(btrim(supplier_source)) BETWEEN 1 AND 160),
  delivery_reference TEXT,
  received_at DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected')),
  received_by_staff_id BIGINT REFERENCES staff(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  approved_by_staff_id BIGINT REFERENCES staff(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  approved_at TIMESTAMPTZ,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE inventory_receipts
  ADD CONSTRAINT uq_inventory_receipts_school_id UNIQUE (school_id, id);

CREATE TABLE IF NOT EXISTS inventory_receipt_lines (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  receipt_id BIGINT NOT NULL,
  inventory_item_id BIGINT NOT NULL,
  inventory_item_variation_id BIGINT,
  quantity NUMERIC(12, 3) NOT NULL CHECK (quantity > 0),
  unit_cost NUMERIC(14, 2) NOT NULL CHECK (unit_cost >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_inventory_receipt_line_receipt
    FOREIGN KEY (school_id, receipt_id)
    REFERENCES inventory_receipts(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT fk_inventory_receipt_line_item
    FOREIGN KEY (school_id, inventory_item_id)
    REFERENCES inventory_items(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT fk_inventory_receipt_line_variation
    FOREIGN KEY (school_id, inventory_item_variation_id)
    REFERENCES inventory_item_variations(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS inventory_adjustments (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  inventory_item_id BIGINT NOT NULL,
  inventory_item_variation_id BIGINT,
  adjustment_type TEXT NOT NULL
    CHECK (adjustment_type IN ('damaged', 'missing', 'returned', 'miscounted')),
  quantity NUMERIC(12, 3) NOT NULL CHECK (quantity > 0),
  reason TEXT NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  recorded_by_staff_id BIGINT REFERENCES staff(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  approved_by_staff_id BIGINT REFERENCES staff(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  approved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_inventory_adjustment_item
    FOREIGN KEY (school_id, inventory_item_id)
    REFERENCES inventory_items(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT fk_inventory_adjustment_variation
    FOREIGN KEY (school_id, inventory_item_variation_id)
    REFERENCES inventory_item_variations(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_adjustments_school_id
  ON inventory_adjustments (school_id, id);

CREATE INDEX IF NOT EXISTS idx_inventory_receipts_school_status
  ON inventory_receipts (school_id, status, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_inventory_receipt_lines_receipt
  ON inventory_receipt_lines (school_id, receipt_id);
CREATE INDEX IF NOT EXISTS idx_inventory_adjustments_item
  ON inventory_adjustments (school_id, inventory_item_id, created_at DESC);

COMMIT;
