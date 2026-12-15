-- Who wrote to a branch (review 2026-12-15 Z9): their approval of a change request from it does not count, as the
-- author's does not. A JSON array of user ids; the branch's creator counts as well.
ALTER TABLE branches ADD COLUMN pushers TEXT NOT NULL DEFAULT '[]';
