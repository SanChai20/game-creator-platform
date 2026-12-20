-- A sign-in handoff code is redeemed only from the network it was issued on (review 2026-12-20 F10; src/handoff.ts).
ALTER TABLE sign_in_handoffs ADD COLUMN ip_hash TEXT;
