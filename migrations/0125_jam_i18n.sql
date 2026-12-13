-- Translations of jams and festivals (src/jam-i18n.js): one row per event and interface language, written when a
-- global event is published (a Chinese-region one only between 简体 and 繁體) and read by every visitor.
CREATE TABLE IF NOT EXISTS jam_i18n (
  jam_id TEXT NOT NULL,
  lang TEXT NOT NULL,                       -- the interface language of this translation
  title TEXT, theme TEXT, description TEXT,
  criteria TEXT NOT NULL DEFAULT '[]',      -- JSON: display names of the criteria, in the order of jams.criteria
  status TEXT NOT NULL DEFAULT 'pending',   -- pending | ready | failed
  edited TEXT NOT NULL DEFAULT '',          -- fields the host rewrote by hand, comma-separated ('title,description')
  model TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (jam_id, lang)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS jam_i18n_due ON jam_i18n(status, updated_at);
