-- Audit R15: refund jobs run per order. A removal refund or a refund's exchange check that keeps failing waits longer
-- each time and is set aside for an admin after a few attempts, so it never holds back the others.
ALTER TABLE purchases ADD COLUMN refund_job_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE purchases ADD COLUMN refund_job_retry_at INTEGER;
ALTER TABLE stripe_refunds ADD COLUMN fx_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE stripe_refunds ADD COLUMN fx_retry_at INTEGER;
