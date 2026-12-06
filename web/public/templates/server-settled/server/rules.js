// The game's rules, its hidden layout and its reward table. Only server code imports this file, and nothing under server/
// is ever served to players, so a copy of the page has none of it: no door layout, no odds, no payouts.

export const ROUNDS = 8;           // doors to open in one run
export const LIVES = 3;
export const DOORS = 3;
export const MIN_PICK_MS = 250;    // faster than a person can look and tap: a script, refused
export const START_GAP_MS = 1500;  // a new run at most this often: a script cannot reroll or farm runs back to back
export const PAID_RUNS_PER_DAY = 30;   // runs a day that pay coins; later runs still play and count for the board, for 0 coins

// What lies behind a door. Rolled per run and round from the run's seed, which stays in a server: key.
export function roll(seed, round, door) {
  const r = hash(seed, round, door) % 100;
  const trapAt = hash(seed, round, 99) % DOORS;          // one trap per round, never two
  if (door === trapAt) return { kind: 'trap', points: 0 };
  if (r < 15 + round * 3) return { kind: 'gem', points: 40 + round * 10 };
  return { kind: 'coin', points: 10 + round * 2 };
}

// Coins paid for a finished run. Kept here so players cannot read the table, only see what they were paid.
export function reward(run) {
  const cleared = run.round >= ROUNDS;
  return Math.floor(run.score / 25) + (cleared ? 20 : 0) + run.lives * 5;
}

// A small deterministic hash (32-bit FNV-1a), enough to spread a seed over rounds and doors.
function hash(...parts) {
  let h = 0x811c9dc5;
  for (const ch of parts.join(':')) { h ^= ch.charCodeAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}
