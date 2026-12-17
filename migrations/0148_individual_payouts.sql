-- Monetization, payouts and tax reporting are strictly for individual creators (owner decision, 2026-12-16).
-- Drop the individual/company distinction from payout_profiles, unbind any legacy business recipient types,
-- strip the entity prefix from individual identity_checks.payee, abandon open company identity checks,
-- purge cached Wise requirements (which carried legalType and business-only account types), void incompatible
-- delegated profile changes and all pre-0148 open delegated account changes (so retireChangeRecipients cleans
-- them up), and mark orphaned or business payout_recipients for retirement.
DELETE FROM payout_profiles WHERE entity != 'individual' OR tax_form = 'W-8BEN-E';
ALTER TABLE payout_profiles DROP COLUMN entity;
UPDATE payout_profiles
  SET wise_recipient_id = NULL,
      recipient_currency = NULL,
      recipient_type = NULL,
      recipient_summary = NULL,
      recipient_verified_at = NULL,
      recipient_usable_at = NULL,
      recipient_country = NULL,
      recipient_holder = NULL,
      recipient_last4 = NULL,
      verification_type = NULL,
      verification_outcome = NULL,
      verification_resolved_name = NULL,
      verification_status = NULL,
      recipient_hash = NULL,
      recipient_accept_required = 0,
      recipient_accept_quote = NULL
  WHERE lower(COALESCE(recipient_type, '')) LIKE '%business%';
UPDATE payout_recipients
  SET replaced_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
  WHERE replaced_at IS NULL
    AND (user_id NOT IN (SELECT user_id FROM payout_profiles) OR lower(COALESCE(type, '')) LIKE '%business%');
UPDATE identity_checks SET payee = substr(payee, instr(payee, '|') + 1) WHERE payee LIKE 'individual|%';
UPDATE identity_checks
  SET status = 'abandoned',
      url = NULL,
      reason = 'Only individual creator payouts are supported',
      updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
  WHERE payee LIKE 'company|%' AND status IN ('started', 'review');
DELETE FROM wise_requirements;
UPDATE payout_changes
  SET status = 'void',
      decided_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000,
      note = 'Only individual creator payouts are supported'
  WHERE kind = 'profile' AND status IN ('pending', 'applying')
    AND (json_extract(payload, '$.entity') = 'company' OR json_extract(payload, '$.tax_form') = 'W-8BEN-E');
UPDATE payout_changes
  SET status = 'void',
      decided_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000,
      note = 'Only individual personal payout accounts are supported'
  WHERE kind = 'account' AND status IN ('pending', 'applying');
