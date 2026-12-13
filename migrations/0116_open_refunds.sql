-- Audit R14 re-review: a creator's credit waits while any refund of its sale is pending at Stripe, including one made
-- in the Stripe Dashboard with no refund request (src/payouts.ts CLEARED). This index answers that per sale.
CREATE INDEX IF NOT EXISTS stripe_refunds_open ON stripe_refunds(purchase_id) WHERE status IN ('pending', 'requires_action');
