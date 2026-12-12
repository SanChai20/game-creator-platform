-- A Wise event whose transfer could not be looked up (Wise did not answer) stays unprocessed and is tried again with a
-- growing wait, instead of being marked done (external audit acd110b, R10/E12).
ALTER TABLE wise_events ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE wise_events ADD COLUMN retry_at INTEGER;
