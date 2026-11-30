-- Folder sync: what the last plan's commit will delete, kept with the upload URL. The new files arrive before the
-- commit removes the old ones, so each PUT counts this as room (src/upload-sync.ts). Without it, a second deploy of a
-- build whose file names change every time (Unity "Name Files As Hashes", Cocos MD5 cache) was refused as storage_full
-- although the plan had said it fits.
ALTER TABLE uploads ADD COLUMN plan_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE uploads ADD COLUMN plan_files INTEGER NOT NULL DEFAULT 0;
