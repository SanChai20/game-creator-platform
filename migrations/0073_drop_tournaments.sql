-- Tournaments are gone (cups and brackets on matchmaking, migration 0069); events (jams and festivals, src/jams.js) stay.
-- The tournament tables never held money: a prize was free text the host promised, with no entry fee and nothing paid
-- out. Their rows were exported before this ran. Old "tournament_match" notifications have nothing left to open.
DELETE FROM notifications WHERE kind = 'tournament_match';
DROP INDEX IF EXISTS tournament_players_user;
DROP INDEX IF EXISTS tournaments_game;
DROP INDEX IF EXISTS tournaments_status;
DROP TABLE IF EXISTS tournament_matches;
DROP TABLE IF EXISTS tournament_players;
DROP TABLE IF EXISTS tournaments;
