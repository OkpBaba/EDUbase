BEGIN;

CREATE TABLE IF NOT EXISTS platform_support_access (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id),
  support_actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS parent_reminders (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id),
  parent_id BIGINT,
  student_id BIGINT,
  reminder_type TEXT NOT NULL CHECK (reminder_type IN ('payment', 'collection', 'resumption', 'general')),
  channel TEXT NOT NULL CHECK (channel IN ('email', 'sms', 'whatsapp')),
  message TEXT NOT NULL,
  scheduled_at TIMESTAMPTZ NOT NULL,
  sent_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_parent_reminder_parent
    FOREIGN KEY (school_id, parent_id) REFERENCES parent_accounts(school_id, id)
    ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT fk_parent_reminder_student
    FOREIGN KEY (school_id, student_id) REFERENCES students(school_id, id)
    ON UPDATE RESTRICT ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_support_access_school
  ON platform_support_access (school_id, granted_at DESC);
CREATE INDEX IF NOT EXISTS idx_parent_reminders_due
  ON parent_reminders (school_id, status, scheduled_at);

COMMIT;
