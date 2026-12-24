-- Academic records are separate from immutable payment tickets and ledger entries.
BEGIN;

CREATE TABLE IF NOT EXISTS subjects (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  code TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS assessments (
  id BIGSERIAL PRIMARY KEY,
  class_id BIGINT NOT NULL REFERENCES classes(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  subject_id BIGINT NOT NULL REFERENCES subjects(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  session_id BIGINT NOT NULL REFERENCES academic_sessions(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  created_by_staff_id BIGINT NOT NULL REFERENCES staff(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  title TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('ca', 'test', 'exam')),
  max_score NUMERIC(8, 2) NOT NULL CHECK (max_score > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_assessments_class_session
  ON assessments (class_id, session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_assessments_subject
  ON assessments (subject_id);

CREATE TABLE IF NOT EXISTS student_scores (
  id BIGSERIAL PRIMARY KEY,
  assessment_id BIGINT NOT NULL REFERENCES assessments(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  student_id BIGINT NOT NULL REFERENCES students(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  score NUMERIC(8, 2) NOT NULL CHECK (score >= 0),
  remark TEXT,
  recorded_by_staff_id BIGINT NOT NULL REFERENCES staff(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_student_scores_assessment_student UNIQUE (assessment_id, student_id)
);

CREATE INDEX IF NOT EXISTS idx_student_scores_student_created
  ON student_scores (student_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_student_scores_assessment
  ON student_scores (assessment_id);

CREATE TABLE IF NOT EXISTS question_bank (
  id BIGSERIAL PRIMARY KEY,
  class_id BIGINT NOT NULL REFERENCES classes(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  subject_id BIGINT NOT NULL REFERENCES subjects(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  session_id BIGINT NOT NULL REFERENCES academic_sessions(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  assessment_type TEXT NOT NULL CHECK (assessment_type IN ('ca', 'test', 'exam')),
  question_text TEXT NOT NULL,
  options_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  correct_answer TEXT NOT NULL,
  created_by_staff_id BIGINT NOT NULL REFERENCES staff(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_question_bank_class_subject_session
  ON question_bank (class_id, subject_id, session_id, assessment_type);

COMMIT;
