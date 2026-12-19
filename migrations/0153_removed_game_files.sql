-- When the daily cleanup deleted a removed game's stored files (its versions, cover, screenshots, workspace). A game
-- removed for a violation (takedown_category, src/takedown.ts VIOLATIONS) keeps them for a year, as evidence for a
-- dispute, chargeback or copyright counter-notice; any other removed game loses them with its players' data after 30
-- days (owner decision 5, sanchai 2026-12-19).
ALTER TABLE projects ADD COLUMN files_purged_at INTEGER;
