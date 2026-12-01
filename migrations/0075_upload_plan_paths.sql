-- Folder sync: the files the last plan asked for, with their sizes ({ path: size }). Only those PUTs may use the room
-- the plan's commit will free (plan_bytes); any other file is checked against the storage as it is, so a sync cannot
-- hold more than the storage allows by planning a clean sync and never committing it.
ALTER TABLE uploads ADD COLUMN plan_paths TEXT;
