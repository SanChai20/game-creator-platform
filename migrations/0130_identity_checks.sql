-- Identity checks (a document and a selfie) run by the identity provider (src/identity.ts). One row per verification
-- session the creator started. Only the outcome is kept: the provider keeps the document images, the selfie and the
-- document data. identity_ref is a keyed hash of the document's issuing country and number (never the number itself),
-- so the same document on a second account is recognised and a banned identity stays banned (src/risk.ts).
CREATE TABLE identity_checks (
  session_id TEXT PRIMARY KEY,     -- the provider's session id
  user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'started',   -- started | approved | review | declined | expired | abandoned
  url TEXT,                        -- the provider's page for this session (the creator's own link; cleared once final)
  reason TEXT,                     -- why a check went to review or was declined, short and without document data
  doc_country TEXT,                -- ISO alpha-3 issuing country of the document
  doc_type TEXT,                   -- passport, identity card ...
  name_match INTEGER,              -- 1: the name on the document is the legal payee name; 0: it is not; null: not compared
  identity_ref TEXT,               -- keyed hash of the document; set on approval
  duplicate_of TEXT,               -- another account the same face or document was verified on
  environment TEXT,                -- sandbox | live, as the provider reported it
  payee TEXT,                      -- entity|country|legal name the check was started for: it never approves another payee
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  decided_at INTEGER
);
CREATE INDEX identity_checks_user ON identity_checks(user_id, created_at);
CREATE INDEX identity_checks_ref ON identity_checks(identity_ref);
CREATE INDEX identity_checks_open ON identity_checks(status, updated_at);
