-- Per-school webhook secrets, staff logins, and per-school (not global) unique codes.
BEGIN;

ALTER TABLE schools ADD COLUMN IF NOT EXISTS webhook_secret TEXT;
ALTER TABLE staff ADD COLUMN IF NOT EXISTS password_hash TEXT;

CREATE TABLE IF NOT EXISTS staff_sessions (
  token_hash TEXT PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id),
  staff_id BIGINT NOT NULL REFERENCES staff(id),
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Two schools must be able to use the same admission number, staff code, or subject code.
ALTER TABLE students DROP CONSTRAINT IF EXISTS students_admission_number_key;
ALTER TABLE staff DROP CONSTRAINT IF EXISTS staff_staff_code_key;
ALTER TABLE subjects DROP CONSTRAINT IF EXISTS subjects_code_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_students_school_admission ON students (school_id, admission_number);
CREATE UNIQUE INDEX IF NOT EXISTS uq_staff_school_code ON staff (school_id, staff_code);
CREATE UNIQUE INDEX IF NOT EXISTS uq_subjects_school_code ON subjects (school_id, code);

COMMIT;
