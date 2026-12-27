-- Store each school's public-home and signed-in portal branding separately.
BEGIN;
ALTER TABLE schools
  ADD COLUMN IF NOT EXISTS home_page JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS portal_page JSONB NOT NULL DEFAULT '{}'::jsonb;
COMMIT;
