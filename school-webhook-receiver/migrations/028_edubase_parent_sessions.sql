BEGIN;

CREATE TABLE IF NOT EXISTS parent_sessions (
  token_hash TEXT PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id),
  parent_id BIGINT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_parent_sessions_parent
    FOREIGN KEY (school_id, parent_id)
    REFERENCES parent_accounts(school_id, id)
    ON UPDATE RESTRICT ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_parent_sessions_expiry
  ON parent_sessions (expires_at);

COMMIT;
