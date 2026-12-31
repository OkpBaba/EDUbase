BEGIN;

CREATE UNIQUE INDEX IF NOT EXISTS uq_students_school_id
  ON students (school_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_classes_school_id
  ON classes (school_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_academic_sessions_school_id
  ON academic_sessions (school_id, id);

ALTER TABLE inventory_items
  ADD COLUMN IF NOT EXISTS category TEXT,
  ADD COLUMN IF NOT EXISTS description TEXT,
  ADD COLUMN IF NOT EXISTS stock_code TEXT,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS applicable_level TEXT,
  ADD COLUMN IF NOT EXISTS applicable_class_id BIGINT REFERENCES classes(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS book_level TEXT,
  ADD COLUMN IF NOT EXISTS book_subject TEXT,
  ADD COLUMN IF NOT EXISTS edition TEXT,
  ADD COLUMN IF NOT EXISTS term TEXT,
  ADD COLUMN IF NOT EXISTS low_stock_threshold NUMERIC(12, 3) NOT NULL DEFAULT 0
    CHECK (low_stock_threshold >= 0);

ALTER TABLE inventory_items
  DROP CONSTRAINT IF EXISTS inventory_items_status_check;
ALTER TABLE inventory_items
  ADD CONSTRAINT inventory_items_status_check
  CHECK (status IN ('active', 'inactive', 'discontinued'));

CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_items_school_stock_code
  ON inventory_items (school_id, lower(stock_code))
  WHERE stock_code IS NOT NULL;

CREATE TABLE IF NOT EXISTS inventory_item_variations (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  inventory_item_id BIGINT NOT NULL,
  variation_type TEXT NOT NULL CHECK (variation_type IN ('size', 'colour')),
  variation_value TEXT NOT NULL CHECK (length(btrim(variation_value)) BETWEEN 1 AND 80),
  stock_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_inventory_variation_item
    FOREIGN KEY (school_id, inventory_item_id)
    REFERENCES inventory_items(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT uq_inventory_variations_school_id UNIQUE (school_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_variations_school_value
  ON inventory_item_variations (school_id, inventory_item_id, variation_type, lower(variation_value));

CREATE UNIQUE INDEX IF NOT EXISTS uq_inventory_variations_school_stock_code
  ON inventory_item_variations (school_id, lower(stock_code))
  WHERE stock_code IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_inventory_variations_item
  ON inventory_item_variations (school_id, inventory_item_id);

ALTER TABLE inventory_stock_movements
  ADD COLUMN IF NOT EXISTS inventory_item_variation_id BIGINT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.inventory_stock_movements'::regclass
      AND conname = 'fk_inventory_stock_movement_variation'
  ) THEN
    ALTER TABLE inventory_stock_movements
      ADD CONSTRAINT fk_inventory_stock_movement_variation
      FOREIGN KEY (school_id, inventory_item_variation_id)
      REFERENCES inventory_item_variations(school_id, id)
      ON UPDATE RESTRICT ON DELETE RESTRICT;
  END IF;
END;
$$;

COMMIT;
