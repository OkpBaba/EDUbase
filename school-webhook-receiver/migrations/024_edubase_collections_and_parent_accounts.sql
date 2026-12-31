BEGIN;

CREATE TABLE IF NOT EXISTS collection_records (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id),
  purchase_id BIGINT NOT NULL,
  purchase_line_id BIGINT NOT NULL,
  quantity_collected NUMERIC(12, 3) NOT NULL CHECK (quantity_collected > 0),
  collected_by_staff_id BIGINT REFERENCES staff(id),
  recipient_name TEXT,
  confirmation_method TEXT NOT NULL DEFAULT 'staff_confirmation'
    CHECK (confirmation_method IN ('staff_confirmation', 'signature', 'pin', 'qr')),
  confirmation_reference TEXT,
  collected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_collection_purchase
    FOREIGN KEY (school_id, purchase_id) REFERENCES student_purchases(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT fk_collection_line
    FOREIGN KEY (school_id, purchase_line_id) REFERENCES student_purchase_lines(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT uq_collection_records_school_id UNIQUE (school_id, id)
);

CREATE TABLE IF NOT EXISTS parent_accounts (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id),
  login_code TEXT NOT NULL,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  phone TEXT,
  email TEXT,
  password_hash TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (school_id, login_code),
  CONSTRAINT uq_parent_accounts_school_id UNIQUE (school_id, id)
);

CREATE TABLE IF NOT EXISTS parent_student_links (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id),
  parent_id BIGINT NOT NULL,
  student_id BIGINT NOT NULL,
  relationship TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (school_id, parent_id, student_id),
  CONSTRAINT fk_parent_link_parent
    FOREIGN KEY (school_id, parent_id) REFERENCES parent_accounts(school_id, id)
    ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT fk_parent_link_student
    FOREIGN KEY (school_id, student_id) REFERENCES students(school_id, id)
    ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT uq_parent_student_links_school_id UNIQUE (school_id, id)
);

ALTER TABLE student_purchases
  ADD CONSTRAINT fk_student_purchases_parent
  FOREIGN KEY (school_id, created_by_parent_id)
  REFERENCES parent_accounts(school_id, id)
  ON UPDATE RESTRICT ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS idx_collection_purchase
  ON collection_records (school_id, purchase_id, collected_at DESC);
CREATE INDEX IF NOT EXISTS idx_parent_links_student
  ON parent_student_links (school_id, student_id);

COMMIT;
