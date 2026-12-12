-- A reply the creator assistant (or the creator's own agent) drafted for a buyer's message. A draft is never sent: the
-- creator reads it in the conversation, edits it and sends it themselves, which clears it (src/purchase-help.ts).
ALTER TABLE purchase_cases ADD COLUMN draft_body TEXT;
ALTER TABLE purchase_cases ADD COLUMN draft_source TEXT;   -- assistant | agent
ALTER TABLE purchase_cases ADD COLUMN draft_at INTEGER;
