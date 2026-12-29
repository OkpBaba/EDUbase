-- Teachers record CA1, CA2 and the exam on separate pages, so a subject result can be partly filled in.
ALTER TABLE subject_results
  ALTER COLUMN ca1 DROP NOT NULL,
  ALTER COLUMN ca2 DROP NOT NULL,
  ALTER COLUMN exam DROP NOT NULL,
  ALTER COLUMN total DROP NOT NULL,
  ALTER COLUMN grade DROP NOT NULL;
