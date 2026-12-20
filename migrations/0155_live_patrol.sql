-- Where the daily patrol of live games left off (src/live-patrol.ts): the bucket audit's cursor, so the whole bucket is
-- walked a page at a time over the days.
CREATE TABLE patrol_state (k TEXT PRIMARY KEY, v TEXT, at INTEGER NOT NULL);
