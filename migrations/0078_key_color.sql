-- The creator's chosen store Key Colour for a game (#rrggbb from the console's palette); NULL keeps the colour
-- the store derives from the slug.
ALTER TABLE projects ADD COLUMN key_color TEXT;
