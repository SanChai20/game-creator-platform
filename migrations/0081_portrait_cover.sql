-- An optional portrait (3:4) store cover next to the 16:9 one. Tall frames (the desktop home spotlight, the sign-in and
-- registration art) show it when it is set and fall back to the landscape cover, letterboxed, when it is not. A
-- language's own portrait is listing_i18n.<lang>.portrait_key, like its cover_key.
ALTER TABLE projects ADD COLUMN portrait_key TEXT;
