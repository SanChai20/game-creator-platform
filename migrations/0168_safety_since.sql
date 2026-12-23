-- When the changes a "Was this you?" check asks about began (review 2026-12-22, ACC-1 and ACC-2; src/safety.ts). Sign-in
-- methods added since then cannot answer "yes", and saying it was someone else takes them away again.
ALTER TABLE safety_checks ADD COLUMN since INTEGER;
