-- Each school's own sign-in page: title, tagline, logo and colours. Display settings only.
BEGIN;
ALTER TABLE schools ADD COLUMN IF NOT EXISTS sign_in_page JSONB NOT NULL DEFAULT '{}'::jsonb;
COMMIT;
