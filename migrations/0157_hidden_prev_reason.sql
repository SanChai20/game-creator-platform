-- A suspension (or sanctions) hiding an account's games keeps how each game was hidden before, so lifting it restores
-- that instead of showing games hidden earlier for other reasons (review 2026-12-20 F5; src/risk.ts hideOwnerGamesStmt).
ALTER TABLE projects ADD COLUMN hidden_prev_reason TEXT;
ALTER TABLE projects ADD COLUMN hidden_prev_at INTEGER;
