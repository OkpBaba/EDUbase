-- Student and staff profiles are kept separate from immutable payment tickets.
BEGIN;

CREATE TABLE IF NOT EXISTS classes (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  level TEXT NOT NULL,
  section TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS academic_sessions (
  id BIGSERIAL PRIMARY KEY,
  session_name TEXT NOT NULL,
  term TEXT NOT NULL,
  is_current BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS students (
  id BIGSERIAL PRIMARY KEY,
  admission_number TEXT NOT NULL UNIQUE,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  current_class_id BIGINT REFERENCES classes(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  guardian_name TEXT,
  guardian_phone TEXT,
  guardian_email TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_students_current_class
  ON students (current_class_id);
CREATE INDEX IF NOT EXISTS idx_students_name
  ON students (last_name, first_name);

CREATE TABLE IF NOT EXISTS staff (
  id BIGSERIAL PRIMARY KEY,
  staff_code TEXT NOT NULL UNIQUE,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'bursar', 'storekeeper', 'teacher')),
  email TEXT,
  phone TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_staff_name
  ON staff (last_name, first_name);
CREATE INDEX IF NOT EXISTS idx_staff_role_status
  ON staff (role, status);

ALTER TABLE ledger_entries
  ADD COLUMN IF NOT EXISTS student_id BIGINT;
ALTER TABLE ledger_entries
  ADD COLUMN IF NOT EXISTS recorded_by_staff_id BIGINT;
ALTER TABLE store_issuances
  ADD COLUMN IF NOT EXISTS student_id BIGINT;
ALTER TABLE store_issuances
  ADD COLUMN IF NOT EXISTS recorded_by_staff_id BIGINT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.ledger_entries'::regclass
      AND conname = 'fk_ledger_entries_student'
  ) THEN
    ALTER TABLE ledger_entries
      ADD CONSTRAINT fk_ledger_entries_student
      FOREIGN KEY (student_id) REFERENCES students(id)
      ON UPDATE RESTRICT ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.ledger_entries'::regclass
      AND conname = 'fk_ledger_entries_recorded_by_staff'
  ) THEN
    ALTER TABLE ledger_entries
      ADD CONSTRAINT fk_ledger_entries_recorded_by_staff
      FOREIGN KEY (recorded_by_staff_id) REFERENCES staff(id)
      ON UPDATE RESTRICT ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.store_issuances'::regclass
      AND conname = 'fk_store_issuances_student'
  ) THEN
    ALTER TABLE store_issuances
      ADD CONSTRAINT fk_store_issuances_student
      FOREIGN KEY (student_id) REFERENCES students(id)
      ON UPDATE RESTRICT ON DELETE RESTRICT;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.store_issuances'::regclass
      AND conname = 'fk_store_issuances_recorded_by_staff'
  ) THEN
    ALTER TABLE store_issuances
      ADD CONSTRAINT fk_store_issuances_recorded_by_staff
      FOREIGN KEY (recorded_by_staff_id) REFERENCES staff(id)
      ON UPDATE RESTRICT ON DELETE RESTRICT;
  END IF;
END;
$$;

CREATE INDEX IF NOT EXISTS idx_ledger_entries_student_created
  ON ledger_entries (student_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_entries_recorded_by_staff
  ON ledger_entries (recorded_by_staff_id);
CREATE INDEX IF NOT EXISTS idx_store_issuances_student_issued
  ON store_issuances (student_id, issued_at DESC);
CREATE INDEX IF NOT EXISTS idx_store_issuances_recorded_by_staff
  ON store_issuances (recorded_by_staff_id);

COMMIT;
