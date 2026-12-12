-- F10: a Wise recipient whose check result has requiresCustomerAcceptance is paid only after the result is accepted
-- (PATCH /v1/accounts/{id}/confirmations, with the confirmation's quoteId when it carried one).
ALTER TABLE payout_profiles ADD COLUMN recipient_accept_required INTEGER NOT NULL DEFAULT 0;
ALTER TABLE payout_profiles ADD COLUMN recipient_accept_quote TEXT;
