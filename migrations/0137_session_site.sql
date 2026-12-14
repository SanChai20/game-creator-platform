ALTER TABLE sessions ADD COLUMN site TEXT NOT NULL DEFAULT 'app';
CREATE INDEX IF NOT EXISTS sessions_user_site ON sessions(user_id, site, expires_at);
