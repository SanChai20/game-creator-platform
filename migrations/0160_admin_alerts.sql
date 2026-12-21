-- The admin console's notifications (src/admin-inbox.ts). Every alert the admins are emailed (src/mail.ts notifyAdmins)
-- is also kept here, so the console shows it with an unread mark per admin. admin_queue_marks remembers which waiting
-- items of each admin queue were already announced, so a queue that has no email of its own (release reviews, storage
-- requests, player and game reports, event reports) is announced once per new item, by email and in the console.
CREATE TABLE admin_alerts (
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,          -- money | security | safety | ai | legal | support
  kind TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',   -- the email's lines, joined by blank lines
  link TEXT,                       -- where to act (an absolute admin URL as the email had it)
  link_label TEXT,
  dedupe_key TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX admin_alerts_time ON admin_alerts(created_at);
CREATE INDEX admin_alerts_dedupe ON admin_alerts(dedupe_key, created_at);

CREATE TABLE admin_alert_reads (
  user_id TEXT NOT NULL,
  alert_id TEXT NOT NULL,
  read_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, alert_id)
);

CREATE TABLE admin_queue_marks (
  queue TEXT PRIMARY KEY,
  seen TEXT NOT NULL DEFAULT '[]', -- JSON list of the item keys already announced (the waiting ones at the last run)
  updated_at INTEGER NOT NULL
);
