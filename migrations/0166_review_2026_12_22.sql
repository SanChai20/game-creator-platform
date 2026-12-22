-- A takedown that was wrong can be undone (review 2026-12-22, finding 2; src/takedown.ts undoTakedown): the version the
-- platform had blocked before it (projects.violation_version), put back when the takedown is withdrawn. Read by no
-- earlier code, so it can be applied before the deploy.
ALTER TABLE projects ADD COLUMN takedown_prev_violation INTEGER;

-- The content a refusal was about (a hash of the listing text or cover, or the version), so the same content refused
-- again within the window counts once towards the CONTENT risk signals (finding 1; src/risk.ts recordContentEvent).
ALTER TABLE risk_content_events ADD COLUMN content_key TEXT;
