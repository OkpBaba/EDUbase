BEGIN;

ALTER TABLE collection_records
  ADD COLUMN IF NOT EXISTS inventory_item_id BIGINT,
  ADD COLUMN IF NOT EXISTS inventory_item_variation_id BIGINT;

ALTER TABLE collection_records
  DROP CONSTRAINT IF EXISTS fk_collection_record_item;
ALTER TABLE collection_records
  ADD CONSTRAINT fk_collection_record_item
  FOREIGN KEY (school_id, inventory_item_id)
  REFERENCES inventory_items(school_id, id)
  ON UPDATE RESTRICT ON DELETE RESTRICT;

ALTER TABLE collection_records
  DROP CONSTRAINT IF EXISTS fk_collection_record_variation;
ALTER TABLE collection_records
  ADD CONSTRAINT fk_collection_record_variation
  FOREIGN KEY (school_id, inventory_item_variation_id)
  REFERENCES inventory_item_variations(school_id, id)
  ON UPDATE RESTRICT ON DELETE RESTRICT;

ALTER TABLE inventory_stock_movements
  DROP CONSTRAINT IF EXISTS ck_inventory_stock_movement_reference;
ALTER TABLE inventory_stock_movements
  ADD CONSTRAINT ck_inventory_stock_movement_reference
  CHECK (
    (movement_type = 'received' AND store_issuance_id IS NULL)
    OR
    (movement_type = 'issued' AND
      (store_issuance_id IS NOT NULL OR inventory_item_variation_id IS NOT NULL))
  );

ALTER TABLE inventory_stock_movements
  ADD COLUMN IF NOT EXISTS purchase_collection_id BIGINT;

ALTER TABLE inventory_stock_movements
  DROP CONSTRAINT IF EXISTS ck_inventory_stock_movement_reference;
ALTER TABLE inventory_stock_movements
  ADD CONSTRAINT ck_inventory_stock_movement_reference
  CHECK (
    (movement_type = 'received' AND store_issuance_id IS NULL AND purchase_collection_id IS NULL)
    OR
    (movement_type = 'issued' AND
      (store_issuance_id IS NOT NULL OR purchase_collection_id IS NOT NULL))
  );

ALTER TABLE inventory_stock_movements
  ADD CONSTRAINT fk_inventory_stock_collection
  FOREIGN KEY (school_id, purchase_collection_id)
  REFERENCES collection_records(school_id, id)
  ON UPDATE RESTRICT ON DELETE RESTRICT;

COMMIT;
