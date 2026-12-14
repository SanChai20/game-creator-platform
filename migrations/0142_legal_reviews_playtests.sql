-- Record explicit 13+ age & legal terms confirmation timestamp on signup links & users
ALTER TABLE signup_links ADD COLUMN age_confirmed_at INTEGER;
ALTER TABLE users ADD COLUMN age_confirmed_at INTEGER;

-- Enforce at most one open playtest per project at the DB level
CREATE UNIQUE INDEX IF NOT EXISTS playtests_one_open ON playtests(project_id) WHERE status = 'open';
