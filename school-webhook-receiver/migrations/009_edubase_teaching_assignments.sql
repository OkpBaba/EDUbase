-- Which classes and subjects each teacher handles, plus skills and conduct records.
BEGIN;

-- subject_id NULL = class (form) teacher: every subject of that class plus skills records.
CREATE TABLE IF NOT EXISTS teaching_assignments (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id),
  staff_id BIGINT NOT NULL REFERENCES staff(id) ON DELETE CASCADE,
  class_id BIGINT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  subject_id BIGINT REFERENCES subjects(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS teaching_assignments_unique
  ON teaching_assignments (school_id, staff_id, class_id, COALESCE(subject_id, 0));
CREATE INDEX IF NOT EXISTS teaching_assignments_staff ON teaching_assignments (school_id, staff_id);

CREATE TABLE IF NOT EXISTS student_skill_records (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id),
  student_id BIGINT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  session_id BIGINT NOT NULL REFERENCES academic_sessions(id) ON DELETE CASCADE,
  domain TEXT NOT NULL CHECK (domain IN ('psychomotor', 'affective', 'physical_health')),
  trait TEXT NOT NULL,
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  recorded_by_staff_id BIGINT REFERENCES staff(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS student_skill_records_unique
  ON student_skill_records (school_id, student_id, session_id, domain, trait);

CREATE TABLE IF NOT EXISTS student_term_notes (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id),
  student_id BIGINT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  session_id BIGINT NOT NULL REFERENCES academic_sessions(id) ON DELETE CASCADE,
  strengths TEXT NOT NULL DEFAULT '',
  recorded_by_staff_id BIGINT REFERENCES staff(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (school_id, student_id, session_id)
);

COMMIT;
