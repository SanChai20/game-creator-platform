-- Who typed in a jury score or ranking (review 2026-12-19 C9, owner decision 2026-12-19): an admin may enter scores on a
-- judge's behalf, and the record keeps who entered them beside the judge they count for.
ALTER TABLE jam_jury_scores ADD COLUMN entered_by TEXT;
ALTER TABLE jam_jury_rankings ADD COLUMN entered_by TEXT;
