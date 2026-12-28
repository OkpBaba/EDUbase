BEGIN;

CREATE TABLE IF NOT EXISTS inventory_items (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  unit_price NUMERIC(14, 2) NOT NULL CHECK (unit_price >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_inventory_items_school_id UNIQUE (school_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_inventory_items_school_name
  ON inventory_items (school_id, lower(name));

CREATE TABLE IF NOT EXISTS inventory_stock_movements (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL,
  inventory_item_id BIGINT NOT NULL,
  movement_type TEXT NOT NULL CHECK (movement_type IN ('received', 'issued')),
  quantity NUMERIC(12, 3) NOT NULL CHECK (quantity > 0),
  recorded_by_staff_id BIGINT REFERENCES staff(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  store_issuance_id BIGINT REFERENCES store_issuances(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_inventory_stock_movements_item
    FOREIGN KEY (school_id, inventory_item_id)
    REFERENCES inventory_items(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT ck_inventory_stock_movement_reference
    CHECK (
      (movement_type = 'received' AND store_issuance_id IS NULL)
      OR (movement_type = 'issued' AND store_issuance_id IS NOT NULL)
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_inventory_stock_movements_issuance
  ON inventory_stock_movements (store_issuance_id)
  WHERE store_issuance_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_inventory_stock_movements_item_created
  ON inventory_stock_movements (school_id, inventory_item_id, created_at DESC);

CREATE OR REPLACE FUNCTION prevent_inventory_stock_movement_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'inventory_stock_movements is append-only: % operations are not permitted', TG_OP;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_inventory_stock_movements_no_update ON inventory_stock_movements;
CREATE TRIGGER trg_inventory_stock_movements_no_update
  BEFORE UPDATE ON inventory_stock_movements
  FOR EACH ROW
  EXECUTE FUNCTION prevent_inventory_stock_movement_mutation();

DROP TRIGGER IF EXISTS trg_inventory_stock_movements_no_delete ON inventory_stock_movements;
CREATE TRIGGER trg_inventory_stock_movements_no_delete
  BEFORE DELETE ON inventory_stock_movements
  FOR EACH ROW
  EXECUTE FUNCTION prevent_inventory_stock_movement_mutation();

DROP TRIGGER IF EXISTS trg_inventory_stock_movements_no_truncate ON inventory_stock_movements;
CREATE TRIGGER trg_inventory_stock_movements_no_truncate
  BEFORE TRUNCATE ON inventory_stock_movements
  FOR EACH STATEMENT
  EXECUTE FUNCTION prevent_inventory_stock_movement_mutation();

ALTER TABLE ledger_entries
  ADD COLUMN IF NOT EXISTS inventory_item_id BIGINT;
ALTER TABLE store_issuances
  ADD COLUMN IF NOT EXISTS inventory_item_id BIGINT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.ledger_entries'::regclass
      AND conname = 'fk_ledger_entries_inventory_item'
  ) THEN
    ALTER TABLE ledger_entries
      ADD CONSTRAINT fk_ledger_entries_inventory_item
      FOREIGN KEY (school_id, inventory_item_id)
      REFERENCES inventory_items(school_id, id)
      ON UPDATE RESTRICT ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.store_issuances'::regclass
      AND conname = 'fk_store_issuances_inventory_item'
  ) THEN
    ALTER TABLE store_issuances
      ADD CONSTRAINT fk_store_issuances_inventory_item
      FOREIGN KEY (school_id, inventory_item_id)
      REFERENCES inventory_items(school_id, id)
      ON UPDATE RESTRICT ON DELETE RESTRICT;
  END IF;
END;
$$;

COMMIT;
