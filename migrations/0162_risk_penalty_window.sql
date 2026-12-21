-- The risk penalty's appeal window (owner decisions, sanchai 2026-12-21; src/risk-penalty.ts). Earnings a takedown held
-- after a confirmed risk finding are released to the creator at once less the penalty part, which stays held (not
-- booked) for 30 days. With no appeal in that time, or an appeal answered upheld, the penalty is booked once (ledger kind
-- 'risk_penalty'); an appeal answered overturned, or an admin withdrawing the finding, releases the held part in full.
--
-- risk_findings: one row per confirmed finding (src/risk-admin.ts confirmFinding). withdrawn_at marks a finding that was
--   wrong: it no longer sets a finding level, counts as a prior finding, or takes a penalty.
CREATE TABLE risk_findings (
  id TEXT PRIMARY KEY,
  creator_id TEXT NOT NULL,
  finding TEXT NOT NULL,
  game_id TEXT,
  category TEXT,
  level INTEGER,
  penalty_pct INTEGER NOT NULL DEFAULT 0,   -- the penalty rate in effect when its takedown held the game's earnings
  by TEXT NOT NULL,
  at INTEGER NOT NULL,
  note TEXT,
  withdrawn_at INTEGER,
  withdrawn_by TEXT,
  withdrawn_note TEXT
);
CREATE INDEX risk_findings_creator ON risk_findings (creator_id, at);

-- The finding behind a game's current takedown and the penalty rate fixed for it when the takedown was decided; copied
-- onto each sale the takedown's hold takes, so a later setting change or a later takedown never changes an earlier case.
ALTER TABLE projects ADD COLUMN takedown_finding_ref TEXT;
ALTER TABLE projects ADD COLUMN takedown_penalty_pct INTEGER;
ALTER TABLE purchases ADD COLUMN hold_finding_ref TEXT;
ALTER TABLE purchases ADD COLUMN hold_penalty_pct INTEGER;

-- One penalty part per released sale. status: held (out of the creator's available balance, nothing booked) | booked
-- (the risk_penalty ledger line and journal entry were written) | released (paid to the creator, no penalty) | reversed
-- (booked, then the finding was withdrawn: a 'risk_penalty_reversed' line gave it back).
CREATE TABLE risk_penalty_holds (
  purchase_id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  project_id TEXT,
  finding_ref TEXT NOT NULL,
  pct INTEGER NOT NULL,
  base_pence INTEGER NOT NULL,     -- the released share: the sale's share less what was already withdrawn
  free_pence INTEGER NOT NULL DEFAULT 0,   -- that withdrawn part, so a later refund is not charged
  held_pence INTEGER NOT NULL,     -- floor(base_pence * pct / 100)
  held_at INTEGER NOT NULL,
  due_at INTEGER NOT NULL,         -- held_at + 30 days: the end of the appeal window for this part
  status TEXT NOT NULL DEFAULT 'held',
  booked_pence INTEGER,
  decided_at INTEGER,
  note TEXT
);
CREATE INDEX risk_penalty_holds_owner ON risk_penalty_holds (owner_id, status);
CREATE INDEX risk_penalty_holds_due ON risk_penalty_holds (status, due_at);
CREATE INDEX risk_penalty_holds_finding ON risk_penalty_holds (finding_ref, status);

-- An appeal about a confirmed finding (its risk_findings id); NULL for a request to review signals and a pause.
ALTER TABLE risk_appeals ADD COLUMN finding_ref TEXT;
