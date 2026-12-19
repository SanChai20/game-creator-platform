// Official Game Jam & Festival Prize Engine tests (migrations/0149_jam_prizes.sql & src/jam-prizes.ts).
// Covers: migration replay & constraints, partial index EXPLAIN QUERY PLAN, judging math (continuous ramped
// weighted-mass trimming, Bayesian monotonicity, shill defense, Olympic n>=3 NaN guard, two-round Plackett-Luce,
// quality-first tie-breaking), chunked D1 anti-manipulation audit, immutable snapshot freeze, serial cron workers,
// non-cash & lifetime-fallback fulfillment, free entry pass lifecycle, commercial promo activation/mutex/expiry,
// player PlayClock badges, cash claim/closed-country fallback, §7.5 takedown hold/clawback preserving innocent games,
// reinstatement + :v2 re-clawback, and zero vendor names in user-facing copy.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';

register('./ts-hook.mjs', import.meta.url);

const JP = await import('../src/jam-prizes.ts');
const { balanceOf, AGREEMENT_VERSION } = await import('../src/payouts.ts');
const { acquire } = await import('../src/locks.ts');
const { noteFor, PUSH_LANGS } = await import('../src/push-core.ts');

const DAY = 86_400_000;
const HOUR = 3_600_000;
const T0 = 1_800_000_000_000;
const VENDOR_RE = /\b(Stripe|Wise|Didit|TaxBandits|Apple|Tremendous|Tango|Radar|PayPal|Alipay)\b/i;

function makeDb(opts = {}) {
  const sql = new DatabaseSync(':memory:');
  sql.exec('PRAGMA foreign_keys = ON;');
  const dir = new URL('../migrations/', import.meta.url);
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const f of files) {
    sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  }
  const maxBinds = opts.maxBinds ?? 90;
  let maxObservedBinds = 0;
  const stmt = (q, args = []) => ({
    bind: (...a) => {
      if (a.length > maxObservedBinds) maxObservedBinds = a.length;
      if (a.length > maxBinds) throw new Error(`D1 bind limit exceeded: ${a.length} > ${maxBinds} in: ${q.slice(0, 120)}`);
      return stmt(q, a);
    },
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => {
      const r = sql.prepare(q).run(...args);
      return { meta: { changes: Number(r.changes) } };
    },
  });
  let chain = Promise.resolve();
  const runBatch = async (list) => {
    sql.exec('BEGIN');
    try {
      const out = [];
      for (const s of list) out.push(await s.run());
      sql.exec('COMMIT');
      return out;
    } catch (e) {
      sql.exec('ROLLBACK');
      throw e;
    }
  };
  const batch = (list) => {
    const r = chain.then(() => runBatch(list));
    chain = r.catch(() => 0);
    return r;
  };
  return {
    prepare: (q) => stmt(q),
    batch,
    sql,
    get maxObservedBinds() {
      return maxObservedBinds;
    },
  };
}

function makeEnv(opts = {}) {
  const DB = makeDb(opts);
  return {
    DB,
    DEPLOY_DRIVER: 'local',
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
    PUBLIC_ORIGIN: 'https://hearthcade.com',
    CREATOR_ORIGIN: 'https://creator.hearthcade.com',
    WISE_API_BASE: 'mock',
    STRIPE_SECRET_KEY: 'sk_test_123',
  };
}

function setSetting(db, key, val) {
  db.sql
    .prepare('INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
    .run(key, JSON.stringify(val), T0);
}

function seedUser(db, id, opts = {}) {
  const email = opts.email || `${id}@hearthcade.test`;
  db.sql
    .prepare(
      `INSERT INTO users (id, email, name, pw_hash, status, role, creator, creator_plan, creator_until, created_at, email_verified_at)
       VALUES (?, ?, ?, '', ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      email,
      opts.name || id,
      opts.status || 'active',
      opts.role || 'user',
      opts.creator ? 1 : 0,
      opts.creator_plan ?? null,
      opts.creator_until ?? null,
      opts.created_at ?? T0 - 40 * DAY,
      opts.email_verified_at === undefined ? T0 - 40 * DAY : opts.email_verified_at,
    );
}

function seedProject(db, id, ownerId, opts = {}) {
  db.sql
    .prepare(
      `INSERT INTO projects (id, owner_id, slug, title, status, live_version, published_at, price_cents, featured, shelf, storage_bytes, open_implementation, skill_price_cents, age, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      ownerId,
      opts.slug || id,
      opts.title || `Game ${id}`,
      opts.status || 'live',
      opts.live_version ?? 1,
      opts.published_at ?? T0,
      opts.price_cents ?? 0,
      opts.featured ?? 0,
      opts.shelf || 'new',
      opts.storage_bytes ?? null,
      opts.open_implementation ?? 0,
      opts.skill_price_cents ?? 0,
      opts.age ?? 0,
      opts.created_at ?? T0,
      opts.updated_at ?? T0,
    );
}

function seedJam(db, id, hostId, opts = {}) {
  db.sql
    .prepare(
      `INSERT INTO jams (id, slug, host_id, kind, title, theme, description, criteria, new_only, starts_at, ends_at, voting_ends_at,
                         featured, status, allow_free_entry, judging_mode, audit_hours, min_play_seconds, official_rules_url, results_status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      opts.slug || id,
      hostId,
      opts.kind || 'jam',
      opts.title || `Jam ${id}`,
      opts.theme ?? 'Light & Shadow',
      opts.description ?? 'Build a game.',
      JSON.stringify(opts.criteria || ['Fun', 'Originality']),
      opts.new_only ?? 1,
      opts.starts_at ?? T0,
      opts.ends_at ?? T0 + 2 * DAY,
      opts.kind === 'festival' ? null : (opts.voting_ends_at ?? T0 + 5 * DAY),
      opts.featured ?? 1,
      opts.status || 'active',
      opts.allow_free_entry ?? 1,
      opts.judging_mode || 'community',
      opts.audit_hours ?? 0,
      opts.min_play_seconds ?? 30,
      opts.official_rules_url ?? 'https://hearthcade.com/rules/jam',
      opts.results_status || 'open',
      opts.created_at ?? T0 - DAY,
    );
}

function seedPlay(db, id, projectId, userId, seconds, opts = {}) {
  const start = opts.started_at ?? T0 + 3 * DAY;
  const seen = start + seconds * 1000;
  db.sql
    .prepare(
      `INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, seen_at, last_beat_at, seconds, gap_ms, counted)
       VALUES (?, ?, 1, 'live', ?, 'player', ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, projectId, userId, start, seen, seen, seconds, opts.gap_ms ?? 0, seconds >= 30 ? 1 : 0);
}

function seedVote(db, jamId, projectId, voterId, scores, opts = {}) {
  const at = opts.at ?? T0 + 3 * DAY;
  for (const [criterion, score] of Object.entries(scores)) {
    db.sql
      .prepare(
        `INSERT INTO jam_votes (jam_id, project_id, voter_id, criterion, score, at, ip_hash, ua_hash, play_seconds)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(jamId, projectId, voterId, criterion, score, at, opts.ip_hash ?? null, opts.ua_hash ?? null, opts.play_seconds ?? 0);
  }
}

// ====================================================================================================================
// 1. Migration Replay, Constraints & Partial Index Plan
// ====================================================================================================================

test('0149_jam_prizes.sql replays cleanly on top of all existing migrations with foreign_keys=ON and strict constraints', () => {
  const db = makeDb();
  const ic = db.sql.prepare('PRAGMA integrity_check').all();
  assert.deepEqual(ic.map((r) => r.integrity_check), ['ok']);
  const fk = db.sql.prepare('PRAGMA foreign_key_check').all();
  assert.deepEqual(fk, []);

  // Verify all 10 new tables exist
  const tables = new Set(db.sql.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
  for (const t of [
    'jam_judges',
    'jam_jury_scores',
    'jam_jury_rankings',
    'jam_prizes',
    'jam_results_snapshot',
    'jam_awards',
    'jam_publish_passes',
    'project_promos',
    'promo_holds',
    'user_perks',
  ]) {
    assert.ok(tables.has(t), `missing table ${t}`);
  }

  // Verify CHECK constraints:
  // 1) payouts.payout_kind rejects 'mixed'
  seedUser(db, 'u_chk');
  assert.throws(
    () =>
      db.sql
        .prepare(
          "INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, requested_at, updated_at, payout_kind) VALUES ('po_bad', 'u_chk', 15000, 0, 15000, 'quoted', 'r1', 'GBP', 1, 1, 'mixed')",
        )
        .run(),
    /CHECK/i,
  );
  // 2) project_promos commission_bps floor >= 500
  assert.throws(
    () =>
      db.sql
        .prepare(
          "INSERT INTO project_promos (id, project_id, kind, status, value_int, cap_pence, spent_pence) VALUES ('pr_bad', 'p1', 'commission_bps', 'pending_activation', 400, 1000, 0)",
        )
        .run(),
    /CHECK/i,
  );
  // 3) jam_awards forbids creator award with project_id = NULL, allows player award with project_id = NULL
  seedJam(db, 'j_chk', 'u_chk');
  db.sql
    .prepare(
      "INSERT INTO jam_prizes (id, jam_id, slot_key, track, recipient_role, rank_from, rank_to, kind, label_i18n, amount_pence, config_json, created_at) VALUES ('jp_c', 'j_chk', 's1', 'overall', 'creator', 1, 1, 'badge', '{\"en\":\"Gold\"}', 0, '{}', 1)",
    )
    .run();
  assert.throws(
    () =>
      db.sql
        .prepare(
          "INSERT INTO jam_awards (id, jam_id, prize_id, project_id, user_id, recipient_role, kind, created_at, updated_at) VALUES ('ja_bad', 'j_chk', 'jp_c', NULL, 'u_chk', 'creator', 'badge', 1, 1)",
        )
        .run(),
    /CHECK/i,
  );
  db.sql
    .prepare(
      "INSERT INTO jam_awards (id, jam_id, prize_id, project_id, user_id, recipient_role, kind, created_at, updated_at) VALUES ('ja_pl', 'j_chk', 'jp_c', NULL, 'u_chk', 'player', 'badge', 1, 1)",
    )
    .run();

  // 4) jam_jury_rankings rejects duplicate rank_pos in same batch for same judge
  db.sql
    .prepare("INSERT INTO jam_jury_rankings (jam_id, batch_id, judge_id, project_id, rank_pos, at) VALUES ('j_chk', 'b1', 'jg1', 'p1', 1, 1)")
    .run();
  assert.throws(
    () =>
      db.sql
        .prepare("INSERT INTO jam_jury_rankings (jam_id, batch_id, judge_id, project_id, rank_pos, at) VALUES ('j_chk', 'b1', 'jg1', 'p2', 1, 1)")
        .run(),
    /UNIQUE/i,
  );

  // 5) Partial index jam_awards_work is actually chosen by SQLite for the worker query
  const plan = db.sql
    .prepare(
      "EXPLAIN QUERY PLAN SELECT * FROM jam_awards WHERE status IN ('pending', 'awaiting_claim', 'checking', 'held') ORDER BY updated_at ASC LIMIT 50",
    )
    .all();
  const planText = plan.map((r) => r.detail).join(' | ');
  assert.match(planText, /jam_awards_work/, `Expected partial index jam_awards_work in query plan, got: ${planText}`);
});

// ====================================================================================================================
// 2. Judging Math: Monotonicity, Shill Defense, Olympic n>=3 NaN Guard, Plackett-Luce, Tie-Breaker
// ====================================================================================================================

test('judging math: continuous ramped weighted-mass trimming is monotonic and defeats 5x shill inversion', () => {
  // Verify alpha ramp continuity
  assert.equal(JP.trimAlpha(0), 0);
  assert.equal(JP.trimAlpha(5), 0);
  assert.ok(Math.abs(JP.trimAlpha(10) - 0.05) < 1e-12);
  assert.equal(JP.trimAlpha(15), 0.1);
  assert.equal(JP.trimAlpha(50), 0.1);

  // Monotonicity check: starting with 4 organic 3.5-star votes, adding 5-star votes from n=5..30 must NEVER drop the score
  const votes = [
    { score: 3, weight: 1 },
    { score: 4, weight: 1 },
    { score: 3, weight: 1 },
    { score: 4, weight: 1 },
  ];
  const priorM = 10;
  const globalC = 3.2;
  let prev = -Infinity;
  for (let n = 5; n <= 30; n++) {
    votes.push({ score: 5, weight: 1 });
    const { wPre, trimmedMean } = JP.weightedMassTrimmedMean(votes);
    assert.equal(wPre, n);
    const sc = JP.bayesianCommunityScore(wPre, trimmedMean, priorM, globalC);
    assert.ok(sc >= prev - 1e-12, `Monotonicity violated at n=${n}: ${sc} < ${prev}`);
    prev = sc;
  }

  // Shill defense: 15 organic votes (mean 3.0: five 2s, five 3s, five 4s) + 8 friend-brigade shills (w=0.2, score=5)
  const organic = [
    ...Array.from({ length: 5 }, () => ({ score: 2, weight: 1 })),
    ...Array.from({ length: 5 }, () => ({ score: 3, weight: 1 })),
    ...Array.from({ length: 5 }, () => ({ score: 4, weight: 1 })),
  ];
  const shills = Array.from({ length: 8 }, () => ({ score: 5, weight: 0.2 }));
  const baseTrim = JP.weightedMassTrimmedMean(organic).trimmedMean;
  const withShills = JP.weightedMassTrimmedMean([...organic, ...shills]);
  assert.equal(baseTrim, 3.0);
  // Total shill mass is 1.6; trimMass at W_pre=16.6 is 1.66, so ALL 1.6 mass of shill 5-stars is trimmed off the top!
  assert.ok(withShills.trimmedMean <= 3.15, `Shills inflated trimmed mean too much: ${withShills.trimmedMean}`);
});

test('judging math: Olympic trimmed mean n>=3 NaN guard & Bayesian two-round Plackett-Luce + quality-first tie-breaker', () => {
  // Olympic NaN guard
  assert.equal(JP.olympicTrimmedMean([]), null);
  assert.equal(JP.olympicTrimmedMean([4]), 4);
  assert.equal(JP.olympicTrimmedMean([3, 5]), 4);
  assert.equal(JP.olympicTrimmedMean([1, 4, 5]), 4);
  // 1 malicious judge giving 1 while 4 give 4,4,5,5 -> drops 1 and 5 -> mean(4,4,5) = 4.3333
  const mal = JP.olympicTrimmedMean([1, 4, 4, 5, 5]);
  assert.ok(Number.isFinite(mal) && Math.abs(mal - 13 / 3) < 1e-9);

  // Balanced batch builder + connectivity check
  const projects = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8'];
  const judges = ['j1', 'j2', 'j3', 'j4', 'j5', 'j6'];
  const batches = JP.buildBalancedJuryBatches(projects, judges, 4);
  assert.equal(batches.length, 6);
  const r1Rankings = batches.map((b) => ({
    batch_id: b.batch_id,
    judge_id: b.judge_id,
    // True quality order: p1 > p2 > ... > p8
    order: [...b.project_ids].sort(),
  }));
  const r1Res = JP.solvePlackettLuce(r1Rankings, { projectIds: projects });
  assert.equal(r1Res.connected, true);
  assert.equal(r1Res.converged, true);
  // Undefeated p1 must stay finite (Gaussian prior prevents +Inf divergence)
  assert.ok(Number.isFinite(r1Res.theta.p1) && r1Res.theta.p1 > r1Res.theta.p2);
  assert.ok(r1Res.theta.p1 > r1Res.theta.p8);
  // Normalized scores lie strictly in (1, 5)
  for (const id of projects) {
    assert.ok(r1Res.normalized[id] > 1 && r1Res.normalized[id] < 5);
  }

  // Disconnected graph detection
  const disc = JP.solvePlackettLuce([
    { batch_id: 'a', judge_id: 'j1', order: ['p1', 'p2'] },
    { batch_id: 'b', judge_id: 'j2', order: ['p3', 'p4'] },
  ]);
  assert.equal(disc.connected, false);

  // Two-round PL: Round 2 panel promotes p2 over p1 among finalists [p1, p2, p3, p4]
  const r2Rankings = judges.map((jid) => ({
    batch_id: 'r2:final',
    judge_id: jid,
    order: ['p2', 'p1', 'p3', 'p4'],
  }));
  const twoRound = JP.solveTwoRoundPlackettLuce(r1Rankings, r2Rankings, { projectIds: projects });
  assert.equal(twoRound.connected, true);
  assert.ok(twoRound.theta.p2 > twoRound.theta.p1, 'Round 2 full panel must put p2 ahead of p1');
  assert.ok(twoRound.theta.p4 > twoRound.theta.p5, 'All Round 2 finalists must stay strictly above non-finalists');

  // Quality-first tie-breaker for jury/cash mode (beats valid_voters!)
  const candA = {
    project_id: 'a',
    final_score: 4.5,
    untrimmed_jury_mean: 4.6,
    criteria_scores: { Fun: 4.5 },
    valid_voters: 10,
    telemetry_seconds: 1000,
    submitted_at: 200,
  };
  const candB = {
    project_id: 'b',
    final_score: 4.5,
    untrimmed_jury_mean: 4.4,
    criteria_scores: { Fun: 4.5 },
    valid_voters: 500,
    telemetry_seconds: 99999,
    submitted_at: 100,
  };
  assert.ok(JP.compareJamCandidates(candA, candB, { mode: 'cash', primaryCriterion: 'Fun' }) < 0);
  // Community mode breaks by valid_voters instead
  assert.ok(JP.compareJamCandidates(candA, candB, { mode: 'community' }) > 0);
  // Equal untrimmed_jury_mean breaks by primaryCriterion, then tiebreakVotes
  const candC = { ...candA, project_id: 'c', criteria_scores: { Fun: 4.8 } };
  assert.ok(JP.compareJamCandidates(candC, candA, { mode: 'jury', primaryCriterion: 'Fun' }) < 0);
  const candD = { ...candA, project_id: 'd' };
  assert.ok(JP.compareJamCandidates(candD, candA, { mode: 'jury', primaryCriterion: 'Fun', tiebreakVotes: { d: 4, a: 2 } }) < 0);
});

// ====================================================================================================================
// 3. Anti-Manipulation Community Audit & D1 Chunking (<= 90 bindings)
// ====================================================================================================================

test('community audit filters PlayClock, IP/card/payout collusion, locked_members, IP+UA burst clusters, and chunks >100 voters cleanly', async () => {
  const env = makeEnv({ maxBinds: 90 });
  const db = env.DB;
  seedUser(db, 'admin', { role: 'admin' });
  seedUser(db, 'c1', { creator: 1 });
  seedUser(db, 'c2', { creator: 1 });
  seedUser(db, 'c3', { creator: 1 });
  seedUser(db, 'member_locked');

  seedProject(db, 'g1', 'c1');
  seedProject(db, 'g2', 'c2');
  seedProject(db, 'g3', 'c3');
  seedJam(db, 'j_audit', 'admin', { featured: 1, min_play_seconds: 120 });

  db.sql
    .prepare("INSERT INTO jam_entries (jam_id, project_id, user_id, version, locked_version, locked_members_json, submitted_at) VALUES ('j_audit', 'g1', 'c1', 1, 1, '[\"c1\",\"member_locked\"]', ?)")
    .run(T0 + HOUR);
  db.sql
    .prepare("INSERT INTO jam_entries (jam_id, project_id, user_id, version, locked_version, locked_members_json, submitted_at) VALUES ('j_audit', 'g2', 'c2', 1, 1, '[\"c2\"]', ?)")
    .run(T0 + 2 * HOUR);
  db.sql
    .prepare("INSERT INTO jam_entries (jam_id, project_id, user_id, version, locked_version, locked_members_json, submitted_at) VALUES ('j_audit', 'g3', 'c3', 1, 1, '[\"c3\"]', ?)")
    .run(T0 + 3 * HOUR);

  // Creator c1 sign-in IP, card, payout recipient
  db.sql.prepare("INSERT INTO account_signins (user_id, at, ip_hash, ua_hash) VALUES ('c1', ?, 'ip_owner_c1', 'ua_c1')").run(T0);
  db.sql.prepare("INSERT INTO account_cards (user_id, card_fp, source, first_seen) VALUES ('c1', 'card_c1', 'license', ?)").run(T0);
  db.sql
    .prepare("INSERT INTO payout_recipients (id, user_id, currency, type, holder, created_at, recipient_hash) VALUES ('rec_c1', 'c1', 'GBP', 'sort_code', 'C1', ?, 'rechash_c1')")
    .run(T0);

  // 1) 105 legitimate organic voters (> 100 to prove D1 IN chunking <= 90 bindings!)
  for (let i = 1; i <= 105; i++) {
    const vid = `v_org_${i}`;
    seedUser(db, vid, { created_at: T0 - 30 * DAY, email_verified_at: T0 - 30 * DAY });
    seedPlay(db, `pl_${vid}_g1`, 'g1', vid, 180);
    seedPlay(db, `pl_${vid}_g2`, 'g2', vid, 180);
    seedVote(db, 'j_audit', 'g1', vid, { Fun: 3, Originality: 3 }, { ip_hash: `ip_${i}`, ua_hash: `ua_${i}`, play_seconds: 180 });
    seedVote(db, 'j_audit', 'g2', vid, { Fun: 5, Originality: 5 }, { ip_hash: `ip_${i}`, ua_hash: `ua_${i}`, play_seconds: 180 });
  }

  // 2) Insufficient PlayClock voter (only 45s < 120s min_play_seconds)
  seedUser(db, 'v_short');
  seedPlay(db, 'pl_short', 'g1', 'v_short', 45);
  seedVote(db, 'j_audit', 'g1', 'v_short', { Fun: 5, Originality: 5 }, { play_seconds: 45 });

  // 3) Locked team member (removed from project_members later, still caught via locked_members_json)
  seedPlay(db, 'pl_mem', 'g1', 'member_locked', 200);
  seedVote(db, 'j_audit', 'g1', 'member_locked', { Fun: 5, Originality: 5 }, { play_seconds: 200 });

  // 4) IP collusion voter
  seedUser(db, 'v_ip');
  seedPlay(db, 'pl_ip', 'g1', 'v_ip', 200);
  seedVote(db, 'j_audit', 'g1', 'v_ip', { Fun: 5, Originality: 5 }, { ip_hash: 'ip_owner_c1', play_seconds: 200 });

  // 5) Card fingerprint collusion voter
  seedUser(db, 'v_card');
  db.sql.prepare("INSERT INTO account_cards (user_id, card_fp, source, first_seen) VALUES ('v_card', 'card_c1', 'purchase', ?)").run(T0);
  seedPlay(db, 'pl_card', 'g1', 'v_card', 200);
  seedVote(db, 'j_audit', 'g1', 'v_card', { Fun: 5, Originality: 5 }, { play_seconds: 200 });

  // 6) Payout recipient collusion voter
  seedUser(db, 'v_rec');
  db.sql
    .prepare("INSERT INTO payout_recipients (id, user_id, currency, type, holder, created_at, recipient_hash) VALUES ('rec_v', 'v_rec', 'GBP', 'sort_code', 'VR', ?, 'rechash_c1')")
    .run(T0);
  seedPlay(db, 'pl_rec', 'g1', 'v_rec', 200);
  seedVote(db, 'j_audit', 'g1', 'v_rec', { Fun: 5, Originality: 5 }, { play_seconds: 200 });

  // 7) Same IP+UA burst cluster of 5 accounts on g3 -> collectively worth 1.0 effective vote (0.2 each)
  for (let k = 1; k <= 5; k++) {
    const vid = `v_clu_${k}`;
    seedUser(db, vid);
    seedPlay(db, `pl_clu_${k}_g3`, 'g3', vid, 200);
    seedPlay(db, `pl_clu_${k}_g1`, 'g1', vid, 200);
    seedVote(db, 'j_audit', 'g3', vid, { Fun: 5, Originality: 5 }, { ip_hash: 'shared_net_9', ua_hash: 'same_ua_9', play_seconds: 200 });
    seedVote(db, 'j_audit', 'g1', vid, { Fun: 3, Originality: 3 }, { ip_hash: `other_net_${k}`, ua_hash: `other_ua_${k}`, play_seconds: 200 });
  }

  const res = await JP.auditJamCommunityVotes(env, 'j_audit', T0 + 6 * DAY);
  assert.ok(db.maxObservedBinds <= 90, `Exceeded D1 bind limit: ${db.maxObservedBinds}`);
  assert.equal(res.has_redline_flags, true);

  const e1 = res.entries.find((e) => e.project_id === 'g1');
  const e2 = res.entries.find((e) => e.project_id === 'g2');
  const e3 = res.entries.find((e) => e.project_id === 'g3');

  assert.equal(e2.rank, 1);
  assert.equal(e1.rank, 2);
  // g3 only has 5 cluster votes collapsed to 1.0 effective vote (< min_effective_votes), so rank MUST be null!
  assert.equal(e3.effective_votes, 1);
  assert.equal(e3.rank, null);
  assert.ok(e3.audit_flags.includes('ip_ua_cluster'));

  // All 5 bad voters on g1 (short play, locked member, IP, card, payout) were zeroed out!
  assert.equal(e1.valid_voters, 110); // 105 organic + 5 from cluster voters who voted cleanly on g1
  assert.ok(e1.audit_flags.includes('insufficient_play'));
  assert.ok(e1.audit_flags.includes('team_member'));
  assert.ok(e1.audit_flags.includes('collusion_ip'));
  assert.ok(e1.audit_flags.includes('collusion_card'));
  assert.ok(e1.audit_flags.includes('collusion_payout'));
});

// ====================================================================================================================
// 4. Freeze Immutability, Gates (Independent Judge, Cash Floor, Commercial Gate) & Owner-Only Award Lock
// ====================================================================================================================

test('freeze enforces cash/commercial/independent-judge gates, locks creator awards to owner_id, and stays immutable', async () => {
  const env = makeEnv();
  const db = env.DB;
  seedUser(db, 'admin', { role: 'admin' });
  seedUser(db, 'owner1', { creator: 1 });
  seedUser(db, 'collab1');
  seedUser(db, 'judge_internal', { role: 'admin' });
  seedUser(db, 'judge_indep');
  seedUser(db, 'player1');

  seedProject(db, 'p_win', 'owner1', { title: 'Starlight' });
  // Even if jam_entries.user_id were a collaborator, jam_awards MUST lock to projects.owner_id!
  seedJam(db, 'j_cash', 'admin', { featured: 1, judging_mode: 'jury', audit_hours: 48, voting_ends_at: T0 + 5 * DAY });
  db.sql
    .prepare("INSERT INTO jam_entries (jam_id, project_id, user_id, version, submitted_at) VALUES ('j_cash', 'p_win', 'collab1', 1, ?)")
    .run(T0 + HOUR);

  // 1) Cash prize blocked while jam_cash_prizes_enabled is false
  await assert.rejects(
    JP.createJamPrize(env, 'j_cash', { slot_key: 'grand', rank_from: 1, rank_to: 1, kind: 'cash_gbp', label_i18n: { en: 'Grand Prize' }, amount_pence: 25000 }, T0),
    /disabled/i,
  );
  setSetting(db, 'jam_cash_prizes_enabled', true);

  // 2) Cash floor < 15000 pence rejected
  await assert.rejects(
    JP.createJamPrize(env, 'j_cash', { slot_key: 'small_cash', rank_from: 1, rank_to: 1, kind: 'cash_gbp', label_i18n: { en: 'Too Small' }, amount_pence: 14999 }, T0),
    /£150\.00/,
  );

  // 3) Commercial promo blocked unless BOTH jam_commercial_promos_enabled AND gbp_prices_confirmed are true
  setSetting(db, 'jam_commercial_promos_enabled', true);
  await assert.rejects(
    JP.createJamPrize(env, 'j_cash', { slot_key: 'comm1', rank_from: 1, rank_to: 1, kind: 'commission_promo', label_i18n: { en: '5% Rate' }, config: { commission_bps: 500 } }, T0),
    /not enabled/i,
  );
  setSetting(db, 'gbp_prices_confirmed', true);
  // Commission bps < 500 rejected
  await assert.rejects(
    JP.createJamPrize(env, 'j_cash', { slot_key: 'comm_low', rank_from: 1, rank_to: 1, kind: 'commission_promo', label_i18n: { en: 'Zero' }, config: { commission_bps: 0 } }, T0),
    /500 bps/,
  );

  // Create valid cash prize, commercial promo, and player badge prize
  await JP.createJamPrize(env, 'j_cash', { slot_key: 'grand', rank_from: 1, rank_to: 1, kind: 'cash_gbp', label_i18n: { en: 'Grand Cash Prize' }, amount_pence: 25000 }, T0);
  await JP.createJamPrize(env, 'j_cash', { slot_key: 'player_top', recipient_role: 'player', rank_from: 1, rank_to: 1, kind: 'badge', label_i18n: { en: 'Top Voter' } }, T0);

  // Add internal judge only -> freeze MUST fail because no independent judge (is_independent = 1)
  db.sql.prepare("INSERT INTO jam_judges (jam_id, user_id, is_independent, added_by, added_at) VALUES ('j_cash', 'judge_internal', 0, 'admin', ?)").run(T0);
  db.sql.prepare("INSERT INTO jam_jury_scores (jam_id, project_id, judge_id, criterion, score, at) VALUES ('j_cash', 'p_win', 'judge_internal', 'Fun', 5, ?)").run(T0 + 6 * DAY);
  db.sql.prepare("INSERT INTO jam_jury_scores (jam_id, project_id, judge_id, criterion, score, at) VALUES ('j_cash', 'p_win', 'judge_internal', 'Originality', 5, ?)").run(T0 + 6 * DAY);

  await assert.rejects(
    JP.freezeJamResults(env, 'j_cash', { actorId: 'admin', now: T0 + 8 * DAY }),
    /independent judge/i,
  );

  // Add independent judge -> freeze succeeds atomically!
  db.sql.prepare("INSERT INTO jam_judges (jam_id, user_id, is_independent, added_by, added_at) VALUES ('j_cash', 'judge_indep', 1, 'admin', ?)").run(T0);
  db.sql.prepare("INSERT INTO jam_jury_scores (jam_id, project_id, judge_id, criterion, score, at) VALUES ('j_cash', 'p_win', 'judge_indep', 'Fun', 4, ?)").run(T0 + 6 * DAY);
  db.sql.prepare("INSERT INTO jam_jury_scores (jam_id, project_id, judge_id, criterion, score, at) VALUES ('j_cash', 'p_win', 'judge_indep', 'Originality', 5, ?)").run(T0 + 6 * DAY);

  const f1 = await JP.freezeJamResults(env, 'j_cash', {
    actorId: 'admin',
    now: T0 + 8 * DAY,
    playerWinners: { player_top: ['player1'] },
  });
  assert.equal(f1.already_frozen, false);
  assert.equal(f1.entries_snapshotted, 1);
  assert.equal(f1.awards_created, 2);

  // Verify creator award is locked to owner1 (NOT collab1) & player award has project_id = NULL
  const awards = db.sql.prepare("SELECT * FROM jam_awards WHERE jam_id = 'j_cash' ORDER BY recipient_role").all();
  const cAward = awards.find((a) => a.recipient_role === 'creator');
  const pAward = awards.find((a) => a.recipient_role === 'player');
  assert.equal(cAward.user_id, 'owner1');
  assert.equal(cAward.project_id, 'p_win');
  assert.equal(cAward.status, 'awaiting_claim');
  assert.equal(pAward.user_id, 'player1');
  assert.equal(pAward.project_id, null);
  assert.equal(pAward.status, 'pending');

  // Verify immutability: mutating jury score and calling freeze again returns already_frozen without changing snapshot
  db.sql.prepare("UPDATE jam_jury_scores SET score = 1 WHERE jam_id = 'j_cash'").run();
  const f2 = await JP.freezeJamResults(env, 'j_cash', { actorId: 'admin', now: T0 + 9 * DAY });
  assert.equal(f2.already_frozen, true);
  const snap = db.sql.prepare("SELECT final_score, frozen_at FROM jam_results_snapshot WHERE jam_id = 'j_cash' AND project_id = 'p_win'").get();
  assert.equal(snap.final_score, 4.75);
  assert.equal(snap.frozen_at, T0 + 8 * DAY);

  // Verify three-channel notifications fired for results frozen & cash claim ready
  assert.ok(db.sql.prepare("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'jam_results_frozen'").get().n >= 1);
  assert.ok(db.sql.prepare("SELECT COUNT(*) AS n FROM notifications WHERE kind = 'jam_prize_claim_ready' AND user_id = 'owner1'").get().n === 1);
  assert.ok(db.sql.prepare("SELECT COUNT(*) AS n FROM push_outbox WHERE kind = 'jam_prize_claim_ready'").get().n === 1);
  assert.ok(db.sql.prepare("SELECT COUNT(*) AS n FROM email_outbox WHERE kind = 'jam_prize_claim_ready'").get().n === 1);
});

// ====================================================================================================================
// 5. Non-Cash & Fallback Fulfillment, Staggered Spotlight, Upgrade-Only Storage, Game Key, Serial Lease
// ====================================================================================================================

test('non-cash fulfillment covers all kinds, lifetime fallback, staggered spotlights, upgrade-only storage, and game keys', async () => {
  const env = makeEnv();
  const db = env.DB;
  setSetting(db, 'jam_commercial_promos_enabled', true);
  setSetting(db, 'gbp_prices_confirmed', true);

  seedUser(db, 'admin', { role: 'admin' });
  seedUser(db, 'u_term', { creator: 0 });
  seedUser(db, 'u_life', { creator: 1, creator_plan: 'lifetime', creator_until: null });
  seedUser(db, 'u_sp3', { creator: 1 });
  seedUser(db, 'u_player');
  seedUser(db, 'u_key_owner', { creator: 1 });

  // Give u_life a real paid lifetime payment so currentLicense sees lifetime
  db.sql
    .prepare("INSERT INTO payments (id, user_id, kind, amount_cents, provider, provider_ref, status, plan, created_at, currency) VALUES ('pay_life', 'u_life', 'creator_fee', 5000, 'stripe', 'cs_life', 'paid', 'lifetime', ?, 'gbp')")
    .run(T0 - 10 * DAY);

  seedProject(db, 'g_term', 'u_term', { shelf: 'new', featured: 0, storage_bytes: 100 * 1024 * 1024, open_implementation: 1 });
  seedProject(db, 'g_life', 'u_life', { shelf: 'new', featured: 1, storage_bytes: 500 * 1024 * 1024 });
  seedProject(db, 'g_sp3', 'u_sp3', { shelf: 'new', featured: 0 });
  seedProject(db, 'g_paid_key', 'u_key_owner', { title: 'Paid Key Game', price_cents: 999, shelf: 'main' });

  // Pending shelf request on g_term that should be closed by main_shelf / spotlight
  db.sql
    .prepare("INSERT INTO shelf_requests (id, project_id, user_id, note, status, created_at) VALUES ('sr1', 'g_term', 'u_term', 'Please move my game to the main shelf!', 'pending', ?)")
    .run(T0);

  seedJam(db, 'j_nc', 'admin', { featured: 1, judging_mode: 'community', audit_hours: 0, voting_ends_at: T0 + 5 * DAY });
  db.sql.prepare("INSERT INTO jam_entries (jam_id, project_id, user_id, version, submitted_at) VALUES ('j_nc', 'g_term', 'u_term', 1, ?)").run(T0);
  db.sql.prepare("INSERT INTO jam_entries (jam_id, project_id, user_id, version, submitted_at) VALUES ('j_nc', 'g_life', 'u_life', 1, ?)").run(T0 + 1);
  db.sql.prepare("INSERT INTO jam_entries (jam_id, project_id, user_id, version, submitted_at) VALUES ('j_nc', 'g_sp3', 'u_sp3', 1, ?)").run(T0 + 2);

  // 6 clean voters (>= 5 official min_effective_votes floor) so all 3 games rank: g_term #1, g_life #2, g_sp3 #3
  for (let i = 1; i <= 6; i++) {
    const v = `vn_${i}`;
    seedUser(db, v);
    for (const [g, sc] of [
      ['g_term', 5],
      ['g_life', 4],
      ['g_sp3', 3],
    ]) {
      seedPlay(db, `pln_${v}_${g}`, g, v, 180);
      seedVote(db, 'j_nc', g, v, { Fun: sc, Originality: sc }, { play_seconds: 180 });
    }
  }

  // Configure full suite of non-cash prizes
  await JP.createJamPrize(env, 'j_nc', { slot_key: 'badge_all', rank_from: 1, rank_to: 3, kind: 'badge', label_i18n: { en: 'Winner Badge' } }, T0);
  await JP.createJamPrize(env, 'j_nc', {
    slot_key: 'lic_top2',
    rank_from: 1,
    rank_to: 2,
    kind: 'license_term',
    label_i18n: { en: '1-Year License' },
    config: { duration_days: 365, fallback_kind: 'assistant_boost', fallback_config: { daily_messages: 75, duration_days: 120 } },
  }, T0);
  await JP.createJamPrize(env, 'j_nc', { slot_key: 'spot_top3', rank_from: 1, rank_to: 3, kind: 'spotlight', label_i18n: { en: 'Spotlight' }, config: { duration_days: 7 } }, T0);
  await JP.createJamPrize(env, 'j_nc', { slot_key: 'stor_top2', rank_from: 1, rank_to: 2, kind: 'storage_boost', label_i18n: { en: '300MB Storage' }, config: { storage_mb: 300 } }, T0);
  await JP.createJamPrize(env, 'j_nc', { slot_key: 'asst_1', rank_from: 1, rank_to: 1, kind: 'assistant_boost', label_i18n: { en: 'Assistant +60/day' }, config: { daily_messages: 60, duration_days: 90 } }, T0);
  await JP.createJamPrize(env, 'j_nc', { slot_key: 'comm_1', rank_from: 1, rank_to: 1, kind: 'commission_promo', label_i18n: { en: '5% Promo Rate' }, amount_pence: 50000, config: { commission_bps: 500, duration_days: 90 } }, T0);
  await JP.createJamPrize(env, 'j_nc', { slot_key: 'sub_1', rank_from: 1, rank_to: 1, kind: 'subsidy_pool', label_i18n: { en: 'Launch Subsidy' }, amount_pence: 20000, config: { subsidy_percent: 12, duration_days: 90 } }, T0);
  await JP.createJamPrize(env, 'j_nc', { slot_key: 'pkey', recipient_role: 'player', rank_from: 1, rank_to: 1, kind: 'game_key', label_i18n: { en: 'Free Game Key' }, config: { key_project_id: 'g_paid_key' } }, T0);

  await JP.freezeJamResults(env, 'j_nc', { actorId: 'admin', now: T0 + 6 * DAY, playerWinners: { pkey: ['u_player'] } });

  // Lease contention check
  const heldLease = await acquire(env, JP.JAM_AWARDS_LEASE, 60_000, 'other_worker');
  assert.ok(heldLease);
  const busyRes = await JP.runJamAwardsTick(env, T0 + 6 * DAY);
  assert.equal(busyRes.locked, 1);
  db.sql.prepare("DELETE FROM job_locks WHERE name = ?").run(JP.JAM_AWARDS_LEASE);

  // Fulfill all pending awards
  const tick = await JP.runJamAwardsTick(env, T0 + 6 * DAY);
  assert.ok(tick.fulfilled >= 10);
  assert.equal(tick.fallback, 1); // u_life hit already_lifetime -> fallback_fulfilled!

  // 1) u_term received 365-day term license
  const uTerm = db.sql.prepare("SELECT creator, creator_plan, creator_until FROM users WHERE id = 'u_term'").get();
  assert.equal(uTerm.creator, 1);
  assert.equal(uTerm.creator_plan, 'term');
  assert.ok(uTerm.creator_until >= T0 + 6 * DAY + 364 * DAY);

  // 2) u_life triggered fallback_fulfilled with assistant_boost +75/day and NO duplicate payment
  const lifeAward = db.sql.prepare("SELECT status FROM jam_awards WHERE user_id = 'u_life' AND kind = 'license_term'").get();
  assert.equal(lifeAward.status, 'fallback_fulfilled');
  assert.equal(db.sql.prepare("SELECT COUNT(*) AS n FROM payments WHERE user_id = 'u_life' AND provider = 'jam_prize'").get().n, 0);
  const lifePerk = db.sql.prepare("SELECT value_int FROM user_perks WHERE user_id = 'u_life' AND kind = 'assistant_boost'").get();
  assert.equal(lifePerk.value_int, 75);

  // 3) main_shelf promoted + pending shelf_request closed
  assert.equal(db.sql.prepare("SELECT shelf FROM projects WHERE id = 'g_term'").get().shelf, 'main');
  assert.equal(db.sql.prepare("SELECT status FROM shelf_requests WHERE id = 'sr1'").get().status, 'closed');

  // 4) Staggered spotlights: max 2 concurrent, 3rd starts when first 2 end; g_life recorded previous_featured = 1
  const spots = db.sql
    .prepare("SELECT project_id, starts_at, ends_at, previous_featured FROM project_promos WHERE kind = 'spotlight' ORDER BY starts_at ASC")
    .all();
  assert.equal(spots.length, 3);
  assert.equal(spots[0].starts_at, T0 + 6 * DAY);
  assert.equal(spots[1].starts_at, T0 + 6 * DAY);
  assert.equal(spots[2].starts_at, T0 + 13 * DAY); // staggered!
  assert.equal(spots.find((s) => s.project_id === 'g_life').previous_featured, 1);
  assert.equal(spots.find((s) => s.project_id === 'g_term').previous_featured, 0);

  // 5) Upgrade-only storage: g_term raised 100MB -> 300MB; g_life stayed at 500MB (NOT downgraded to 300MB)
  assert.equal(db.sql.prepare("SELECT storage_bytes FROM projects WHERE id = 'g_term'").get().storage_bytes, 300 * 1024 * 1024);
  assert.equal(db.sql.prepare("SELECT storage_bytes FROM projects WHERE id = 'g_life'").get().storage_bytes, 500 * 1024 * 1024);

  // 6) Commercial promos inserted as pending_activation; Open Impl g_term subsidy capped at cashback-immune 6%!
  const commPromo = db.sql.prepare("SELECT * FROM project_promos WHERE project_id = 'g_term' AND kind = 'commission_bps'").get();
  const subPromo = db.sql.prepare("SELECT * FROM project_promos WHERE project_id = 'g_term' AND kind = 'subsidy_pool'").get();
  assert.equal(commPromo.status, 'pending_activation');
  assert.equal(commPromo.value_int, 500);
  assert.equal(commPromo.duration_days, 90);
  assert.equal(subPromo.status, 'pending_activation');
  assert.equal(subPromo.value_int, 6); // Open Implementation 8% commission -> cashback-immune cap 6%!

  // 7) Official player game_key created a valid key in coupons and recorded in award evidence
  const keyAward = db.sql.prepare("SELECT status, evidence_json FROM jam_awards WHERE user_id = 'u_player' AND kind = 'game_key'").get();
  assert.equal(keyAward.status, 'fulfilled');
  const keyEv = JSON.parse(keyAward.evidence_json);
  assert.match(keyEv.redeem_key, /^[A-Z0-9]{5}-[A-Z0-9]{5}-[A-Z0-9]{5}$/);
  assert.equal(db.sql.prepare("SELECT COUNT(*) AS n FROM coupons WHERE project_id = 'g_paid_key' AND kind = 'key'").get().n, 1);
});

// ====================================================================================================================
// 6. Free Official Jam Entry Pass Lifecycle & Auto-Unpublish
// ====================================================================================================================

test('free official jam entry pass: issue, atomic CAS bind, free-game guard, and pass revocation keeping free games live', async () => {
  const env = makeEnv();
  const db = env.DB;
  seedUser(db, 'admin', { role: 'admin' });
  seedUser(db, 'u_unlic', { creator: 0, email_verified_at: T0 - DAY });
  seedUser(db, 'u_unver', { creator: 0, email_verified_at: null });
  seedUser(db, 'u_lic', { creator: 1, creator_plan: 'lifetime' });
  db.sql
    .prepare("INSERT INTO payments (id, user_id, kind, amount_cents, provider, provider_ref, status, plan, created_at, currency) VALUES ('pay_l2', 'u_lic', 'creator_fee', 5000, 'stripe', 'cs_l2', 'paid', 'lifetime', ?, 'gbp')")
    .run(T0 - 10 * DAY);

  seedJam(db, 'j_free', 'admin', { featured: 1, allow_free_entry: 1, starts_at: T0, ends_at: T0 + 2 * DAY });
  seedProject(db, 'p_free1', 'u_unlic', { price_cents: 0, status: 'live' });
  seedProject(db, 'p_free2', 'u_unlic', { price_cents: 0, status: 'live' });
  seedProject(db, 'p_paid1', 'u_unlic', { price_cents: 499, status: 'live' });
  seedProject(db, 'p_lic1', 'u_lic', { price_cents: 0, status: 'live' });

  // Unverified email & under-18 rejected
  await assert.rejects(JP.issueFreeEntryPass(env, 'j_free', 'u_unver', { now: T0 + HOUR }), /Verify your email/i);
  await assert.rejects(JP.issueFreeEntryPass(env, 'j_free', 'u_unlic', { age18Confirmed: false, now: T0 + HOUR }), /18 years old/i);

  // Issue pass (idempotent)
  const pass = await JP.issueFreeEntryPass(env, 'j_free', 'u_unlic', { now: T0 + HOUR });
  assert.equal(pass.status, 'issued');
  const passAgain = await JP.issueFreeEntryPass(env, 'j_free', 'u_unlic', { now: T0 + HOUR });
  assert.equal(passAgain.id, pass.id);

  // Cannot bind to a paid game
  await assert.rejects(JP.bindPassToProject(env, pass.id, 'u_unlic', 'p_paid1', T0 + HOUR), /free games/i);

  // Atomic CAS bind to p_free1; idempotent on same project; rejected for p_free2
  const bound = await JP.bindPassToProject(env, pass.id, 'u_unlic', 'p_free1', T0 + HOUR);
  assert.equal(bound.status, 'bound');
  assert.equal(bound.project_id, 'p_free1');
  const rebindSame = await JP.bindPassToProject(env, pass.id, 'u_unlic', 'p_free1', T0 + HOUR);
  assert.equal(rebindSame.project_id, 'p_free1');
  await assert.rejects(JP.bindPassToProject(env, pass.id, 'u_unlic', 'p_free2', T0 + HOUR), /already bound/i);

  // Licensed user also gets a pass & binds p_lic1 without submitting
  const licPass = await JP.issueFreeEntryPass(env, 'j_free', 'u_lic', { now: T0 + HOUR });
  await JP.bindPassToProject(env, licPass.id, 'u_lic', 'p_lic1', T0 + HOUR);

  // After ends_at, neither submitted -> revokeUnusedPassesForJam revokes both unused passes; free games stay live (owner decision 2026-12-17)!
  const rev = await JP.revokeUnusedPassesForJam(env, 'j_free', T0 + 2 * DAY + HOUR);
  assert.equal(rev.revokedBound, 2);
  assert.equal(rev.unpublishedProjects, 0);
  assert.equal(db.sql.prepare("SELECT status FROM projects WHERE id = 'p_free1'").get().status, 'live');
  assert.equal(db.sql.prepare("SELECT status FROM projects WHERE id = 'p_lic1'").get().status, 'live');
  assert.equal(db.sql.prepare('SELECT status FROM jam_publish_passes WHERE id = ?').get(pass.id).status, 'revoked');
});

// ====================================================================================================================
// 7. Activatable Commercial Promos, DB Mutex & Spotlight Expiry
// ====================================================================================================================

test('commercial promo activation enforces paid price, gate, DB mutex, and spotlight expiry preserves previous_featured', async () => {
  const env = makeEnv();
  const db = env.DB;
  seedUser(db, 'c1', { creator: 1 });
  seedProject(db, 'g_com', 'c1', { price_cents: 0, status: 'live', shelf: 'main', featured: 0 });
  seedProject(db, 'g_man', 'c1', { price_cents: 500, status: 'live', shelf: 'main', featured: 1 });

  // Insert two pending commercial promos on g_com
  db.sql
    .prepare(
      `INSERT INTO project_promos (id, project_id, kind, status, value_int, cap_pence, spent_pence, activate_by, duration_days)
       VALUES ('pr_comm', 'g_com', 'commission_bps', 'pending_activation', 500, 50000, 0, ?, 90)`,
    )
    .run(T0 + 180 * DAY);
  db.sql
    .prepare(
      `INSERT INTO project_promos (id, project_id, kind, status, value_int, cap_pence, spent_pence, activate_by, duration_days)
       VALUES ('pr_sub', 'g_com', 'subsidy_pool', 'pending_activation', 10, 20000, 0, ?, 90)`,
    )
    .run(T0 + 180 * DAY);

  // Blocked while commercial promo gate is off
  await assert.rejects(JP.activateProjectPromo(env, 'c1', 'pr_comm', T0), /not enabled/i);
  setSetting(db, 'jam_commercial_promos_enabled', true);
  setSetting(db, 'gbp_prices_confirmed', true);

  // Blocked while price_cents === 0
  await assert.rejects(JP.activateProjectPromo(env, 'c1', 'pr_comm', T0), /paid price/i);

  // Set paid price -> pr_comm activates cleanly
  db.sql.prepare("UPDATE projects SET price_cents = 999 WHERE id = 'g_com'").run();
  const act = await JP.activateProjectPromo(env, 'c1', 'pr_comm', T0);
  assert.equal(act.status, 'active');
  assert.equal(act.ends_at, T0 + 90 * DAY);

  // DB mutex project_promos_commercial_active blocks activating pr_sub while pr_comm is active!
  await assert.rejects(JP.activateProjectPromo(env, 'c1', 'pr_sub', T0 + DAY), /already has an active commercial/i);

  // Spotlight expiry: g_com (previous_featured=0) resets to 0; g_man (previous_featured=1) stays 1!
  db.sql.prepare("UPDATE projects SET featured = 1 WHERE id = 'g_com'").run();
  db.sql
    .prepare(
      "INSERT INTO project_promos (id, project_id, kind, status, value_int, starts_at, ends_at, previous_featured) VALUES ('sp_a', 'g_com', 'spotlight', 'active', 1, ?, ?, 0)",
    )
    .run(T0, T0 + 7 * DAY);
  db.sql
    .prepare(
      "INSERT INTO project_promos (id, project_id, kind, status, value_int, starts_at, ends_at, previous_featured) VALUES ('sp_b', 'g_man', 'spotlight', 'active', 1, ?, ?, 1)",
    )
    .run(T0, T0 + 7 * DAY);

  const exp = await JP.expireProjectPromosTick(env, T0 + 8 * DAY);
  assert.equal(exp.expiredPromos, 2);
  assert.equal(db.sql.prepare("SELECT featured FROM projects WHERE id = 'g_com'").get().featured, 0);
  assert.equal(db.sql.prepare("SELECT featured FROM projects WHERE id = 'g_man'").get().featured, 1);

  // Once pr_comm expires after 90 days, pr_sub can now activate!
  await JP.expireProjectPromosTick(env, T0 + 91 * DAY);
  assert.equal(db.sql.prepare("SELECT status FROM project_promos WHERE id = 'pr_comm'").get().status, 'expired');
  const act2 = await JP.activateProjectPromo(env, 'c1', 'pr_sub', T0 + 92 * DAY);
  assert.equal(act2.status, 'active');
});

// ====================================================================================================================
// 8. Player PlayClock Explorer & Connoisseur Badges (13+ Eligible)
// ====================================================================================================================

test('player PlayClock explorer & connoisseur badges reject quick opens and award cleanly on verified duration', async () => {
  const env = makeEnv();
  const db = env.DB;
  seedUser(db, 'admin', { role: 'admin' });
  seedUser(db, 'creator1', { creator: 1 });
  seedUser(db, 'teen_player', { creator: 0 }); // 13+ player, no creator license

  seedJam(db, 'fest1', 'admin', { kind: 'festival', featured: 1, starts_at: T0, ends_at: T0 + 7 * DAY });
  for (const g of ['fg1', 'fg2', 'fg3']) {
    seedProject(db, g, 'creator1');
    db.sql.prepare("INSERT INTO jam_entries (jam_id, project_id, user_id, version, submitted_at) VALUES ('fest1', ?, 'creator1', 1, ?)").run(g, T0);
  }
  await JP.createJamPrize(
    env,
    'fest1',
    { slot_key: 'bronze_explorer', recipient_role: 'player', rank_from: 1, rank_to: 1, kind: 'badge', label_i18n: { en: 'Bronze Explorer' }, config: { mode: 'explorer', min_games: 3, min_seconds_per_game: 180 } },
    T0,
  );

  // Quick 20s opens do NOT qualify
  seedPlay(db, 'fp1', 'fg1', 'teen_player', 20);
  seedPlay(db, 'fp2', 'fg2', 'teen_player', 20);
  seedPlay(db, 'fp3', 'fg3', 'teen_player', 20);
  const r0 = await JP.evaluatePlayerPlayClockBadges(env, 'fest1', 'teen_player', T0 + DAY);
  assert.equal(r0.awarded.length, 0);

  // 3 genuine 200s verified sessions unlock the Bronze Explorer badge
  seedPlay(db, 'fp1b', 'fg1', 'teen_player', 200, { started_at: T0 + DAY });
  seedPlay(db, 'fp2b', 'fg2', 'teen_player', 200, { started_at: T0 + DAY + 1000 });
  seedPlay(db, 'fp3b', 'fg3', 'teen_player', 200, { started_at: T0 + DAY + 2000 });
  const r1 = await JP.evaluatePlayerPlayClockBadges(env, 'fest1', 'teen_player', T0 + 2 * DAY);
  assert.equal(r1.awarded.length, 1);
  assert.equal(r1.qualifyingGames, 3);
  const badgeRow = db.sql.prepare('SELECT project_id, recipient_role, status FROM jam_awards WHERE id = ?').get(r1.awarded[0]);
  assert.deepEqual({ ...badgeRow }, { project_id: null, recipient_role: 'player', status: 'fulfilled' });

  // Idempotent on repeat call
  const r2 = await JP.evaluatePlayerPlayClockBadges(env, 'fest1', 'teen_player', T0 + 2 * DAY);
  assert.equal(r2.awarded.length, 0);

  // Connoisseur badge on an official jam: requires BOTH verified PlayClock >= 120s AND votes on >= 3 entries
  seedJam(db, 'jam_con', 'admin', { kind: 'jam', featured: 1, starts_at: T0, ends_at: T0 + 2 * DAY, voting_ends_at: T0 + 5 * DAY });
  for (const g of ['fg1', 'fg2', 'fg3']) {
    db.sql.prepare("INSERT INTO jam_entries (jam_id, project_id, user_id, version, submitted_at) VALUES ('jam_con', ?, 'creator1', 1, ?)").run(g, T0);
  }
  await JP.createJamPrize(
    env,
    'jam_con',
    { slot_key: 'critic_bronze', recipient_role: 'player', rank_from: 1, rank_to: 1, kind: 'badge', label_i18n: { en: 'Jam Connoisseur' }, config: { mode: 'connoisseur', min_votes: 3, min_seconds_per_game: 120 } },
    T0,
  );
  // Before voting: 0 awarded
  assert.equal((await JP.evaluatePlayerPlayClockBadges(env, 'jam_con', 'teen_player', T0 + 3 * DAY)).awarded.length, 0);
  for (const g of ['fg1', 'fg2', 'fg3']) {
    seedVote(db, 'jam_con', g, 'teen_player', { Fun: 4, Originality: 4 }, { play_seconds: 200 });
  }
  const c1 = await JP.evaluatePlayerPlayClockBadges(env, 'jam_con', 'teen_player', T0 + 3 * DAY);
  assert.equal(c1.awarded.length, 1);
  assert.equal(c1.qualifyingVotes, 3);
});

// ====================================================================================================================
// 9. Cash Claim, Closed-Country Fallback, §7.5 Takedown Hold/Clawback Preserving Innocent Game B, Reinstatement + :v2
// ====================================================================================================================

test('cash claim (license-free), closed-country fallback, §7.5 clawback preserving innocent Game B on Day 2 & Day 30, and reinstatement + :v2', async () => {
  const env = makeEnv();
  const db = env.DB;
  setSetting(db, 'jam_cash_prizes_enabled', true);

  seedUser(db, 'admin', { role: 'admin' });
  // Winner has NO creator license — claiming and withdrawing MUST succeed without buying a license!
  seedUser(db, 'w_uk', { creator: 0 });
  seedUser(db, 'w_cn', { creator: 0 });
  seedUser(db, 'j_ind', { role: 'user' });

  seedProject(db, 'game_jam', 'w_uk', { title: 'Jam Entry A', shelf: 'main', featured: 0 });
  seedProject(db, 'game_innocent', 'w_uk', { title: 'Innocent Game B', shelf: 'main', price_cents: 1200 });
  seedProject(db, 'game_cn', 'w_cn', { title: 'CN Winner', shelf: 'main' });

  // Approved payout profile for w_uk (GB open country)
  db.sql
    .prepare(
      `INSERT INTO payout_profiles (user_id, legal_name, country, tax_form, currency, agreement_version, agreement_accepted_at,
                                    eligibility, eligibility_source, identity_status, tier2_status, tax_status, sanctions_status, submitted_at, updated_at)
       VALUES ('w_uk', 'Alex Creator', 'GB', 'W-8BEN', 'GBP', ?, ?, 'approved', 'review', 'approved', 'approved', 'approved', 'clear', ?, ?)`,
    )
    .run(AGREEMENT_VERSION, T0, T0, T0);

  // Innocent Game B has a cleared £100 (10,000 pence) sale on Day 0
  db.sql
    .prepare(
      `INSERT INTO purchases (id, user_id, project_id, owner_id, price_cents, fee_cents, net_cents, provider, provider_ref, status, created_at, currency)
       VALUES ('pur_b', 'j_ind', 'game_innocent', 'w_uk', 11765, 1765, 10000, 'stripe', 'cs_b', 'paid', ?, 'gbp')`,
    )
    .run(T0 - 20 * DAY);
  db.sql
    .prepare(
      `INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key)
       VALUES ('w_uk', 'sale', 10000, 'pur_b', 'Sale of Innocent Game B', ?, ?, 'gbp', 'sale:pur_b')`,
    )
    .run(T0 - 6 * DAY, T0 - 20 * DAY);

  // Official cash jury jam: voting_ends_at = Day 0, frozen_at = Day 2
  const votingEnd = T0;
  const frozenAt = T0 + 2 * DAY;
  seedJam(db, 'j_fin', 'admin', { featured: 1, judging_mode: 'jury', starts_at: T0 - 5 * DAY, ends_at: T0 - 3 * DAY, voting_ends_at: votingEnd });
  db.sql.prepare("INSERT INTO jam_entries (jam_id, project_id, user_id, version, submitted_at) VALUES ('j_fin', 'game_jam', 'w_uk', 1, ?)").run(T0 - 4 * DAY);
  db.sql.prepare("INSERT INTO jam_entries (jam_id, project_id, user_id, version, submitted_at) VALUES ('j_fin', 'game_cn', 'w_cn', 1, ?)").run(T0 - 4 * DAY);
  db.sql.prepare("INSERT INTO jam_judges (jam_id, user_id, is_independent, added_by, added_at) VALUES ('j_fin', 'j_ind', 1, 'admin', ?)").run(T0 - 5 * DAY);
  db.sql.prepare("INSERT INTO jam_jury_scores (jam_id, project_id, judge_id, criterion, score, at) VALUES ('j_fin', 'game_jam', 'j_ind', 'Fun', 5, ?)").run(T0 + DAY);
  db.sql.prepare("INSERT INTO jam_jury_scores (jam_id, project_id, judge_id, criterion, score, at) VALUES ('j_fin', 'game_jam', 'j_ind', 'Originality', 5, ?)").run(T0 + DAY);
  db.sql.prepare("INSERT INTO jam_jury_scores (jam_id, project_id, judge_id, criterion, score, at) VALUES ('j_fin', 'game_cn', 'j_ind', 'Fun', 4, ?)").run(T0 + DAY);
  db.sql.prepare("INSERT INTO jam_jury_scores (jam_id, project_id, judge_id, criterion, score, at) VALUES ('j_fin', 'game_cn', 'j_ind', 'Originality', 4, ?)").run(T0 + DAY);
  // Cash winners need complete scores from two judges, one independent (owner decision 2026-12-19, review C9).
  seedUser(db, 'j_staff', { role: 'user' });
  db.sql.prepare("INSERT INTO jam_judges (jam_id, user_id, is_independent, added_by, added_at) VALUES ('j_fin', 'j_staff', 0, 'admin', ?)").run(T0 - 5 * DAY);
  for (const [pid, sc] of [['game_jam', 5], ['game_cn', 4]]) {
    for (const crit of ['Fun', 'Originality']) {
      db.sql.prepare("INSERT INTO jam_jury_scores (jam_id, project_id, judge_id, criterion, score, at) VALUES ('j_fin', ?, 'j_staff', ?, ?, ?)").run(pid, crit, sc, T0 + DAY);
    }
  }

  await JP.createJamPrize(env, 'j_fin', { slot_key: 'cash_1_2', rank_from: 1, rank_to: 2, kind: 'cash_gbp', label_i18n: { en: 'Cash Prize' }, amount_pence: 25000 }, T0 - 5 * DAY);
  await JP.createJamPrize(env, 'j_fin', { slot_key: 'spot_1', rank_from: 1, rank_to: 1, kind: 'spotlight', label_i18n: { en: 'Spotlight' }, config: { duration_days: 7 } }, T0 - 5 * DAY);
  await JP.createJamPrize(env, 'j_fin', { slot_key: 'perk_1', rank_from: 1, rank_to: 1, kind: 'assistant_boost', label_i18n: { en: 'Assistant' }, config: { daily_messages: 40, duration_days: 60 } }, T0 - 5 * DAY);

  await JP.freezeJamResults(env, 'j_fin', { actorId: 'admin', now: frozenAt });
  await JP.runJamAwardsTick(env, frozenAt);

  const ukAward = db.sql.prepare("SELECT * FROM jam_awards WHERE user_id = 'w_uk' AND kind = 'cash_gbp'").get();
  const cnAward = db.sql.prepare("SELECT * FROM jam_awards WHERE user_id = 'w_cn' AND kind = 'cash_gbp'").get();

  // Closed-country winner w_cn converts to non-cash fallback package cleanly; the country comes from the payout
  // details (review 2026-12-19 C1), here one saved for CN, where payouts are closed.
  db.sql
    .prepare(
      `INSERT INTO payout_profiles (user_id, legal_name, country, tax_form, currency, agreement_version, agreement_accepted_at, submitted_at, updated_at)
       VALUES ('w_cn', 'Chen Winner', 'CN', 'W-8BEN', 'GBP', ?, ?, ?, ?)`,
    )
    .run(AGREEMENT_VERSION, T0, T0, T0);
  const cnClaim = await JP.claimCashAward(env, 'w_cn', cnAward.id, { rulesAccepted: true, age18Confirmed: true, mfaVerified: true, now: frozenAt });
  assert.equal(cnClaim.status, 'checking');
  assert.equal(cnClaim.can_fallback, true);
  const cnFb = await JP.switchAwardToFallback(env, 'w_cn', cnAward.id, { rulesAccepted: true, age18Confirmed: true, mfaVerified: true, now: frozenAt + 1000 });
  assert.equal(cnFb.status, 'fallback_fulfilled');
  assert.ok(cnFb.granted.length >= 3);
  assert.equal(db.sql.prepare("SELECT creator_plan FROM users WHERE id = 'w_cn'").get().creator_plan, 'lifetime');

  // UK winner claims £250 cash prize WITHOUT owning a creator license
  const claimed = await JP.claimCashAward(env, 'w_uk', ukAward.id, { rulesAccepted: true, age18Confirmed: true, mfaVerified: true, now: frozenAt });
  assert.equal(claimed.status, 'fulfilled');
  // available_at = MAX(voting_ends_at + 14d, frozen_at + 5d) = T0 + 14d
  assert.equal(claimed.available_at, T0 + 14 * DAY);
  assert.equal(claimed.ledger_event_key, `jam_prize:${ukAward.id}`);

  // Verify balanced finance_journal
  const jSum1 = db.sql.prepare('SELECT SUM(amount) AS s FROM finance_journal').get().s;
  assert.equal(jSum1, 0);

  // Day 2: holdProjectJamAwards holds the £250 cash prize -> Innocent Game B's £100 remains 100% available!
  const holdRes = await JP.holdProjectJamAwards(env, 'game_jam', frozenAt + HOUR);
  assert.equal(holdRes.heldCash, 1);
  assert.equal(db.sql.prepare('SELECT status FROM jam_awards WHERE id = ?').get(ukAward.id).status, 'held');
  assert.equal(db.sql.prepare('SELECT evidence_hold FROM creator_ledger WHERE event_key = ?').get(`jam_prize:${ukAward.id}`).evidence_hold, 1);
  const balHeld = await balanceOf(env, 'w_uk', frozenAt + HOUR);
  assert.equal(balHeld.available, 10000, 'Holding jam prize must NEVER freeze Innocent Game B');

  // Day 2: confirmed serious takedown -> clawbackProjectJamAwards executes §7.5 SQL
  const cb1 = await JP.clawbackProjectJamAwards(env, 'game_jam', 'fraud: plagiarised entry', frozenAt + 2 * HOUR);
  assert.equal(cb1.clawedBackCashCount, 1);
  assert.equal(cb1.clawedBackPence, 25000);
  // Original evidence_hold MUST be cleared to 0!
  assert.equal(db.sql.prepare('SELECT evidence_hold FROM creator_ledger WHERE event_key = ?').get(`jam_prize:${ukAward.id}`).evidence_hold, 0);
  // Spotlight & user_perks revoked; projects.featured restored to 0
  assert.equal(db.sql.prepare("SELECT featured FROM projects WHERE id = 'game_jam'").get().featured, 0);
  assert.equal(db.sql.prepare("SELECT COUNT(*) AS n FROM user_perks WHERE user_id = 'w_uk' AND revoked_at IS NULL").get().n, 0);

  // CRITICAL §7.5 INVARIANT: Innocent Game B's £100 is 100% available on BOTH Day 2 AND Day 30!
  const balDay2 = await balanceOf(env, 'w_uk', T0 + 2 * DAY + 3 * HOUR);
  const balDay30 = await balanceOf(env, 'w_uk', T0 + 30 * DAY);
  assert.equal(balDay2.available, 10000, `Day 2 available should be 10000, got ${balDay2.available}`);
  assert.equal(balDay2.total, 10000);
  assert.equal(balDay30.available, 10000, `Day 30 available should be 10000, got ${balDay30.available}`);
  assert.equal(balDay30.total, 10000);
  assert.equal(db.sql.prepare('SELECT SUM(amount) AS s FROM finance_journal').get().s, 0);

  // Reinstatement uses event_key = 'jam_prize_reinstate:' || id, then 2nd clawback uses ':v2' suffix!
  const reinst = await JP.reinstateJamAward(env, ukAward.id, T0 + 20 * DAY);
  assert.equal(reinst.reinstated, true);
  assert.equal(reinst.ledger_event_key, `jam_prize_reinstate:${ukAward.id}`);
  const balReinst = await balanceOf(env, 'w_uk', T0 + 21 * DAY);
  assert.equal(balReinst.total, 35000);
  assert.equal(balReinst.available, 35000);

  const cb2 = await JP.clawbackProjectJamAwards(env, 'game_jam', 'new confirmed evidence', T0 + 22 * DAY);
  assert.equal(cb2.clawedBackCashCount, 1);
  const awardAfterV2 = db.sql.prepare('SELECT status, clawback_event_key FROM jam_awards WHERE id = ?').get(ukAward.id);
  assert.equal(awardAfterV2.status, 'revoked');
  assert.equal(awardAfterV2.clawback_event_key, `jam_prize_clawback:${ukAward.id}:v2`);
  const balAfterV2 = await balanceOf(env, 'w_uk', T0 + 30 * DAY);
  assert.equal(balAfterV2.total, 10000);
  assert.equal(balAfterV2.available, 10000);
  assert.equal(db.sql.prepare('SELECT SUM(amount) AS s FROM finance_journal').get().s, 0);
  // Check all generated notifications, push_outbox, and email_outbox rows contain ZERO vendor names
  for (const r of db.sql.prepare('SELECT data FROM notifications').all()) {
    assert.doesNotMatch(String(r.data), VENDOR_RE);
  }
  for (const r of db.sql.prepare('SELECT payload_json FROM push_outbox').all()) {
    assert.doesNotMatch(String(r.payload_json), VENDOR_RE);
    const payload = JSON.parse(String(r.payload_json));
    for (const lang of PUSH_LANGS) {
      const note = noteFor(payload, lang);
      assert.ok(note && note.title, `push-core noteFor returned null for ${payload.kind} (${lang})`);
      assert.doesNotMatch(`${note.title}\n${note.body}`, VENDOR_RE);
    }
  }
  for (const r of db.sql.prepare('SELECT subject, text, html FROM email_outbox').all()) {
    assert.doesNotMatch(`${r.subject}\n${r.text}\n${r.html}`, VENDOR_RE);
  }
});

// ====================================================================================================================
// 10. Serial Judge Cron Lifecycle, Partial-Withdrawal Hold, Post-Payout Offset, Claim Expiry & Prize License Clawback
// ====================================================================================================================

test('runJamJudgeTick locks versions/members, auto-freezes community jams, routes official jury jams to jury_review, and honors lease', async () => {
  const env = makeEnv();
  const db = env.DB;
  seedUser(db, 'admin', { role: 'admin' });
  seedUser(db, 'host_c', { creator: 1 });
  seedUser(db, 'dev1', { creator: 1 });
  seedUser(db, 'mate1');
  seedProject(db, 'p_comm', 'dev1', { live_version: 3 });
  seedProject(db, 'p_off', 'dev1', { live_version: 2 });
  db.sql
    .prepare("INSERT INTO project_members (project_id, user_id, role, added_by, created_at, updated_at) VALUES ('p_comm', 'mate1', 'write', 'dev1', ?, ?)")
    .run(T0, T0);

  // Community jam (featured=0, audit_hours=0)
  seedJam(db, 'j_comm', 'host_c', { featured: 0, allow_free_entry: 0, judging_mode: 'community', audit_hours: 0, starts_at: T0, ends_at: T0 + 2 * DAY, voting_ends_at: T0 + 5 * DAY });
  db.sql.prepare("INSERT INTO jam_entries (jam_id, project_id, user_id, version, submitted_at) VALUES ('j_comm', 'p_comm', 'dev1', 3, ?)").run(T0 + HOUR);
  for (let i = 1; i <= 3; i++) {
    seedUser(db, `vc_${i}`);
    seedPlay(db, `pc_${i}`, 'p_comm', `vc_${i}`, 60);
    seedVote(db, 'j_comm', 'p_comm', `vc_${i}`, { Fun: 4, Originality: 5 }, { play_seconds: 60 });
  }

  // Official jury jam with 48h audit window
  seedJam(db, 'j_off', 'admin', { featured: 1, judging_mode: 'jury', audit_hours: 48, starts_at: T0, ends_at: T0 + 2 * DAY, voting_ends_at: T0 + 5 * DAY });
  db.sql.prepare("INSERT INTO jam_entries (jam_id, project_id, user_id, version, submitted_at) VALUES ('j_off', 'p_off', 'dev1', 2, ?)").run(T0 + HOUR);

  // Lease contention check
  const l = await acquire(env, JP.JAM_JUDGE_LEASE, 60_000, 'busy');
  assert.ok(l);
  assert.equal((await JP.runJamJudgeTick(env, T0 + 3 * DAY)).locked, 1);
  db.sql.prepare('DELETE FROM job_locks WHERE name = ?').run(JP.JAM_JUDGE_LEASE);

  // At ends_at + 1d: locks locked_version & locked_members_json
  const t1 = await JP.runJamJudgeTick(env, T0 + 3 * DAY);
  assert.equal(t1.entriesLocked, 2);
  const lockedRow = db.sql.prepare("SELECT locked_version, locked_members_json FROM jam_entries WHERE jam_id = 'j_comm' AND project_id = 'p_comm'").get();
  assert.equal(lockedRow.locked_version, 3);
  assert.deepEqual(JSON.parse(lockedRow.locked_members_json), ['dev1', 'mate1']);

  // At voting_ends_at + 1h: community jam auto-freezes; official jury jam enters 'auditing'
  const t2 = await JP.runJamJudgeTick(env, T0 + 5 * DAY + HOUR);
  assert.equal(t2.autoFrozen, 1);
  assert.equal(t2.audited, 1);
  assert.equal(db.sql.prepare("SELECT results_status FROM jams WHERE id = 'j_comm'").get().results_status, 'frozen');
  assert.equal(db.sql.prepare("SELECT results_status FROM jams WHERE id = 'j_off'").get().results_status, 'auditing');

  // After 48h audit window: official jury jam transitions to 'jury_review' (NEVER auto-freezes!)
  const t3 = await JP.runJamJudgeTick(env, T0 + 7 * DAY + HOUR);
  assert.equal(t3.toJury, 1);
  assert.equal(db.sql.prepare("SELECT results_status FROM jams WHERE id = 'j_off'").get().results_status, 'jury_review');
});

test('partial-withdrawal hold_free_pence, post-withdrawal clawback offset, 60-day claim expiry, and prize license clawback preserving paid license', async () => {
  const env = makeEnv();
  const db = env.DB;
  setSetting(db, 'jam_cash_prizes_enabled', true);

  seedUser(db, 'admin', { role: 'admin' });
  seedUser(db, 'c_mix', { creator: 1, creator_plan: 'term', creator_until: T0 + 365 * DAY });
  seedUser(db, 'c_exp', { creator: 0 });
  seedUser(db, 'j_i');
  seedProject(db, 'g_mix', 'c_mix', { shelf: 'main' });
  seedProject(db, 'g_exp', 'c_exp', { shelf: 'main' });

  // Paid 365-day term license for c_mix
  db.sql
    .prepare(
      "INSERT INTO payments (id, user_id, kind, amount_cents, provider, provider_ref, status, plan, expires_at, duration_days, created_at, currency) VALUES ('pay_paid', 'c_mix', 'creator_fee', 1000, 'stripe', 'cs_paid', 'paid', 'term', ?, 365, ?, 'gbp')",
    )
    .run(T0 + 365 * DAY, T0);

  // Approved payout profile for c_mix
  db.sql
    .prepare(
      `INSERT INTO payout_profiles (user_id, legal_name, country, tax_form, currency, agreement_version, agreement_accepted_at,
                                    eligibility, eligibility_source, identity_status, tier2_status, tax_status, sanctions_status, submitted_at, updated_at)
       VALUES ('c_mix', 'Sam Dev', 'GB', 'W-8BEN', 'GBP', ?, ?, 'approved', 'review', 'approved', 'approved', 'approved', 'clear', ?, ?)`,
    )
    .run(AGREEMENT_VERSION, T0, T0, T0);

  // Official jury jam using Plackett-Luce rankings (testing jam_jury_rankings freeze path!)
  seedJam(db, 'j_pl', 'admin', { featured: 1, judging_mode: 'jury', starts_at: T0 - 5 * DAY, ends_at: T0 - 3 * DAY, voting_ends_at: T0 });
  db.sql.prepare("INSERT INTO jam_entries (jam_id, project_id, user_id, version, submitted_at) VALUES ('j_pl', 'g_mix', 'c_mix', 1, ?)").run(T0 - 4 * DAY);
  db.sql.prepare("INSERT INTO jam_entries (jam_id, project_id, user_id, version, submitted_at) VALUES ('j_pl', 'g_exp', 'c_exp', 1, ?)").run(T0 - 4 * DAY);
  db.sql.prepare("INSERT INTO jam_judges (jam_id, user_id, is_independent, added_by, added_at) VALUES ('j_pl', 'j_i', 1, 'admin', ?)").run(T0 - 5 * DAY);
  db.sql.prepare("INSERT INTO jam_jury_rankings (jam_id, batch_id, judge_id, project_id, rank_pos, at) VALUES ('j_pl', 'r2:final', 'j_i', 'g_mix', 1, ?)").run(T0 + DAY);
  db.sql.prepare("INSERT INTO jam_jury_rankings (jam_id, batch_id, judge_id, project_id, rank_pos, at) VALUES ('j_pl', 'r2:final', 'j_i', 'g_exp', 2, ?)").run(T0 + DAY);
  // A second judge ranks both entries too (owner decision 2026-12-19, review C9: two judges per cash winner).
  seedUser(db, 'j_s2');
  db.sql.prepare("INSERT INTO jam_judges (jam_id, user_id, is_independent, added_by, added_at) VALUES ('j_pl', 'j_s2', 0, 'admin', ?)").run(T0 - 5 * DAY);
  db.sql.prepare("INSERT INTO jam_jury_rankings (jam_id, batch_id, judge_id, project_id, rank_pos, at) VALUES ('j_pl', 'r2:final', 'j_s2', 'g_mix', 1, ?)").run(T0 + DAY);
  db.sql.prepare("INSERT INTO jam_jury_rankings (jam_id, batch_id, judge_id, project_id, rank_pos, at) VALUES ('j_pl', 'r2:final', 'j_s2', 'g_exp', 2, ?)").run(T0 + DAY);

  await JP.createJamPrize(env, 'j_pl', { slot_key: 'cash_pl', rank_from: 1, rank_to: 2, kind: 'cash_gbp', label_i18n: { en: 'PL Cash' }, amount_pence: 25000 }, T0 - 5 * DAY);
  await JP.createJamPrize(env, 'j_pl', { slot_key: 'lic_pl', rank_from: 1, rank_to: 1, kind: 'license_term', label_i18n: { en: 'Bonus Year' }, config: { duration_days: 365 } }, T0 - 5 * DAY);

  await JP.freezeJamResults(env, 'j_pl', { actorId: 'admin', now: T0 + 2 * DAY });
  await JP.runJamAwardsTick(env, T0 + 2 * DAY);

  // c_mix now has stacked 730 days (365 paid + 365 prize)
  const afterStack = db.sql.prepare("SELECT creator, creator_plan, creator_until FROM users WHERE id = 'c_mix'").get();
  assert.equal(afterStack.creator, 1);
  assert.ok(afterStack.creator_until >= T0 + 700 * DAY, `Expected stacked ~730d, got ${afterStack.creator_until}`);

  // c_mix claims £250 cash prize (clears at Day 14)
  const mixCash = db.sql.prepare("SELECT * FROM jam_awards WHERE user_id = 'c_mix' AND kind = 'cash_gbp'").get();
  await JP.claimCashAward(env, 'c_mix', mixCash.id, { rulesAccepted: true, age18Confirmed: true, mfaVerified: true, now: T0 + 2 * DAY });

  // Simulate £100 partial prize withdrawal on Day 15 (payout_kind = 'prize')
  db.sql
    .prepare(
      `INSERT INTO payouts (id, user_id, amount_pence, withholding_pence, net_pence, status, recipient_id, target_currency, requested_at, funded_at, updated_at, payout_kind, award_id)
       VALUES ('po_pr1', 'c_mix', 10000, 0, 10000, 'sent', 'r1', 'GBP', ?, ?, ?, 'prize', ?)`,
    )
    .run(T0 + 15 * DAY, T0 + 15 * DAY, T0 + 15 * DAY, mixCash.id);
  db.sql
    .prepare(
      "INSERT INTO creator_ledger (user_id, kind, amount_cents, ref, note, available_at, created_at, currency, event_key) VALUES ('c_mix', 'payout', -10000, 'po_pr1', 'Prize payout', ?, ?, 'gbp', 'payout:po_pr1')",
    )
    .run(T0 + 15 * DAY, T0 + 15 * DAY);

  // holdProjectJamAwards computes exact hold_free_pence = 10000 (£100 withdrawn out of £250)
  await JP.holdProjectJamAwards(env, 'g_mix', T0 + 16 * DAY);
  assert.equal(db.sql.prepare('SELECT hold_free_pence FROM jam_awards WHERE id = ?').get(mixCash.id).hold_free_pence, 10000);

  // Confirmed clawback on Day 17: produces £100 offset (total = -10000) AND revokes ONLY the prize license, preserving the paid 365-day license!
  const cb = await JP.clawbackProjectJamAwards(env, 'g_mix', 'infringing', T0 + 17 * DAY);
  assert.equal(cb.clawedBackCashCount, 1);
  assert.equal(cb.revokedLicenses, 1);
  const balOff = await balanceOf(env, 'c_mix', T0 + 18 * DAY);
  assert.equal(balOff.total, -10000);
  assert.equal(balOff.offset, 10000);
  assert.equal(balOff.available, 0);

  const afterRevLic = db.sql.prepare("SELECT creator, creator_plan, creator_until FROM users WHERE id = 'c_mix'").get();
  assert.equal(afterRevLic.creator, 1, 'Paid term license MUST survive prize license revocation');
  assert.equal(afterRevLic.creator_plan, 'term');
  assert.equal(afterRevLic.creator_until, T0 + 365 * DAY);

  // c_exp never claimed within 60 days -> runJamAwardsTick marks it expired!
  const expCash = db.sql.prepare("SELECT id FROM jam_awards WHERE user_id = 'c_exp' AND kind = 'cash_gbp'").get();
  const expTick = await JP.runJamAwardsTick(env, T0 + 65 * DAY);
  assert.equal(expTick.expired, 1);
  assert.equal(db.sql.prepare('SELECT status FROM jam_awards WHERE id = ?').get(expCash.id).status, 'expired');
});

// ====================================================================================================================
// 11. Zero Vendor Names in User-Facing Copy
// ====================================================================================================================

test('src/jam-prizes.ts contains zero vendor names in string literals', () => {
  const src = readFileSync(new URL('../src/jam-prizes.ts', import.meta.url), 'utf8');
  // Strip single-line comments and check string literals
  const noComments = src.replace(/^\s*\/\/.*$/gm, '');
  const literals = [...noComments.matchAll(/'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`|"((?:[^"\\\n]|\\.)*)"/g)].map(
    (m) => m[1] ?? m[2] ?? m[3],
  );
  const hits = literals.filter((s) => VENDOR_RE.test(s));
  assert.deepEqual(hits, [], `Vendor name leaked in src/jam-prizes.ts string literals: ${hits.join(', ')}`);
});


// ====================================================================================================================
// Regression tests (award worker progress, fallback checks, player cash, hold suspension, key idempotency)
// ====================================================================================================================

function seedPrize(db, id, jamId, kind, opts = {}) {
  db.sql
    .prepare(
      `INSERT INTO jam_prizes (id, jam_id, slot_key, track, recipient_role, rank_from, rank_to, kind, label_i18n, amount_pence, config_json, created_at)
       VALUES (?, ?, ?, 'overall', ?, 1, 1, ?, '{"en":"Prize"}', ?, ?, ?)`,
    )
    .run(id, jamId, id, opts.role || 'creator', kind, opts.amount_pence ?? 0, JSON.stringify(opts.config || {}), T0);
}

function seedAward(db, id, prizeId, jamId, userId, kind, opts = {}) {
  db.sql
    .prepare(
      `INSERT INTO jam_awards (id, jam_id, prize_id, project_id, user_id, recipient_role, rank, kind, amount_pence, config_json, status, claim_due_at, claimed_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      jamId,
      prizeId,
      opts.project_id === undefined ? null : opts.project_id,
      userId,
      opts.role || (opts.project_id ? 'creator' : 'player'),
      kind,
      opts.amount_pence ?? 0,
      JSON.stringify(opts.config || {}),
      opts.status || 'pending',
      opts.claim_due_at ?? null,
      opts.claimed_at ?? null,
      opts.created_at ?? T0,
      opts.updated_at ?? T0,
    );
}

test('award worker always makes progress: held, not-yet-due and deferred rows never starve the rest (regression)', async () => {
  const env = makeEnv();
  const db = env.DB;
  // commercial promos stay off, so every commission_promo award is deferred
  seedUser(db, 'admin', { role: 'admin' });
  seedUser(db, 'u_w', { creator: 1 });
  seedProject(db, 'g_w', 'u_w', { shelf: 'main' });
  seedJam(db, 'j_w', 'admin', { featured: 1, results_status: 'frozen' });
  seedPrize(db, 'p_comm', 'j_w', 'commission_promo', { config: { commission_bps: 500 } });
  seedPrize(db, 'p_badge', 'j_w', 'badge');
  seedPrize(db, 'p_cash', 'j_w', 'cash_gbp', { amount_pence: 25000 });
  seedPrize(db, 'p_held', 'j_w', 'badge');
  for (let i = 0; i < 60; i++) {
    seedAward(db, `aw_held_${i}`, 'p_held', 'j_w', `u_h${i}`, 'badge', { status: 'held', updated_at: T0 - 1000 + i });
    seedAward(db, `aw_wait_${i}`, 'p_cash', 'j_w', `u_c${i}`, 'cash_gbp', { status: 'awaiting_claim', amount_pence: 25000, claim_due_at: T0 + 30 * DAY, updated_at: T0 - 900 + i });
    seedAward(db, `aw_def_${i}`, 'p_comm', 'j_w', 'u_w', 'commission_promo', { project_id: `g_def_${i}`, role: 'creator', updated_at: T0 - 800 + i });
    seedProject(db, `g_def_${i}`, 'u_w', { shelf: 'main' });
  }
  seedAward(db, 'aw_badge', 'p_badge', 'j_w', 'u_w', 'badge', { project_id: 'g_w', role: 'creator', updated_at: T0 - 1 });
  seedAward(db, 'aw_due', 'p_cash', 'j_w', 'u_due', 'cash_gbp', { status: 'awaiting_claim', amount_pence: 25000, claim_due_at: T0 - DAY, updated_at: T0 });

  const first = await JP.runJamAwardsTick(env, T0 + HOUR, 50);
  assert.equal(first.processed, 50);
  assert.equal(first.deferred, 50, 'only rows with work are picked: held and not-yet-due rows are skipped');
  const second = await JP.runJamAwardsTick(env, T0 + 2 * HOUR, 50);
  assert.equal(db.sql.prepare("SELECT status FROM jam_awards WHERE id = 'aw_badge'").get().status, 'fulfilled');
  assert.equal(db.sql.prepare("SELECT status FROM jam_awards WHERE id = 'aw_due'").get().status, 'expired');
  assert.equal(second.expired, 1);
  assert.equal(db.sql.prepare("SELECT COUNT(*) AS n FROM jam_awards WHERE status = 'held'").get().n, 60);
  assert.equal(db.sql.prepare("SELECT COUNT(*) AS n FROM jam_awards WHERE status = 'awaiting_claim'").get().n, 60);
  // the deferred rows went to the back of the queue
  assert.equal(db.sql.prepare("SELECT COUNT(*) AS n FROM jam_awards WHERE id LIKE 'aw_def_%' AND updated_at >= ?").get(T0 + HOUR).n, 60);
});

test('cash award fallback uses the profile country and the same account, sanctions and risk checks as the cash claim (regression)', async () => {
  const env = makeEnv();
  const db = env.DB;
  setSetting(db, 'jam_cash_prizes_enabled', true);
  seedUser(db, 'admin', { role: 'admin' });
  seedJam(db, 'j_fb', 'admin', { featured: 1, judging_mode: 'jury', results_status: 'frozen' });
  seedPrize(db, 'p_fb', 'j_fb', 'cash_gbp', { amount_pence: 25000 });
  const profile = (uid, country, sanctions = 'clear') =>
    db.sql
      .prepare(
        `INSERT INTO payout_profiles (user_id, legal_name, country, tax_form, currency, agreement_version, agreement_accepted_at,
                                      eligibility, eligibility_source, identity_status, tier2_status, tax_status, sanctions_status, submitted_at, updated_at)
         VALUES (?, 'Pat Winner', ?, 'W-8BEN', 'GBP', ?, ?, 'approved', 'review', 'approved', 'approved', 'approved', ?, ?, ?)`,
      )
      .run(uid, country, AGREEMENT_VERSION, T0, sanctions, T0, T0);
  const winner = (uid, opts = {}) => {
    seedUser(db, uid, { status: opts.status });
    seedProject(db, `g_${uid}`, uid, { shelf: 'main' });
    seedAward(db, `aw_${uid}`, 'p_fb', 'j_fb', uid, 'cash_gbp', {
      project_id: `g_${uid}`,
      amount_pence: 25000,
      status: opts.awardStatus || 'checking',
      claim_due_at: T0 + 30 * DAY,
      claimed_at: T0,
    });
  };
  const code = async (uid, country) => {
    try {
      await JP.switchAwardToFallback(env, uid, `aw_${uid}`, { country, now: T0 + HOUR, mfaVerified: true, rulesAccepted: true, age18Confirmed: true });
      return 'ok';
    } catch (e) {
      return e.code || e.message;
    }
  };

  // GB profile: a client-sent closed country does not override it
  winner('u_gb');
  profile('u_gb', 'GB');
  assert.equal(await code('u_gb', 'CN'), 'payout_country_open');
  // no profile: the client's country is never used; the winner adds payout details first (review 2026-12-19 C1)
  winner('u_noprof_gb');
  assert.equal(await code('u_noprof_gb', 'GB'), 'payout_profile_required');
  // sanctions review on the profile
  winner('u_sx');
  profile('u_sx', 'CN', 'review');
  assert.equal(await code('u_sx', 'CN'), 'sanctions_review');
  // a risk case at L4 (or any restricting level)
  winner('u_l4');
  profile('u_l4', 'CN');
  db.sql.prepare("INSERT INTO risk_cases (creator_id, level, level_since, manual_level, updated_at) VALUES ('u_l4', 0, ?, 4, ?)").run(T0, T0);
  assert.equal(await code('u_l4', 'CN'), 'risk_review');
  // a suspended account
  winner('u_susp', { status: 'suspended' });
  profile('u_susp', 'CN');
  assert.equal(await code('u_susp', 'CN'), 'account_suspended');
  for (const uid of ['u_gb', 'u_noprof_gb', 'u_sx', 'u_l4', 'u_susp']) {
    assert.notEqual(db.sql.prepare('SELECT status FROM jam_awards WHERE id = ?').get(`aw_${uid}`).status, 'fallback_fulfilled');
  }
  // cash prizes switched off: no conversion either
  winner('u_cn');
  profile('u_cn', 'CN');
  setSetting(db, 'jam_cash_prizes_enabled', false);
  assert.notEqual(await code('u_cn', 'CN'), 'ok');
  setSetting(db, 'jam_cash_prizes_enabled', true);
  // a closed-country winner in good standing still converts
  assert.equal(await code('u_cn', 'CN'), 'ok');
  assert.equal(db.sql.prepare("SELECT status FROM jam_awards WHERE id = 'aw_u_cn'").get().status, 'fallback_fulfilled');
});

test('cash prizes cannot be configured or frozen for players (regression)', async () => {
  const env = makeEnv();
  const db = env.DB;
  setSetting(db, 'jam_cash_prizes_enabled', true);
  seedUser(db, 'admin', { role: 'admin' });
  seedUser(db, 'j_ind');
  seedUser(db, 'u_pl');
  seedJam(db, 'j_pc', 'admin', { featured: 1, judging_mode: 'jury', voting_ends_at: T0 });
  db.sql.prepare("INSERT INTO jam_judges (jam_id, user_id, is_independent, added_by, added_at) VALUES ('j_pc', 'j_ind', 1, 'admin', ?)").run(T0 - DAY);
  await assert.rejects(
    JP.createJamPrize(env, 'j_pc', { slot_key: 'pcash', recipient_role: 'player', rank_from: 1, rank_to: 1, kind: 'cash_gbp', label_i18n: { en: 'Cash' }, amount_pence: 25000 }, T0),
    (e) => e.code === 'cash_requires_jury',
  );
  // a row that got in anyway is refused at freeze, before any award is made
  seedPrize(db, 'p_pcash', 'j_pc', 'cash_gbp', { role: 'player', amount_pence: 25000 });
  await assert.rejects(
    JP.freezeJamResults(env, 'j_pc', { actorId: 'admin', now: T0 + DAY, playerWinners: { p_pcash: ['u_pl'] } }),
    (e) => e.code === 'cash_requires_jury',
  );
  assert.equal(db.sql.prepare("SELECT COUNT(*) AS n FROM jam_awards WHERE jam_id = 'j_pc'").get().n, 0);
});

test('holding a fulfilled non-cash award suspends what it granted and reinstating puts it back (regression)', async () => {
  const env = makeEnv();
  const db = env.DB;
  seedUser(db, 'admin', { role: 'admin' });
  seedUser(db, 'u_nc', { creator: 0 });
  seedProject(db, 'g_nc', 'u_nc', { shelf: 'main', featured: 0 });
  seedJam(db, 'j_h', 'admin', { featured: 1, results_status: 'frozen' });
  seedPrize(db, 'p_spot', 'j_h', 'spotlight', { config: { duration_days: 7 } });
  seedPrize(db, 'p_asst', 'j_h', 'assistant_boost');
  seedPrize(db, 'p_lic', 'j_h', 'license_term');
  seedAward(db, 'aw_spot', 'p_spot', 'j_h', 'u_nc', 'spotlight', { project_id: 'g_nc', config: { duration_days: 7 } });
  seedAward(db, 'aw_asst', 'p_asst', 'j_h', 'u_nc', 'assistant_boost', { project_id: 'g_nc', config: { daily_messages: 40, duration_days: 60 } });
  seedAward(db, 'aw_lic', 'p_lic', 'j_h', 'u_nc', 'license_term', { project_id: 'g_nc', config: { duration_days: 365 } });
  await JP.runJamAwardsTick(env, T0 + HOUR);
  const st = (id) => db.sql.prepare('SELECT status FROM jam_awards WHERE id = ?').get(id).status;
  assert.deepEqual(['aw_spot', 'aw_asst', 'aw_lic'].map(st), ['fulfilled', 'fulfilled', 'fulfilled']);
  const featured = () => db.sql.prepare("SELECT featured FROM projects WHERE id = 'g_nc'").get().featured;
  const livePromo = () => db.sql.prepare("SELECT COUNT(*) AS n FROM project_promos WHERE award_id = 'aw_spot' AND revoked_at IS NULL AND status = 'active'").get().n;
  const livePerk = () => db.sql.prepare("SELECT COUNT(*) AS n FROM user_perks WHERE award_id = 'aw_asst' AND revoked_at IS NULL").get().n;
  const licPaid = () => db.sql.prepare("SELECT COUNT(*) AS n FROM payments WHERE provider_ref = 'jam_award:aw_lic' AND status = 'paid'").get().n;
  assert.equal(featured(), 1);
  assert.equal(livePromo(), 1);
  assert.equal(livePerk(), 1);
  assert.equal(licPaid(), 1);

  const at = T0 + 2 * HOUR;
  for (const id of ['aw_spot', 'aw_asst', 'aw_lic']) assert.equal((await JP.holdSingleJamAward(env, id, 'review', at)).held, true);
  assert.equal(featured(), 0);
  assert.equal(livePromo(), 0);
  assert.equal(livePerk(), 0);
  assert.equal(licPaid(), 0);
  assert.notEqual(db.sql.prepare("SELECT creator FROM users WHERE id = 'u_nc'").get().creator, 1);

  for (const id of ['aw_spot', 'aw_asst', 'aw_lic']) assert.equal((await JP.reinstateJamAward(env, id, T0 + 3 * HOUR)).status, 'fulfilled');
  assert.equal(featured(), 1);
  assert.equal(livePromo(), 1);
  assert.equal(livePerk(), 1);
  assert.equal(licPaid(), 1);
  assert.equal(db.sql.prepare("SELECT creator FROM users WHERE id = 'u_nc'").get().creator, 1);
  assert.equal(JSON.parse(db.sql.prepare("SELECT evidence_json FROM jam_awards WHERE id = 'aw_spot'").get().evidence_json).hold_suspended, undefined);
});

test('a game key award retried after a stop reuses the key it already made (regression)', async () => {
  const env = makeEnv();
  const db = env.DB;
  seedUser(db, 'admin', { role: 'admin' });
  seedUser(db, 'u_owner', { creator: 1 });
  seedUser(db, 'u_player');
  seedProject(db, 'g_key', 'u_owner', { price_cents: 999, shelf: 'main' });
  seedJam(db, 'j_k', 'admin', { featured: 1, results_status: 'frozen' });
  seedPrize(db, 'p_key', 'j_k', 'game_key', { role: 'player', config: { key_project_id: 'g_key' } });
  seedAward(db, 'aw_key', 'p_key', 'j_k', 'u_player', 'game_key', { config: { key_project_id: 'g_key' } });
  // the key was made, then the worker stopped before saving it on the award
  db.sql
    .prepare("INSERT INTO coupons (id, project_id, code, kind, max_uses, uses, batch, note, created_at) VALUES ('key_x', 'g_key', 'ABCDEFGHJKLMNPQ', 'key', 1, 0, 'kb_x', 'Official event award aw_key', ?)")
    .run(T0);
  const award = db.sql.prepare("SELECT * FROM jam_awards WHERE id = 'aw_key'").get();
  const res = await JP.fulfillPendingAward(env, { ...award }, T0 + HOUR);
  assert.equal(res.status, 'fulfilled');
  assert.equal(db.sql.prepare("SELECT COUNT(*) AS n FROM coupons WHERE project_id = 'g_key' AND kind = 'key'").get().n, 1);
  const ev = JSON.parse(db.sql.prepare("SELECT evidence_json FROM jam_awards WHERE id = 'aw_key'").get().evidence_json);
  assert.equal(ev.redeem_key, 'ABCDE-FGHJK-LMNPQ');
  assert.equal(ev.key_batch, 'kb_x');
});
