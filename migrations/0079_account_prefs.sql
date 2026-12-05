-- Preferences that follow the account across devices (src/account-prefs.ts):
--   the site language and day/night theme (NULL: not chosen, the device decides),
--   and the games the discovery queue has already shown the player.
-- Also drops the unused "Country of the platform Stripe account" admin setting.
ALTER TABLE users ADD COLUMN lang TEXT;
ALTER TABLE users ADD COLUMN theme TEXT;
CREATE TABLE IF NOT EXISTS queue_seen (
  user_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, slug)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS queue_seen_recent ON queue_seen (user_id, seen_at);
DELETE FROM settings WHERE key = 'stripe_platform_country';
