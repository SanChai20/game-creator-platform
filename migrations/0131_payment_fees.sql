-- Money that came in outside a sale (risk review v1 P1-03, audit A-13): a creator license, a second payment given back as a
-- duplicate, and a payment refunded because of where it was billed or because the seller may no longer sell. Each is a
-- payments row (kind creator_fee, or give_back for the refunded ones) with its payment intent, so Stripe's processing fee
-- (which a refund does not return) is booked for it, and the money in and each refund out are in the books.
ALTER TABLE payments ADD COLUMN payment_intent TEXT;
ALTER TABLE payments ADD COLUMN processing_cents INTEGER;
ALTER TABLE payments ADD COLUMN fee_attempts INTEGER NOT NULL DEFAULT 0;
CREATE INDEX payments_pi ON payments(payment_intent) WHERE payment_intent IS NOT NULL;
CREATE INDEX payments_fee ON payments(created_at) WHERE processing_cents IS NULL AND payment_intent IS NOT NULL;

-- A discount code's use held for a checkout is tied to that checkout's session (review v1 P1-04): an older checkout of the
-- same buyer expiring no longer ends the hold of a newer one.
ALTER TABLE coupon_holds ADD COLUMN session_id TEXT;

-- Refund outcome mails (review v1 P1-10): which of the two mails went out (1 the buyer's, 2 the creator's) and how many
-- tries failed. notified_at is the claim; a claim whose mails did not all go out is tried again later.
ALTER TABLE refund_requests ADD COLUMN notice_sent INTEGER NOT NULL DEFAULT 0;
ALTER TABLE refund_requests ADD COLUMN notice_attempts INTEGER NOT NULL DEFAULT 0;
UPDATE refund_requests SET notice_sent = 3 WHERE notified_at IS NOT NULL;
