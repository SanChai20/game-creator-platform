-- TaxBandits webhook events (src/taxbandits.ts), as summaries only: the kind, form, ids and statuses of each event, never
-- a TIN, a name, an address or form data. confirmed is the state read back from the TaxBandits API after the event.
CREATE TABLE IF NOT EXISTS taxbandits_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  form_type TEXT,
  submission_id TEXT,
  payee_ref TEXT,
  status TEXT,
  summary TEXT NOT NULL,
  confirmed TEXT
);
CREATE INDEX IF NOT EXISTS taxbandits_events_submission ON taxbandits_events (submission_id, received_at);
