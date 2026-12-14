-- How an account with a second factor confirms important changes (sanchai, 2026-12-14): NULL = with the second factor
-- (the default), 'email' = with a code we email, chosen on the account page. Accounts without a second factor always
-- use the emailed code. Payout, withdrawal, email and factor changes always need the second factor (src/mfa.ts).
ALTER TABLE users ADD COLUMN step_up TEXT;
