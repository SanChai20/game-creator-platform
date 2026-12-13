-- A project member who may answer buyers but not refund (buyer messages edit without finance edit) asks for a refund
-- instead of sending one (sanchai 2026-12-13). The request is the team's only: the buyer never sees it. A refund or
-- the case closing clears it (src/purchase-help.ts teamRefundRequest).
ALTER TABLE purchase_cases ADD COLUMN refund_request_by TEXT;
ALTER TABLE purchase_cases ADD COLUMN refund_request_at INTEGER;
ALTER TABLE purchase_cases ADD COLUMN refund_request_note TEXT;
