-- School admin keys are retired. Owners and admins sign in with a staff code and their own password,
-- and the developer can set any staff password or login code.
DELETE FROM staff_sessions WHERE kind = 'school_key';
ALTER TABLE schools DROP COLUMN IF EXISTS admin_api_key_hash;
