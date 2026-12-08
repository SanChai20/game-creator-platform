-- The payment processing fee passed on to the creator on each sale (admin settings sale_processing_percent and
-- sale_processing_fixed_cents), kept apart so earnings pages can show it as its own line. fee_cents still holds the
-- platform's cut plus this fee; the cut alone is fee_cents - processing_cents. Sales before this were charged none.
ALTER TABLE purchases ADD COLUMN processing_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE skill_purchases ADD COLUMN processing_cents INTEGER NOT NULL DEFAULT 0;
