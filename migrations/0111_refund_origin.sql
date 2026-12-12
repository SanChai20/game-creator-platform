-- Audit E05: who started a refund. A refund the platform made on its own (an admin's correction, a game taken down) is
-- not the buyer's own, so it no longer counts towards their refund limit or makes a later purchase of the game final.
ALTER TABLE refund_requests ADD COLUMN origin TEXT;
UPDATE refund_requests SET origin = CASE WHEN review_reason = 'admin' THEN 'admin' WHEN review_reason = 'creator' THEN 'creator' ELSE 'buyer' END;
