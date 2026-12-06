// Server-settled rules: the page sends only what the player chose; this code checks who is asking, checks the run and the
// move, decides the outcome and pays the reward, once. Run by the platform for requests under the game's /api/.
//
// Everything this file keeps for a player is under one key, server:progress, so one conditional write (ifMatch) changes the
// run, the wallet and the receipts together or not at all: the move that ends a run also pays it. Keys starting with server: are private to server code: the
// page can neither read nor change them (GCP.save refuses them), so the run's seed and the wallet stay out of reach.
//
// A script plays as fast as the server allows, so the server also limits what it can farm: a new run at most every
// START_GAP_MS, and coins for PAID_RUNS_PER_DAY runs a day (kept in the same key, so racing requests cannot get round it).
// The best score goes on the "best" leaderboard from here (env.leaderboard), and gcp.json "services": { "trusted": true }
// makes every board, stat and achievement of the game server-only: the page cannot post a score at all.
import { ROUNDS, LIVES, DOORS, MIN_PICK_MS, START_GAP_MS, PAID_RUNS_PER_DAY, roll, reward } from './rules.js';

const KEY = 'server:progress';
const KEEP_RECEIPTS = 20;          // receipts of the latest runs paid, so a retried finish never pays twice

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname.replace(/^.*\/api\//, '');
    if (request.method !== 'POST') return json({ error: 'Use POST.' }, 405);
    // 1. Who is asking. Only a valid play session has a player; anything else is refused before anything is read or written.
    if (!env.player) return json({ error: 'Open the game from its page to play.' }, 401);
    const body = await request.json().catch(() => ({}));
    try {
      if (path === 'run/start') return json(await change(env, (p) => start(p)));
      if (path === 'run/pick') return json(await change(env, (p) => pick(p, body)));
      if (path === 'run/finish') return json(await change(env, (p) => finish(p, body)));
      if (path === 'wallet') return json(view(await load(env)));   // the player's coins and best, and a run to carry on
      return json({ error: 'Not found.' }, 404);
    } catch (e) {
      if (e instanceof Refused) return json({ error: e.message }, 409);
      throw e;
    }
  },
};

class Refused extends Error {}

const json = (data, status = 200) => Response.json(data, { status, headers: { 'cache-control': 'no-store' } });
const fresh = () => ({ coins: 0, run: null, paid: [] });

async function load(env) { return (await env.store.get(KEY, { player: env.player.id })) || fresh(); }

// Read, decide, write only if nobody changed it in between (ifMatch), and decide again on a clash. Two requests racing
// from the same state (a double tap, a retry after a timeout) cannot both win.
async function change(env, decide) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const stored = await env.store.get(KEY, { player: env.player.id });
    const next = structuredClone(stored || fresh());
    const answer = decide(next);
    if (answer.unchanged) return answer.reply;
    if (await env.store.set(KEY, next, { player: env.player.id, ifMatch: stored })) {
      // a run that ended in this write goes on the leaderboard. The board keeps each player's best, so a retry that sends
      // it again changes nothing; if the platform cannot be reached, the run is still paid and the next best goes on.
      if (answer.board != null) await env.leaderboard.submit('best', answer.board).catch(() => null);
      return answer.reply;
    }
  }
  throw new Refused('Busy, try again.');
}

// 2. The run. A new seed each time, drawn here and never sent to the page.
function start(p) {
  const t = Date.now();
  if (p.started && t - p.started < START_GAP_MS) throw new Refused('Wait a moment before starting another run.');
  const seed = crypto.getRandomValues(new Uint32Array(1))[0];
  p.started = t;
  p.run = { id: crypto.randomUUID(), seed, round: 0, lives: LIVES, score: 0, over: false, at: t, log: [] };
  return { reply: view(p) };
}

// 3. One move: checked against the run (its id, the round it is in, a door that exists, a pace a person can keep).
function pick(p, body) {
  const run = p.run;
  if (!run || run.id !== body.run) throw new Refused('That run is not the current one. Start a new run.');
  if (body.round !== run.round) {
    // the same pick sent twice (a retry): answer with what already happened, change nothing
    const done = run.log[body.round];
    if (done && done.door === body.door) return { unchanged: true, reply: { ...view(p), last: done, ...paidFor(p, run.id) } };
    throw new Refused('Out of turn.');
  }
  if (run.over) throw new Refused('This run is over.');
  const door = body.door;
  if (!Number.isInteger(door) || door < 0 || door >= DOORS) throw new Refused('No such door.');
  if (Date.now() - run.at < MIN_PICK_MS) throw new Refused('Too fast.');
  // 4. The outcome, decided here from the hidden seed. The page only learns what was behind the door it opened.
  const found = roll(run.seed, run.round, door);
  if (found.kind === 'trap') run.lives -= 1; else run.score += found.points;
  const last = { door, kind: found.kind, points: found.points };
  run.log.push(last); run.round += 1; run.at = Date.now();
  if (run.lives <= 0 || run.round >= ROUNDS) {
    run.over = true;
    // 5. The reward, paid in the SAME conditional write that ends the run: there is no moment when a run is over and
    // unpaid, so a dropped connection, a lost answer or a new run started next cannot lose or repeat a payout.
    settle(p, run);
    return { reply: { ...view(p), last, ...paidFor(p, run.id) }, board: run.score };
  }
  return { reply: { ...view(p), last, ...paidFor(p, run.id) } };
}

// The reward: computed here from the run the server played, never from a score the page sends, with its receipt.
// Coins only for the first PAID_RUNS_PER_DAY runs of the player's (UTC) day: a script running all day earns no more than a
// keen player.
function settle(p, run) {
  const day = new Date().toISOString().slice(0, 10);
  if (!p.today || p.today.day !== day) p.today = { day, paid: 0 };
  const capped = p.today.paid >= PAID_RUNS_PER_DAY;
  const coins = capped ? 0 : reward(run);
  if (!capped) p.today.paid += 1;
  p.coins += coins;
  p.paid = [{ run: run.id, coins, score: run.score }, ...p.paid].slice(0, KEEP_RECEIPTS);
  p.best = Math.max(p.best || 0, run.score);
}
const paidFor = (p, id) => { const r = p.paid.find((x) => x.run === id); return r ? { paid: r.coins } : {}; };

// What a run paid, for a page that lost the answer to its last pick. Reads only: paying happens when the run ends.
function finish(p, body) {
  const receipt = p.paid.find((r) => r.run === body.run);
  if (receipt) return { unchanged: true, reply: { ...view(p), paid: receipt.coins } };
  if (p.run && p.run.id === body.run && !p.run.over) throw new Refused('The run is not over yet.');
  throw new Refused('No such run.');
}

// What the page may see: the public part of the state. Never the seed, never the table.
function view(p) {
  const r = p.run, day = new Date().toISOString().slice(0, 10);
  const paidToday = p.today && p.today.day === day ? p.today.paid : 0;
  return { coins: p.coins, best: p.best || 0, paid_runs_left: Math.max(0, PAID_RUNS_PER_DAY - paidToday), run: r && { id: r.id, round: r.round, rounds: ROUNDS, lives: r.lives, score: r.score, over: r.over } };
}
