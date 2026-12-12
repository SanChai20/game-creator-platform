-- Audit R17: a play session's wall-clock time without the stretches the page did not check in (the computer slept, the
-- network dropped, the tab was frozen). Each check-in more than MAX_CREDIT_MS after the one before adds the excess here,
-- so the refund play time counts only the time the platform could see the session open (src/play-clock.ts).
ALTER TABLE plays ADD COLUMN gap_ms INTEGER NOT NULL DEFAULT 0;
