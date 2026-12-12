-- A moving cover (src/cover-motion.ts): an optional short MP4, WebM or animated GIF that plays over the still cover on
-- the home spotlight, the game page and (on hover) the store cards. The still cover stays the poster, the share image
-- and every thumbnail; players who prefer reduced motion or save data only ever see the still. Each upload is reviewed
-- from frames taken across it before it is stored here.
ALTER TABLE projects ADD COLUMN cover_video_key TEXT;
