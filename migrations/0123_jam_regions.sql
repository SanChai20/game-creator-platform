-- Language regions for jams and festivals (design: event-language-regions). `lang` is the language the host wrote the
-- event in: a platform language (en, zh, zh-TW, ja, ko, es) or 'other'. `region` is '' for a global event, else the
-- interface languages it is listed for, comma-separated ('zh,zh-TW' for the Chinese region).
ALTER TABLE jams ADD COLUMN lang TEXT;
ALTER TABLE jams ADD COLUMN region TEXT NOT NULL DEFAULT '';
