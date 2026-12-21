-- Review reasons kept apart, and the creator's request to publish kept on the version (moderation review 2026-12-21).
--
-- versions.review stays the review for a version the verification browser could not run or found no game in. The manual
-- originality review (the copy judge could not finish on a version like another creator's game) has its own columns, so
-- an approval for one reason never answers the other, and a denial stays until a new version.
ALTER TABLE versions ADD COLUMN orig_review TEXT;            -- NULL | 'pending' | 'approved' | 'denied'
ALTER TABLE versions ADD COLUMN orig_review_note TEXT;
ALTER TABLE versions ADD COLUMN orig_reviewed_at INTEGER;
ALTER TABLE versions ADD COLUMN orig_reviewed_by TEXT;
ALTER TABLE versions ADD COLUMN orig_review_target TEXT;     -- the other creator's game (project id) the review compares it with
-- Set only when the creator (or a member who may publish) called publish and the version waits for a review. An admin's
-- approval publishes the version only while this is set, and clears it in the same step; a preview or a dry run never
-- sets it.
ALTER TABLE versions ADD COLUMN publish_requested_at INTEGER;
ALTER TABLE versions ADD COLUMN publish_requested_by TEXT;
