-- A counter bumped by every platform decision about a game (a violation takedown, a removal, an admin taking it offline,
-- a copyright hold). A publish job notes it when its release gate passes, and the switch to the new live version only
-- happens while it is unchanged, so a decision made while a release was in flight is never overwritten by that release
-- (review 2026-12-20 H2).
ALTER TABLE projects ADD COLUMN disposition_gen INTEGER NOT NULL DEFAULT 0;
