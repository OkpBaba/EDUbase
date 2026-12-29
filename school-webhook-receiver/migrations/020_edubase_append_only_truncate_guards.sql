BEGIN;

DROP TRIGGER IF EXISTS trg_ledger_entries_no_truncate ON ledger_entries;
CREATE TRIGGER trg_ledger_entries_no_truncate
  BEFORE TRUNCATE ON ledger_entries
  FOR EACH STATEMENT
  EXECUTE FUNCTION prevent_ledger_entry_mutation();

DROP TRIGGER IF EXISTS trg_store_issuances_no_truncate ON store_issuances;
CREATE TRIGGER trg_store_issuances_no_truncate
  BEFORE TRUNCATE ON store_issuances
  FOR EACH STATEMENT
  EXECUTE FUNCTION prevent_store_issuance_mutation();

COMMIT;
