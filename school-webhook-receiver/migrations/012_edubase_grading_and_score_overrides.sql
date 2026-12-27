-- Schools can use the WAEC scale or configure their own grade bands and comments.
BEGIN;

ALTER TABLE schools
  ADD COLUMN IF NOT EXISTS grading_scale JSONB NOT NULL DEFAULT
    '{"mode":"waec","bands":[{"minimum_percentage":75,"grade":"A1","comment":"Excellent"},{"minimum_percentage":70,"grade":"B2","comment":"Very good"},{"minimum_percentage":65,"grade":"B3","comment":"Good"},{"minimum_percentage":60,"grade":"C4","comment":"Credit"},{"minimum_percentage":55,"grade":"C5","comment":"Credit"},{"minimum_percentage":50,"grade":"C6","comment":"Credit"},{"minimum_percentage":45,"grade":"D7","comment":"Pass"},{"minimum_percentage":40,"grade":"E8","comment":"Pass"},{"minimum_percentage":0,"grade":"F9","comment":"Needs improvement"}]}'::jsonb;

ALTER TABLE student_scores
  ADD COLUMN IF NOT EXISTS grade_override TEXT;

COMMIT;
