-- Add tenant ownership without touching immutable payment, ledger, or issuance triggers.
BEGIN;

CREATE TABLE IF NOT EXISTS schools (
  id BIGSERIAL PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE
    CHECK (slug ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'),
  name TEXT NOT NULL,
  admin_api_key_hash TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO schools (slug, name, status)
VALUES ('default', 'EDUBASE Default School', 'active')
ON CONFLICT (slug) DO NOTHING;

DO $$
DECLARE
  default_school_id BIGINT;
  table_name TEXT;
  has_null_school BOOLEAN;
  constraint_name TEXT;
  tenant_tables TEXT[] := ARRAY[
    'classes',
    'academic_sessions',
    'students',
    'staff',
    'payment_tickets',
    'ledger_entries',
    'store_issuances',
    'receipt_dispatches',
    'subjects',
    'assessments',
    'student_scores',
    'question_bank',
    'receipt_details',
    'webhook_delivery_log',
    'webhook_capture'
  ];
  immutable_tables TEXT[] := ARRAY[
    'payment_tickets',
    'ledger_entries',
    'store_issuances'
  ];
BEGIN
  SELECT id INTO STRICT default_school_id
  FROM public.schools
  WHERE slug = 'default';

  FOREACH table_name IN ARRAY tenant_tables LOOP
    -- PostgreSQL supplies this constant default for existing rows without issuing
    -- row-level UPDATEs, which would be rejected by the append-only table triggers.
    EXECUTE format(
      'ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS school_id BIGINT DEFAULT %s',
      table_name,
      default_school_id
    );

    EXECUTE format(
      'SELECT EXISTS (SELECT 1 FROM public.%I WHERE school_id IS NULL)',
      table_name
    ) INTO has_null_school;

    IF has_null_school AND table_name = ANY (immutable_tables) THEN
      RAISE EXCEPTION
        'Cannot backfill NULL school_id values in append-only table % without modifying its immutability trigger',
        table_name;
    ELSIF has_null_school THEN
      EXECUTE format(
        'UPDATE public.%I SET school_id = %s WHERE school_id IS NULL',
        table_name,
        default_school_id
      );
    END IF;

    EXECUTE format(
      'ALTER TABLE public.%I ALTER COLUMN school_id SET NOT NULL',
      table_name
    );
    EXECUTE format(
      'ALTER TABLE public.%I ALTER COLUMN school_id DROP DEFAULT',
      table_name
    );

    constraint_name := format('fk_%s_school', table_name);
    IF NOT EXISTS (
      SELECT 1
      FROM pg_constraint
      WHERE conrelid = format('public.%I', table_name)::regclass
        AND conname = constraint_name
    ) THEN
      EXECUTE format(
        'ALTER TABLE public.%I ADD CONSTRAINT %I
         FOREIGN KEY (school_id) REFERENCES public.schools(id)
         ON UPDATE RESTRICT ON DELETE RESTRICT',
        table_name,
        constraint_name
      );
    END IF;

    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I ON public.%I (school_id)',
      format('idx_%s_school_id', table_name),
      table_name
    );
  END LOOP;
END;
$$;

COMMIT;
