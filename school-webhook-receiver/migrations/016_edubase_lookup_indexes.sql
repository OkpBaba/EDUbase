-- Indexes for lookups and cascading deletes that the earlier migrations did not cover.
CREATE INDEX IF NOT EXISTS staff_sessions_staff ON staff_sessions (staff_id);
CREATE INDEX IF NOT EXISTS staff_sessions_expires ON staff_sessions (expires_at);
CREATE INDEX IF NOT EXISTS teaching_assignments_class ON teaching_assignments (class_id);
CREATE INDEX IF NOT EXISTS teaching_assignments_subject ON teaching_assignments (subject_id);
