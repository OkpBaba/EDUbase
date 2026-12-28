-- Class-and-subject results (CA1, CA2, exam), admin-set score ratios and comment bank,
-- subject enrolment per class and term, attendance, and extra skills areas.
BEGIN;

ALTER TABLE schools
  ADD COLUMN IF NOT EXISTS score_ratio JSONB NOT NULL DEFAULT '{"ca1":20,"ca2":20,"exam":60}'::jsonb;

CREATE TABLE IF NOT EXISTS subject_enrolments (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id),
  session_id BIGINT NOT NULL REFERENCES academic_sessions(id) ON DELETE CASCADE,
  class_id BIGINT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  subject_id BIGINT NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
  student_id BIGINT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (school_id, session_id, class_id, subject_id, student_id)
);

CREATE TABLE IF NOT EXISTS result_comments (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id),
  comment_text TEXT NOT NULL CHECK (char_length(comment_text) BETWEEN 1 AND 160),
  min_percentage INTEGER CHECK (min_percentage BETWEEN 0 AND 100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS subject_results (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id),
  session_id BIGINT NOT NULL REFERENCES academic_sessions(id) ON DELETE CASCADE,
  class_id BIGINT NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  subject_id BIGINT NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
  student_id BIGINT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  ca1 NUMERIC(6, 2) NOT NULL CHECK (ca1 >= 0),
  ca2 NUMERIC(6, 2) NOT NULL CHECK (ca2 >= 0),
  exam NUMERIC(6, 2) NOT NULL CHECK (exam >= 0),
  total NUMERIC(6, 2) NOT NULL CHECK (total >= 0),
  grade TEXT NOT NULL,
  comment TEXT NOT NULL DEFAULT '',
  recorded_by_staff_id BIGINT REFERENCES staff(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (school_id, session_id, class_id, subject_id, student_id)
);

CREATE TABLE IF NOT EXISTS student_attendance (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id),
  session_id BIGINT NOT NULL REFERENCES academic_sessions(id) ON DELETE CASCADE,
  student_id BIGINT NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  times_present INTEGER NOT NULL CHECK (times_present >= 0),
  times_school_opened INTEGER NOT NULL CHECK (times_school_opened >= 0),
  recorded_by_staff_id BIGINT REFERENCES staff(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (school_id, session_id, student_id),
  CHECK (times_present <= times_school_opened)
);

-- Punctuality and spirituality are rated like the other skills areas.
ALTER TABLE student_skill_records DROP CONSTRAINT IF EXISTS student_skill_records_domain_check;
ALTER TABLE student_skill_records ADD CONSTRAINT student_skill_records_domain_check
  CHECK (domain IN ('psychomotor', 'affective', 'physical_health', 'punctuality', 'spirituality'));

-- Punctuality ratings already recorded under behaviour move to their own area.
UPDATE student_skill_records SET domain = 'punctuality'
WHERE domain = 'affective' AND trait = 'Punctuality';

COMMIT;
