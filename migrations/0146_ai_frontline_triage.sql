-- Wave 2 PR-2C: AI Frontline Queue Automation & Clip Moderation (migration 0144)

-- Unified audit/diagnostic ledger for AI frontline triage & moderation runs
CREATE TABLE IF NOT EXISTS ai_triage_runs (
  id TEXT PRIMARY KEY,
  queue TEXT NOT NULL,
  item_id TEXT NOT NULL,
  status TEXT NOT NULL,            -- ok | skipped | error | alerted
  model TEXT,
  summary TEXT,
  payload_json TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_triage_runs_queue ON ai_triage_runs(queue, item_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_triage_runs_at ON ai_triage_runs(created_at);

-- Queue #1: Purchase Cases (ai_triage added in 0141)
ALTER TABLE purchase_cases ADD COLUMN ai_triage_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_purchase_cases_triage ON purchase_cases(status, ai_triage_at, created_at);

-- Queue #2: Manual Refunds
ALTER TABLE refund_requests ADD COLUMN ai_brief TEXT;
ALTER TABLE refund_requests ADD COLUMN ai_brief_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_refund_requests_triage ON refund_requests(status, ai_brief_at, created_at);

-- Queue #3: DMCA Notices & Counter-Notices
ALTER TABLE copyright_notices ADD COLUMN ai_triage TEXT;
ALTER TABLE copyright_notices ADD COLUMN ai_triage_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_copyright_notices_triage ON copyright_notices(status, ai_triage_at, created_at);

-- Queue #4: Shelf Requests
ALTER TABLE shelf_requests ADD COLUMN ai_score REAL;
ALTER TABLE shelf_requests ADD COLUMN ai_notes TEXT;
ALTER TABLE shelf_requests ADD COLUMN ai_triage_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_shelf_requests_triage ON shelf_requests(status, ai_score DESC, created_at);

-- Queue #5: Storage Requests
ALTER TABLE storage_requests ADD COLUMN ai_recommendation TEXT;
ALTER TABLE storage_requests ADD COLUMN ai_rationale TEXT;
ALTER TABLE storage_requests ADD COLUMN ai_triage_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_storage_requests_triage ON storage_requests(status, ai_triage_at, created_at);

-- Queue #6: Stripe Dispute Evidence Packs & Deadlines
ALTER TABLE purchases ADD COLUMN dispute_due_by INTEGER;
ALTER TABLE skill_purchases ADD COLUMN dispute_due_by INTEGER;

CREATE TABLE IF NOT EXISTS dispute_evidence_packs (
  id TEXT PRIMARY KEY,
  item TEXT NOT NULL,              -- game | skill
  purchase_id TEXT NOT NULL,
  dispute_ref TEXT NOT NULL,
  due_by INTEGER,
  evidence_json TEXT NOT NULL,
  evidence_text TEXT NOT NULL,
  urgent_alerted_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(purchase_id, dispute_ref)
);
CREATE INDEX IF NOT EXISTS idx_dispute_evidence_due ON dispute_evidence_packs(due_by, urgent_alerted_at);

-- Queue #7: Risk L2 / L3 & Appeals
ALTER TABLE risk_cases ADD COLUMN ai_summary TEXT;
ALTER TABLE risk_cases ADD COLUMN ai_triage_at INTEGER;
ALTER TABLE risk_appeals ADD COLUMN ai_summary TEXT;
ALTER TABLE risk_appeals ADD COLUMN ai_triage_at INTEGER;

-- Queue #9: Clip Upload Clef Moderation, Reported UGC Pre-Triage, and Pending Version SLA Alerts
ALTER TABLE clips ADD COLUMN ai_verdict TEXT;
ALTER TABLE clips ADD COLUMN ai_moderated_at INTEGER;
ALTER TABLE clips ADD COLUMN ai_triage TEXT;
ALTER TABLE clips ADD COLUMN ai_triage_at INTEGER;

ALTER TABLE levels ADD COLUMN ai_triage TEXT;
ALTER TABLE levels ADD COLUMN ai_triage_at INTEGER;

ALTER TABLE versions ADD COLUMN review_alerted_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_versions_review_pending ON versions(review, created_at) WHERE review = 'pending';

-- Queue #10: Support Ticket Auto-Draft & Priority Tag
ALTER TABLE support_tickets ADD COLUMN ai_draft TEXT;
ALTER TABLE support_tickets ADD COLUMN ai_priority TEXT;
ALTER TABLE support_tickets ADD COLUMN ai_draft_at INTEGER;
ALTER TABLE support_tickets ADD COLUMN ai_draft_model TEXT;
