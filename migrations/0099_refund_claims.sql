-- When a refund attempt was claimed (refund_requests.status 'refunding'). A claim whose Worker stopped before Stripe
-- answered (no refund_ref) can be taken again after a while: the next attempt first looks for a refund the earlier one
-- may have made, so nothing is refunded twice.
ALTER TABLE refund_requests ADD COLUMN refund_claimed_at INTEGER;
