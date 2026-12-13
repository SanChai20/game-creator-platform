-- Daily payment check 2026-12-13 item 2 and audit R10 re-review: a Wise event whose follow-up fails with any error (not
-- only an unanswered lookup) is retried with backoff and, after WISE_EVENT_TRIES attempts, set aside here with the error,
-- so it never holds the queue. An event naming a transfer the platform does not know yet is kept and retried for a day
-- before it is closed as not ours.
ALTER TABLE wise_events ADD COLUMN dead_at INTEGER;
ALTER TABLE wise_events ADD COLUMN last_error TEXT;
