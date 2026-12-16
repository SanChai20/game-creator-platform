-- A chargeback's free copy (provider 'chargeback_kept') was written with the column's legacy default currency 'usd'; the
-- platform sells in GBP only, so an admin taking the copy back recorded a USD refund (review 2026-12-15).
UPDATE purchases SET currency = 'gbp' WHERE provider = 'chargeback_kept' AND currency != 'gbp';
