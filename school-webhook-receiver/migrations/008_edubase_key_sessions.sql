-- Sessions for admin-key and developer sign-ins, so keys are typed once and never kept in the browser.
BEGIN;

ALTER TABLE staff_sessions ALTER COLUMN school_id DROP NOT NULL;
ALTER TABLE staff_sessions ALTER COLUMN staff_id DROP NOT NULL;
ALTER TABLE staff_sessions ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'staff';
ALTER TABLE staff_sessions DROP CONSTRAINT IF EXISTS staff_sessions_kind_check;
ALTER TABLE staff_sessions ADD CONSTRAINT staff_sessions_kind_check CHECK (
  (kind = 'staff' AND staff_id IS NOT NULL AND school_id IS NOT NULL) OR
  (kind = 'school_key' AND school_id IS NOT NULL) OR
  (kind = 'platform')
);

COMMIT;
