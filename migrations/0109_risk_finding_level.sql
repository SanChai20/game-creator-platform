-- Audit R04: a confirmed finding's level is kept apart from a reviewer's own pause, so resuming withdrawals or
-- overturning an appeal about the signals no longer erases it. Existing cases take the highest level their recorded
-- findings set.
ALTER TABLE risk_cases ADD COLUMN finding_level INTEGER;
UPDATE risk_cases SET finding_level = (
  SELECT MAX(CAST(json_extract(e.detail, '$.level') AS INTEGER)) FROM risk_events e
  WHERE e.creator_id = risk_cases.creator_id AND e.type = 'finding' AND json_extract(e.detail, '$.level') IS NOT NULL
);
