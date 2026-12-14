-- Review translation (src/review-translate.ts). A reader presses Translate under a review or a creator's reply on the
-- game page; the translation into the reader's language is kept here so each text is translated into each language at
-- most once until it is edited (src_at is the updated_at of the text it was made from).
--
-- reviews.ref: a random public handle for a review, so the page can name a review to translate without showing the
-- reviewer's account id (a private profile's id is never sent to the page).
ALTER TABLE reviews ADD COLUMN ref TEXT;
UPDATE reviews SET ref = lower(hex(randomblob(8))) WHERE ref IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS reviews_ref ON reviews (ref);

CREATE TABLE IF NOT EXISTS review_translations (
  project_id TEXT NOT NULL,
  user_id TEXT NOT NULL,                         -- the reviewer: with project_id, the review's key
  part TEXT NOT NULL,                            -- 'review' (the review) or 'reply' (the creator's reply to it)
  lang TEXT NOT NULL,                            -- the reader's language
  src_at INTEGER NOT NULL,                       -- updated_at of the text it was made from
  body TEXT NOT NULL,
  model TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, user_id, part, lang)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS review_translations_user ON review_translations (user_id);
CREATE INDEX IF NOT EXISTS review_translations_created ON review_translations (created_at);
