-- Re-review 54b6312 §8: the buyer's and creator's refund mails are claimed once per request and sent from the committed
-- outcome, so a Worker stopped between settling a refund and mailing no longer loses both mails. Requests decided before
-- this migration count as told.
ALTER TABLE refund_requests ADD COLUMN notified_at INTEGER;
UPDATE refund_requests SET notified_at = COALESCE(decided_at, created_at, 0) WHERE status IN ('refunded', 'denied');
CREATE INDEX IF NOT EXISTS refund_requests_untold ON refund_requests (decided_at) WHERE notified_at IS NULL AND status IN ('refunded', 'denied');
