BEGIN;

CREATE OR REPLACE FUNCTION prevent_inventory_adjustment_mutation()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'inventory_adjustments is append-only: % operations are not permitted', TG_OP;
END;
$$;

DROP TRIGGER IF EXISTS trg_inventory_adjustments_no_update ON inventory_adjustments;
CREATE TRIGGER trg_inventory_adjustments_no_update
  BEFORE UPDATE ON inventory_adjustments
  FOR EACH ROW EXECUTE FUNCTION prevent_inventory_adjustment_mutation();

DROP TRIGGER IF EXISTS trg_inventory_adjustments_no_delete ON inventory_adjustments;
CREATE TRIGGER trg_inventory_adjustments_no_delete
  BEFORE DELETE ON inventory_adjustments
  FOR EACH ROW EXECUTE FUNCTION prevent_inventory_adjustment_mutation();

DROP TRIGGER IF EXISTS trg_inventory_adjustments_no_truncate ON inventory_adjustments;
CREATE TRIGGER trg_inventory_adjustments_no_truncate
  BEFORE TRUNCATE ON inventory_adjustments
  FOR EACH STATEMENT EXECUTE FUNCTION prevent_inventory_adjustment_mutation();

COMMIT;
