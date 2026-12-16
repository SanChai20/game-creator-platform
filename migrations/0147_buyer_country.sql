-- Buyer billing country (ISO 3166-1 alpha-2, from Stripe Checkout customer_details.address.country) recorded on orders,
-- sales and creator_ledger entries so US-source vs non-US-source creator earnings can be split accurately for tax reporting.
ALTER TABLE orders ADD COLUMN buyer_country TEXT;
ALTER TABLE purchases ADD COLUMN buyer_country TEXT;
ALTER TABLE skill_purchases ADD COLUMN buyer_country TEXT;
ALTER TABLE creator_ledger ADD COLUMN buyer_country TEXT;
CREATE INDEX IF NOT EXISTS creator_ledger_user_country ON creator_ledger (user_id, currency, buyer_country);
