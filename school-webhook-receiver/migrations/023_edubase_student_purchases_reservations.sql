BEGIN;

CREATE TABLE IF NOT EXISTS student_purchases (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id) ON UPDATE RESTRICT ON DELETE RESTRICT,
  student_id BIGINT NOT NULL,
  session_id BIGINT,
  term TEXT,
  source TEXT NOT NULL CHECK (source IN ('staff', 'parent', 'online')),
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'reserved', 'paid', 'awaiting_collection', 'partially_collected', 'fully_collected', 'cancelled')),
  created_by_staff_id BIGINT REFERENCES staff(id),
  created_by_parent_id BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_student_purchases_student
    FOREIGN KEY (school_id, student_id) REFERENCES students(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT fk_student_purchases_session
    FOREIGN KEY (school_id, session_id) REFERENCES academic_sessions(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT uq_student_purchases_school_id UNIQUE (school_id, id)
);

CREATE TABLE IF NOT EXISTS student_purchase_lines (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id),
  purchase_id BIGINT NOT NULL,
  inventory_item_id BIGINT,
  inventory_item_variation_id BIGINT,
  item_name TEXT NOT NULL,
  item_description TEXT,
  stock_code TEXT,
  variation_label TEXT,
  quantity NUMERIC(12, 3) NOT NULL CHECK (quantity > 0),
  unit_price NUMERIC(14, 2) NOT NULL CHECK (unit_price >= 0),
  line_total NUMERIC(14, 2) NOT NULL CHECK (line_total >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_purchase_lines_purchase
    FOREIGN KEY (school_id, purchase_id) REFERENCES student_purchases(school_id, id)
    ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT fk_purchase_lines_item
    FOREIGN KEY (school_id, inventory_item_id) REFERENCES inventory_items(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT fk_purchase_lines_variation
    FOREIGN KEY (school_id, inventory_item_variation_id) REFERENCES inventory_item_variations(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT uq_student_purchase_lines_school_id UNIQUE (school_id, id)
);

CREATE TABLE IF NOT EXISTS payment_allocations (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id),
  purchase_id BIGINT NOT NULL,
  payment_reference TEXT NOT NULL,
  amount NUMERIC(14, 2) NOT NULL CHECK (amount > 0),
  allocated_by_staff_id BIGINT REFERENCES staff(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_payment_allocations_purchase
    FOREIGN KEY (school_id, purchase_id) REFERENCES student_purchases(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT fk_payment_allocations_ticket
    FOREIGN KEY (payment_reference) REFERENCES payment_tickets(payment_reference)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  UNIQUE (school_id, purchase_id, payment_reference),
  CONSTRAINT uq_payment_allocations_school_id UNIQUE (school_id, id)
);

CREATE TABLE IF NOT EXISTS stock_reservations (
  id BIGSERIAL PRIMARY KEY,
  school_id BIGINT NOT NULL REFERENCES schools(id),
  purchase_id BIGINT NOT NULL,
  purchase_line_id BIGINT NOT NULL,
  inventory_item_id BIGINT NOT NULL,
  inventory_item_variation_id BIGINT,
  quantity NUMERIC(12, 3) NOT NULL CHECK (quantity > 0),
  expires_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'released', 'consumed', 'expired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_stock_reservation_purchase
    FOREIGN KEY (school_id, purchase_id) REFERENCES student_purchases(school_id, id)
    ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT fk_stock_reservation_line
    FOREIGN KEY (school_id, purchase_line_id) REFERENCES student_purchase_lines(school_id, id)
    ON UPDATE RESTRICT ON DELETE CASCADE,
  CONSTRAINT fk_stock_reservation_item
    FOREIGN KEY (school_id, inventory_item_id) REFERENCES inventory_items(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT fk_stock_reservation_variation
    FOREIGN KEY (school_id, inventory_item_variation_id) REFERENCES inventory_item_variations(school_id, id)
    ON UPDATE RESTRICT ON DELETE RESTRICT,
  CONSTRAINT uq_stock_reservations_school_id UNIQUE (school_id, id)
);

CREATE INDEX IF NOT EXISTS idx_student_purchases_student
  ON student_purchases (school_id, student_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stock_reservations_active
  ON stock_reservations (school_id, status, expires_at)
  WHERE status = 'active';

COMMIT;
