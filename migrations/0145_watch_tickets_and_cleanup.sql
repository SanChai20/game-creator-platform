-- Ephemeral scoped watch tickets (replacing raw ?watch=1 query parameters)
CREATE TABLE IF NOT EXISTS watch_tickets (
  ticket TEXT PRIMARY KEY,
  game_id TEXT NOT NULL,
  user_id TEXT,
  scope TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_watch_tickets_expires ON watch_tickets(expires_at);
CREATE INDEX IF NOT EXISTS idx_watch_tickets_game ON watch_tickets(game_id);

-- Cleanup indexes for purgeRemovedGameData() and forgetGame() (src/cleanup.ts)
CREATE INDEX IF NOT EXISTS idx_library_games_project ON library_games(project_id);
CREATE INDEX IF NOT EXISTS idx_rec_dismissed_project ON rec_dismissed(project_id);
CREATE INDEX IF NOT EXISTS idx_push_outbox_project ON push_outbox(project_id);
CREATE INDEX IF NOT EXISTS idx_game_invites_project ON game_invites(project_id);
CREATE INDEX IF NOT EXISTS idx_debug_sessions_project ON debug_sessions(project_id);
CREATE INDEX IF NOT EXISTS idx_refund_requests_project ON refund_requests(project_id);
