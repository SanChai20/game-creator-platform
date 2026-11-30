-- Engine exports: a build that needs threads (SharedArrayBuffer) is served cross-origin isolated, and so is the platform
-- page that plays it (the game page plays the live version, the console and a playtest the preview). The page cannot read
-- the version's manifest on every request, so the pointer updates copy what it needs here (src/go-live.ts, src/pipeline.ts).
ALTER TABLE projects ADD COLUMN live_isolation TEXT;
ALTER TABLE projects ADD COLUMN preview_isolation TEXT;
-- The devices the live version supports (JSON array, from its compatibility record), for the store's device filter.
ALTER TABLE projects ADD COLUMN live_devices TEXT;

UPDATE projects SET live_isolation = (SELECT CASE WHEN json_valid(v.manifest) AND json_extract(v.manifest, '$.isolation') = 'require-corp' THEN 'require-corp' END FROM versions v WHERE v.project_id = projects.id AND v.n = projects.live_version) WHERE live_version IS NOT NULL;
UPDATE projects SET preview_isolation = (SELECT CASE WHEN json_valid(v.manifest) AND json_extract(v.manifest, '$.isolation') = 'require-corp' THEN 'require-corp' END FROM versions v WHERE v.project_id = projects.id AND v.n = projects.preview_version) WHERE preview_version IS NOT NULL;
UPDATE projects SET live_devices = (SELECT CASE WHEN json_valid(v.manifest) THEN json_extract(v.manifest, '$.compat.requirements.devices') END FROM versions v WHERE v.project_id = projects.id AND v.n = projects.live_version) WHERE live_version IS NOT NULL;
