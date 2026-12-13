-- Project members: per-area permissions instead of a role ladder (owner decisions 2026-12-13, docs/collaboration.md).
-- role is now 'admin' or 'member'; a member's access is perms, a JSON grid of levels per area
-- {dev, store, buyers, data, pricing, finance: 0 none | 1 read only | 2 edit; merge, publish: true/false}.
-- title is a display label the inviter writes ("Support", "Art"); it gives no permission.
ALTER TABLE project_members ADD COLUMN perms TEXT NOT NULL DEFAULT '{}';
ALTER TABLE project_members ADD COLUMN title TEXT;
ALTER TABLE project_invites ADD COLUMN perms TEXT NOT NULL DEFAULT '{}';
ALTER TABLE project_invites ADD COLUMN title TEXT;

-- the old ladder mapped onto the grid (design 12): read -> dev read; write -> dev edit; maintain -> dev edit + merge and
-- store edit; admin stays admin
UPDATE project_members SET perms = '{"dev":1}', role = 'member' WHERE role = 'read';
UPDATE project_members SET perms = '{"dev":2}', role = 'member' WHERE role = 'write';
UPDATE project_members SET perms = '{"dev":2,"merge":true,"store":2}', role = 'member' WHERE role = 'maintain';
UPDATE project_invites SET perms = '{"dev":1}', role = 'member' WHERE role = 'read';
UPDATE project_invites SET perms = '{"dev":2}', role = 'member' WHERE role = 'write';
UPDATE project_invites SET perms = '{"dev":2,"merge":true,"store":2}', role = 'member' WHERE role = 'maintain';

-- protection: "maintain" is now "merge" (members with the merge switch)
UPDATE projects SET protection = REPLACE(protection, '"main_writers":"maintain"', '"main_writers":"merge"') WHERE protection LIKE '%"main_writers":"maintain"%';
