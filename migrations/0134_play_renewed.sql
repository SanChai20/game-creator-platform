-- Daily payment check, list 3: when a play session's token was last renewed. A session that renewed its token after its
-- page said it ended (final check-in) was still running, so its end is not taken as confirmed for refunds.
ALTER TABLE plays ADD COLUMN renewed_at INTEGER;
