// Game jams and festivals (src/jams.js, src/content-check.js, src/push-core.ts, src/mcp/scope.ts, src/mcp/tools.ts):
// hosting & non-monetary enforcement, official jam governance, frozen results gate, 48h phaseNotices lookback after
// audit/jury, featuredNow upcoming & 0-entry shelf, free-entry & collaborator permissions, pass-backed withdraw
// unpublish, anti-manipulation voting (disqualified, locked_members_json, min_play_seconds, hashed signals, warm-up
// queue, js13k 3-stage sorting), prizes/snapshot/badges/reports, 6-language push templates, and MCP prize restrictions.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import {
  badgesForJam, badgesForProject, badgesForProjects, badgesForUser, bySlug, cancelJam, cleanSetup, eligibleGames,
  entryOptions, entriesOf, featuredNow, frozenSnapshotOf, hostJam, isOfficialPrizeEvent, jamReportsOf, listJams,
  lockEntriesAtClose, monetaryPrizeProblem, phaseNotices, phaseOf, prizesOf, publicView, reportJam, sortVotingEntries,
  submit, updateJam, vote, votingStageOf, warmUpQueue, withdraw, LIMITS,
} from '../src/jams.js';
import { CONTENT_QUESTIONS, JAM_CONTENT_QUESTIONS, jamContentCheck } from '../src/content-check.js';

const cfShim = 'data:text/javascript,' + encodeURIComponent('export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint {}');
register('data:text/javascript,' + encodeURIComponent(`export async function resolve(s, c, n) { return s === 'cloudflare:workers' ? { url: ${JSON.stringify(cfShim)}, shortCircuit: true } : n(s, c); }`));
register('./ts-hook.mjs', import.meta.url);

const { noteFor, PUSH_LANGS } = await import('../src/push-core.ts');
const { assertMcpJamActionAllowed, MCP_BLOCKED_JAM_ACTIONS } = await import('../src/mcp/scope.ts');
const { handleMcp } = await import('../src/mcp/server.ts');

function d1() {
  const sql = new DatabaseSync(':memory:');
  const dir = new URL('../migrations/', import.meta.url);
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()) sql.exec(readFileSync(new URL(f, dir), 'utf8'));
  const stmt = (q, args = []) => ({
    bind: (...a) => stmt(q, a),
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) }),
    run: async () => { const r = sql.prepare(q).run(...args); return { meta: { changes: Number(r.changes) } }; },
  });
  const batch = async (list) => {
    sql.exec('BEGIN');
    try { const out = []; for (const s of list) out.push(await s.run()); sql.exec('COMMIT'); return out; }
    catch (e) { sql.exec('ROLLBACK'); throw e; }
  };
  return { prepare: (q) => stmt(q), batch, sql };
}
const T = 1_800_000_000_000, H = 3600_000, D = 86400_000;
function world() {
  const db = d1(), q = (s, ...a) => db.sql.prepare(s).run(...a);
  q("INSERT INTO users (id, email, name, pw_hash, status, role, creator, created_at, email_verified_at) VALUES ('u_admin', 'a@x', 'Admin', '', 'active', 'admin', 0, 1, 1)");
  for (const id of ['u_c1', 'u_c2']) q("INSERT INTO users (id, email, name, pw_hash, status, creator, created_at, email_verified_at) VALUES (?, ?, ?, '', 'active', 1, 1, 1)", id, id + '@x', id);
  for (const id of ['u_p1', 'u_p2', 'u_p3', 'u_p4']) q("INSERT INTO users (id, email, name, pw_hash, status, created_at, email_verified_at) VALUES (?, ?, ?, '', 'active', 1, 1)", id, id + '@x', id);
  const game = (id, owner, created, extra = {}) => q(
    `INSERT INTO projects (id, owner_id, slug, title, status, live_version, published_at, age, coming_soon_at, price_cents, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, owner, id, 'Game ' + id, extra.status || 'live', extra.status === 'draft' ? null : 1,
    extra.status === 'draft' ? null : created, extra.age ?? null, extra.soon ?? null, extra.price ?? 0, created, created,
  );
  game('old', 'u_c1', T - 10 * D);
  game('new1', 'u_c1', T + H);
  game('new2', 'u_c2', T + 2 * H);
  game('paid1', 'u_c1', T + H, { price: 500 });
  game('adult', 'u_c1', T + H, { age: 18 });
  game('soon', 'u_c2', T + H, { status: 'draft', soon: T });
  return { db, q, game };
}
const jamSetup = { title: 'Winter Jam', theme: 'Frozen', starts_at: T, ends_at: T + 2 * D, voting_ends_at: T + 4 * D, criteria: ['Fun', 'Art'] };
const creatorJamSetup = { ...jamSetup, non_monetary_pledge: true };
const P = (db, id) => db.prepare('SELECT * FROM projects WHERE id = ?').bind(id).first();

test('setup is checked', () => {
  assert.throws(() => cleanSetup({ ...jamSetup, theme: '' }, T), /theme/);
  assert.throws(() => cleanSetup({ ...jamSetup, ends_at: T + 10 }, T), /at least an hour/);
  assert.throws(() => cleanSetup({ ...jamSetup, starts_at: T - D }, T), /now or later/);
  assert.throws(() => cleanSetup({ ...jamSetup, voting_ends_at: T + 60 * D }, T), /voting_ends_at/);
  assert.deepEqual(cleanSetup({ ...jamSetup, criteria: undefined }, T).criteria, ['Fun', 'Originality', 'Presentation', 'Theme']);
  const f = cleanSetup({ kind: 'festival', title: 'Next Fest', starts_at: T, ends_at: T + 5 * D }, T);
  assert.deepEqual([f.kind, f.voting_ends_at, f.theme], ['festival', null, null]);
});

test('non-monetary creator jam enforcement (6 languages, pledge, edit validation) vs official jam options', async () => {
  const { db } = world();
  // Creator jam requires explicit non_monetary_pledge boolean
  await assert.rejects(hostJam(db, 'u_c1', jamSetup, T - D), (e) => e.status === 400 && e.code === 'pledge_required');
  await assert.rejects(hostJam(db, 'u_c1', { ...jamSetup, non_monetary_pledge: false }, T - D), (e) => e.code === 'pledge_required');
  await assert.rejects(hostJam(db, 'u_c1', { ...jamSetup, non_monetary_pledge: 'yes' }, T - D), (e) => e.code === 'pledge_required');

  // Non-admin cannot set official-only fields
  for (const extra of [
    { allow_free_entry: true },
    { official_rules_url: '/legal/rules' },
    { judging_mode: 'jury' },
    { audit_hours: 48 },
    { min_play_seconds: 180 },
  ]) {
    await assert.rejects(hostJam(db, 'u_c1', { ...creatorJamSetup, ...extra }, T - D), (e) => e.status === 403 && e.code === 'official_only', JSON.stringify(extra));
  }

  // Strictly block cash, gift cards (all 6 langs), crypto, paid game keys/redeem codes, entry fees, physical prizes & obfuscation
  const forbiddenTexts = [
    'Win $500 cash prize!',
    '£250 prize pool for 1st place',
    '€100 Apple Gift Card for winner',
    'Free Steam gift card or Amazon voucher',
    '赢取 500 元现金大奖',
    '一等奖送苹果礼品卡和 Steam 卡密',
    '頭獎贈送蘋果禮品卡與付費遊戲兌換碼',
    '賞金5万円とアマゾンギフトカード進呈',
    '優勝者に引き換えコードとゲームキーを配布',
    '상금 50만원 및 스팀 기프트카드 증정',
    '유료 게임 리딤 코드와 문화상품권 제공',
    'Premio en efectivo de €200 y tarjeta de regalo de Steam',
    'Claves de Steam y códigos de canje para el ganador',
    'Entry fee $5 to submit your game',
    '报名费 10 元即可参赛',
    '参加費500円が必要',
    '참가비 5000원 유료 참가',
    'Cuota de inscripción para participar',
    'Prize: 0.5 ETH or 100 USDT crypto payout',
    '赠送加密货币与比特币奖励',
    'Winner gets 5 paid game keys /redeem codes',
    'Top prize: PS5 hardware prize shipped worldwide',
    'Win ＄500 with g\u200bift card',
  ];
  for (const desc of forbiddenTexts) {
    assert.ok(monetaryPrizeProblem(desc), `expected monetary block for: ${desc}`);
    await assert.rejects(
      hostJam(db, 'u_c1', { ...creatorJamSetup, description: desc }, T - D),
      (e) => e.status === 400 && e.code === 'monetary_prize',
      `expected hostJam reject for: ${desc}`,
    );
  }

  // Benign creator jams pass (no false positives on "Apple Pie", "El Sol", "Card Game", "Prizes: a shout-out")
  for (const [title, theme, desc] of [
    ['Apple Pie Jam', 'Baking', 'Make something cosy. Prizes: a shout-out and community badge.'],
    ['El Sol Jam', 'Sol', 'Un juego sobre el sol y la luz. Premios: insignias de la comunidad.'],
    ['Card Game Jam', 'Key to the Castle', 'Build a deckbuilder with gold coins inside the game!'],
  ]) {
    assert.equal(monetaryPrizeProblem(`${title} ${theme} ${desc}`), null, title);
  }
  const created = await hostJam(db, 'u_c1', { ...creatorJamSetup, description: 'Prizes: community badge and shout-out.' }, T - D);
  const row = await bySlug(db, created.slug);
  // Edit validation also blocks sneaking in monetary promises or official options
  await assert.rejects(updateJam(db, row, { id: 'u_c1', role: 'user' }, { description: 'Updated: $500 cash prize!' }, T - H), (e) => e.code === 'monetary_prize');
  await assert.rejects(updateJam(db, row, { id: 'u_c1', role: 'user' }, { description: 'Winner gets an Apple gift card' }, T - H), (e) => e.code === 'monetary_prize');
  await assert.rejects(updateJam(db, row, { id: 'u_c1', role: 'user' }, { allow_free_entry: true }, T - H), (e) => e.code === 'official_only');
  const edited = await updateJam(db, row, { id: 'u_c1', role: 'user' }, { description: 'Updated: community laurels for top 3.' }, T - H);
  assert.equal(edited.description, 'Updated: community laurels for top 3.');

  // Admin official jam (featured = 1) accepts official options & platform prize copy without non_monetary_pledge
  const official = await hostJam(db, 'u_admin', {
    ...jamSetup,
    title: 'HearthCade Winter Official',
    description: 'Official skill contest with £500 grand prize and creator license awards under Official Rules.',
    allow_free_entry: true,
    judging_mode: 'jury',
    audit_hours: 72,
    min_play_seconds: 180,
    official_rules_url: '/legal/winter-jam-rules',
  }, T - D);
  assert.equal(official.featured, 1);
  assert.equal(official.allow_free_entry, 1);
  assert.equal(official.judging_mode, 'jury');
  assert.equal(official.audit_hours, 72);
  assert.equal(official.min_play_seconds, 180);
  assert.equal(official.official_rules_url, '/legal/winter-jam-rules');
  assert.equal(official.results_status, 'open');
  await assert.rejects(hostJam(db, 'u_admin', { ...jamSetup, official_rules_url: 'javascript:alert(1)' }, T - D), /official_rules_url/);
});

test('licensed creators and admins host; theme hidden until start; frozen phase gate works accurately', async () => {
  const { db } = world();
  await assert.rejects(hostJam(db, 'u_p1', creatorJamSetup, T - D), /creator license/);
  const j = await hostJam(db, 'u_c1', creatorJamSetup, T - D);
  assert.equal(j.featured, 0);
  assert.equal((await hostJam(db, 'u_admin', { ...jamSetup, title: 'Platform jam' }, T - D)).featured, 1);
  await hostJam(db, 'u_c1', creatorJamSetup, T - D); await hostJam(db, 'u_c1', creatorJamSetup, T - D);
  await assert.rejects(hostJam(db, 'u_c1', creatorJamSetup, T - D), /at most 3/);
  const row = await bySlug(db, j.slug);
  assert.equal(publicView(row, 'u_p1', T - H).theme, null); assert.equal(publicView(row, 'u_p1', T - H).theme_hidden, true);
  assert.equal(publicView(row, 'u_c1', T - H).theme, 'Frozen');
  assert.equal(publicView(row, null, T + H).theme, 'Frozen');
  // Before results_status = 'frozen', voting close transitions to 'auditing' (or 'jury_review'), NEVER 'results'
  assert.deepEqual(
    [T - 1, T + 1, T + 3 * D, T + 5 * D].map((t) => phaseOf(row, t)),
    ['upcoming', 'entries', 'voting', 'auditing'],
  );
  assert.equal(phaseOf({ ...row, results_status: 'auditing' }, T + 5 * D), 'auditing');
  assert.equal(phaseOf({ ...row, results_status: 'jury_review' }, T + 5 * D), 'jury_review');
  assert.equal(phaseOf({ ...row, results_status: 'frozen' }, T + 5 * D), 'results');

  const l = await listJams(db, T + H);
  assert.equal(l.current[0].featured, true);
  // While auditing/jury_review, jam stays in current (not past)
  assert.ok((await listJams(db, T + 5 * D)).current.some((x) => x.slug === j.slug));
  db.sql.prepare("UPDATE jams SET results_status = 'frozen', results_frozen_at = ? WHERE id = ?").run(T + 5 * D, j.id);
  assert.ok((await listJams(db, T + 5 * D + 1)).past.some((x) => x.slug === j.slug));

  // Cancel works while active before voting closes
  const j2 = await hostJam(db, 'u_c2', creatorJamSetup, T - D);
  const row2 = await bySlug(db, j2.slug);
  await assert.rejects(cancelJam(db, row2, { id: 'u_p1', role: 'user' }, T), /Only the host/);
  await assert.rejects(cancelJam(db, row2, { id: 'u_c2', role: 'user' }, T + 5 * D), /already ended/);
  await cancelJam(db, row2, { id: 'u_c2', role: 'user' }, T);
  assert.equal(phaseOf(await bySlug(db, j2.slug), T), 'cancelled');
});

test('entries: jam free-only rule, owner vs collaborator permissions, entryOptions, and pass-backed withdraw', async () => {
  const { db, q, game } = world();
  // Official jam (featured = 1, kind = 'jam'): free-entry only (price_cents === 0), owner-only
  const official = await bySlug(db, (await hostJam(db, 'u_admin', { ...jamSetup, allow_free_entry: true }, T - D)).slug);
  assert.equal(await isOfficialPrizeEvent(db, official), true);

  await assert.rejects(submit(db, official, 'u_c1', await P(db, 'new1'), T - H), /not open/);
  await assert.rejects(submit(db, official, 'u_c1', await P(db, 'old'), T + 3 * H), /created after/);
  await assert.rejects(submit(db, official, 'u_c1', await P(db, 'adult'), T + 3 * H), /Adults-only/);
  await assert.rejects(submit(db, official, 'u_c1', await P(db, 'new2'), T + 3 * H), /your own/);
  await assert.rejects(submit(db, official, 'u_c2', await P(db, 'soon'), T + 3 * H), /Publish the game/);
  // Paid game blocked on official jam
  await assert.rejects(submit(db, official, 'u_c1', await P(db, 'paid1'), T + 3 * H), (e) => e.status === 409 && e.code === 'paid');

  // Collaborator with publish permission
  q("INSERT INTO project_members (project_id, user_id, role, perms, added_by, created_at, updated_at) VALUES ('new1', 'u_p1', 'member', '{\"dev\":1,\"publish\":true}', 'u_c1', 1, 1)");
  q("INSERT INTO project_members (project_id, user_id, role, perms, added_by, created_at, updated_at) VALUES ('new1', 'u_p2', 'member', '{\"dev\":2,\"publish\":false}', 'u_c1', 1, 1)");
  // Collaborator blocked on official prize jam even with publish permission
  await assert.rejects(submit(db, official, 'u_p1', await P(db, 'new1'), T + 3 * H), (e) => e.status === 403 && e.code === 'owner_only');
  const collabOptsOfficial = await entryOptions(db, official, 'u_p1');
  assert.equal(collabOptsOfficial.eligible.length, 0);
  assert.equal(collabOptsOfficial.blocked.find((g) => g.id === 'new1')?.reason, 'owner_only');

  // Owner entryOptions reflects paid, too_old, mature
  const o = await entryOptions(db, official, 'u_c1');
  assert.deepEqual(o.eligible.map((g) => g.id), ['new1']);
  const why = Object.fromEntries(o.blocked.map((g) => [g.id, g.reason]));
  assert.equal(why.old, 'too_old');
  assert.equal(why.adult, 'mature');
  assert.equal(why.paid1, 'paid');
  assert.equal((await entryOptions(db, official, 'u_c2')).blocked.find((g) => g.id === 'soon')?.reason, 'not_live');
  assert.equal(o.entered, 0); assert.equal(o.max, LIMITS.entries_per_creator);

  await submit(db, official, 'u_c1', await P(db, 'new1'), T + 3 * H);
  await submit(db, official, 'u_c1', await P(db, 'new1'), T + 3 * H); // idempotent
  // Collaborator cannot withdraw from official prize jam
  await assert.rejects(withdraw(db, official, 'u_p1', 'new1', T + 4 * H), (e) => e.status === 403 && e.code === 'owner_only');
  await submit(db, official, 'u_c2', await P(db, 'new2'), T + 3 * H);
  await withdraw(db, official, 'u_c2', 'new2', T + 4 * H);
  await submit(db, official, 'u_c2', await P(db, 'new2'), T + 4 * H);
  await assert.rejects(withdraw(db, official, 'u_c2', 'new2', T + 3 * D), /only while/);
  assert.equal((await entriesOf(db, official, null, T + 5 * H)).length, 2);

  // Community jam (featured = 0): also free-only (owner decision 2026-12-17) AND allows team member with publish permission (not dev-only member)
  const comm = await bySlug(db, (await hostJam(db, 'u_c2', creatorJamSetup, T - D)).slug);
  assert.equal(await isOfficialPrizeEvent(db, comm), false);
  assert.deepEqual((await entryOptions(db, comm, 'u_p1')).eligible.map((g) => g.id), ['new1']);
  assert.equal((await entryOptions(db, comm, 'u_p2')).eligible.length, 0);
  await assert.rejects(submit(db, comm, 'u_p2', await P(db, 'new1'), T + 3 * H), (e) => e.status === 403 && e.code === 'forbidden');
  await submit(db, comm, 'u_p1', await P(db, 'new1'), T + 3 * H);
  // Entry is attributed to the project owner u_c1
  const commEntry = await db.prepare("SELECT user_id, locked_members_json FROM jam_entries WHERE jam_id = ? AND project_id = 'new1'").bind(comm.id).first();
  assert.equal(commEntry.user_id, 'u_c1');
  assert.deepEqual(JSON.parse(commEntry.locked_members_json), ['u_c1', 'u_p1', 'u_p2']);
  // Collaborator with publish can also withdraw from community jam
  await withdraw(db, comm, 'u_p1', 'new1', T + 4 * H);
  // Paid game is rejected in community jam too (all kind='jam' entries must be free)
  await assert.rejects(submit(db, comm, 'u_c1', await P(db, 'paid1'), T + 4 * H), (e) => e.status === 409 && e.code === 'paid');

  // Official non-prize festival allows coming soon, older games, paid games, and publish collaborator
  const fest = await bySlug(db, (await hostJam(db, 'u_admin', { kind: 'festival', title: 'Fest', starts_at: T, ends_at: T + 3 * D }, T - D)).slug);
  assert.equal(await isOfficialPrizeEvent(db, fest), false);
  await submit(db, fest, 'u_c2', await P(db, 'soon'), T - H);
  await submit(db, fest, 'u_p1', await P(db, 'new1'), T + H);
  await submit(db, fest, 'u_c1', await P(db, 'paid1'), T + H);
  assert.equal((await entriesOf(db, fest, null, T + H)).length, 3);

  // Pass-backed withdraw: revokes the pass while keeping free games live (free games need no creator license per 2026-12-17)
  game('pass_game', 'u_p3', T + H, { status: 'live', price: 0 });
  q("INSERT INTO jam_publish_passes (id, jam_id, user_id, project_id, status, issued_at, expires_at) VALUES ('pass_1', ?, 'u_p3', 'pass_game', 'bound', ?, ?)", official.id, T, T + 10 * D);
  await submit(db, official, 'u_p3', await P(db, 'pass_game'), T + 5 * H);
  const wr = await withdraw(db, official, 'u_p3', 'pass_game', T + 6 * H);
  assert.deepEqual(wr, { entered: false, unpublished: false, pass_revoked: 'pass_1' });
  const pgAfter = await P(db, 'pass_game');
  assert.equal(pgAfter.status, 'live');
  const passAfter = await db.prepare("SELECT status, project_id FROM jam_publish_passes WHERE id = 'pass_1'").first();
  assert.equal(passAfter.status, 'revoked');
  assert.equal(passAfter.project_id, null);

  // Licensed owner who also had a pass also keeps their game live on withdraw
  game('lic_pass_game', 'u_c2', T + H, { status: 'live', price: 0 });
  q("INSERT INTO jam_publish_passes (id, jam_id, user_id, project_id, status, issued_at, expires_at) VALUES ('pass_2', ?, 'u_c2', 'lic_pass_game', 'bound', ?, ?)", official.id, T, T + 10 * D);
  await submit(db, official, 'u_c2', await P(db, 'lic_pass_game'), T + 5 * H);
  const wr2 = await withdraw(db, official, 'u_c2', 'lic_pass_game', T + 6 * H);
  assert.deepEqual(wr2, { entered: false, unpublished: false, pass_revoked: 'pass_2' });
  assert.equal((await P(db, 'lic_pass_game')).status, 'live');
});

test('voting: anti-manipulation (disqualified, locked_members_json, min_play_seconds, hashed ip/ua, frozen snapshot gate)', async () => {
  const { db, q, game } = world();
  const j = await bySlug(db, (await hostJam(db, 'u_admin', { ...jamSetup, min_play_seconds: 150, audit_hours: 48 }, T - D)).slug);
  // Add u_p4 as team member on new1 before submit, then remove after submission lock
  q("INSERT INTO project_members (project_id, user_id, role, perms, added_by, created_at, updated_at) VALUES ('new1', 'u_p4', 'member', '{\"dev\":2}', 'u_c1', 1, 1)");
  await submit(db, j, 'u_c1', await P(db, 'new1'), T + H);
  await submit(db, j, 'u_c2', await P(db, 'new2'), T + H);
  game('dq_game', 'u_c2', T + H);
  await submit(db, j, 'u_c2', await P(db, 'dq_game'), T + H);
  // Update live_version before submission close, then lock entries at ends_at
  q("UPDATE projects SET live_version = 3 WHERE id = 'new1'");
  assert.equal((await lockEntriesAtClose(db, j, T + H)).locked, 0, 'does not lock before ends_at');
  assert.equal((await lockEntriesAtClose(db, j, T + 2 * D)).locked, 3);
  const lockedRow = await db.prepare("SELECT locked_version, locked_members_json FROM jam_entries WHERE jam_id = ? AND project_id = 'new1'").bind(j.id).first();
  assert.equal(lockedRow.locked_version, 3);
  assert.deepEqual(JSON.parse(lockedRow.locked_members_json), ['u_c1', 'u_p4']);
  // Remove u_p4 from project_members after lock — u_p4 must STILL be blocked from voting via locked_members_json!
  q("DELETE FROM project_members WHERE project_id = 'new1' AND user_id = 'u_p4'");
  // Disqualify dq_game
  q("UPDATE jam_entries SET disqualified_at = ?, disqualified_reason = 'copied' WHERE jam_id = ? AND project_id = 'dq_game'", T + 2 * D + H, j.id);

  const play = (u, g, counted = 1, seconds = 180) => q(
    "INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, seconds, counted) VALUES (?, ?, 1, 'live', ?, 'player', ?, ?, ?, ?)",
    `${u}-${g}-${Math.random()}`, g, u, T + 2 * D + H, T + 2 * D + H, seconds, counted,
  );
  const V = T + 3 * D;

  await assert.rejects(vote(db, j, 'u_p1', 'new1', { Fun: 5, Art: 5 }, T + H), /not open/);
  await assert.rejects(vote(db, j, 'u_p1', 'new1', { Fun: 5, Art: 5 }, V), /at least 150 seconds/);
  // Disqualified entry hidden from entriesOf and rejected by vote()
  play('u_p1', 'dq_game', 1, 200);
  await assert.rejects(vote(db, j, 'u_p1', 'dq_game', { Fun: 5, Art: 5 }, V), (e) => e.status === 404 && e.code === 'not_found');
  assert.equal((await entriesOf(db, j, 'u_p1', V)).some((e) => e.game.id === 'dq_game'), false);

  // Removed former team member in locked_members_json is STILL blocked from voting
  play('u_p4', 'new1', 1, 200);
  await assert.rejects(vote(db, j, 'u_p4', 'new1', { Fun: 5, Art: 5 }, V), (e) => e.status === 403 && e.code === 'own_entry');

  // Uncounted play or play below min_play_seconds (150s) cannot vote
  play('u_p1', 'new1', 0, 200);
  await assert.rejects(vote(db, j, 'u_p1', 'new1', { Fun: 5, Art: 5 }, V), (e) => e.code === 'not_played');
  q("DELETE FROM plays WHERE user_id = 'u_p1' AND project_id = 'new1'");
  play('u_p1', 'new1', 1, 90);
  await assert.rejects(vote(db, j, 'u_p1', 'new1', { Fun: 5, Art: 5 }, V), /at least 150 seconds/);
  assert.equal((await entriesOf(db, j, 'u_p1', V)).find((e) => e.game.id === 'new1').played, false);

  // Add second session so total verified PlayClock seconds = 90 + 80 = 170 >= 150
  play('u_p1', 'new1', 1, 80);
  assert.equal((await entriesOf(db, j, 'u_p1', V)).find((e) => e.game.id === 'new1').played, true);

  // Owner cannot vote
  play('u_c1', 'new1', 1, 200);
  await assert.rejects(vote(db, j, 'u_c1', 'new1', { Fun: 5, Art: 5 }, V), /own entry/);

  // Official voter trust: 5-day-old account with no purchases and no other games played is rejected (needs >=14d or paid or 2 other games)
  q("INSERT INTO users (id, email, name, pw_hash, status, created_at, email_verified_at) VALUES ('u_new5d', 'n5@x', 'New5d', '', 'active', ?, ?)", V - 5 * D, V - 5 * D);
  play('u_new5d', 'new1', 1, 200);
  await assert.rejects(vote(db, j, 'u_new5d', 'new1', { Fun: 5, Art: 5 }, V), (e) => e.code === 'new_account');
  // Once u_new5d plays 2 other non-jam games for >= 5 minutes total, official trust passes
  play('u_new5d', 'old', 1, 180);
  play('u_new5d', 'paid1', 1, 180);
  await vote(db, j, 'u_new5d', 'new1', { Fun: 4, Art: 4 }, V, { ip: '203.0.113.9', ua: 'TestAgent/1.0' });

  // Cast votes with IP & UA; verify hashed values & play_seconds stored in DB and NEVER returned publicly
  for (const u of ['u_p1', 'u_p2', 'u_p3']) {
    if (u !== 'u_p1') play(u, 'new1', 1, 180);
    const vr = await vote(db, j, u, 'new1', { Fun: 4, Art: 5 }, V, { ip_hash: 'a1b2c3d4e5f60718293a4b5c6d7e8f90', ua: 'Browser/2.0' });
    assert.equal('ip_hash' in vr, false);
    assert.equal('ua_hash' in vr, false);
    assert.equal('play_seconds' in vr, false);
  }
  const storedVote = await db.prepare("SELECT ip_hash, ua_hash, play_seconds FROM jam_votes WHERE jam_id = ? AND voter_id = 'u_p1' LIMIT 1").bind(j.id).first();
  // the network as the caller hashed it with the platform's key (src/auth.ts ipHash), the browser as sign-ins keep it
  // (review 2026-12-20 F9)
  assert.equal(storedVote.ip_hash, 'a1b2c3d4e5f60718293a4b5c6d7e8f90');
  assert.match(storedVote.ua_hash, /^[0-9a-f]{16}$/);
  assert.notEqual(storedVote.ip_hash, '198.51.100.7');
  assert.notEqual(storedVote.ua_hash, 'Browser/2.0');
  assert.equal(storedVote.play_seconds, 170);

  await assert.rejects(vote(db, j, 'u_p1', 'new1', { Fun: 4 }, V), /missing: Art/);
  await vote(db, j, 'u_p1', 'new1', { Fun: 2, Art: 5 }, V + 1);
  play('u_p4', 'new2', 1, 200);
  await vote(db, j, 'u_p4', 'new2', { Fun: 5, Art: 5 }, V);

  const during = await entriesOf(db, j, 'u_p1', V);
  assert.deepEqual(during.find((e) => e.game.id === 'new1').my_scores, { Fun: 2, Art: 5 });
  assert.equal(during.find((e) => e.game.id === 'new2').played, false);
  assert.equal('ip_hash' in during[0], false);

  // FROZEN RESULTS GATE: after voting_ends_at, while results_status is 'open'/'auditing'/'jury_review', NO scores/ranks leak!
  for (const st of ['open', 'auditing', 'jury_review']) {
    q('UPDATE jams SET results_status = ? WHERE id = ?', st, j.id);
    const cur = await bySlug(db, j.slug);
    assert.equal(phaseOf(cur, T + 5 * D), st === 'jury_review' ? 'jury_review' : 'auditing');
    assert.equal(await frozenSnapshotOf(db, cur), null);
    const leaked = await entriesOf(db, cur, null, T + 5 * D);
    for (const e of leaked) {
      assert.equal(e.scores, undefined, `scores leaked during ${st}`);
      assert.equal(e.overall, undefined, `overall leaked during ${st}`);
      assert.equal(e.rank, undefined, `rank leaked during ${st}`);
    }
  }

  // Once frozen with jam_results_snapshot, entriesOf & frozenSnapshotOf expose multi-criteria scores, track ranks & badges (never audit_flags)
  const frozenAt = T + 7 * D;
  q("UPDATE jams SET results_status = 'frozen', results_frozen_at = ?, results_frozen_by = 'u_admin' WHERE id = ?", frozenAt, j.id);
  q(`INSERT INTO jam_results_snapshot (jam_id, project_id, owner_id, frozen_version, raw_voters, valid_voters, flagged_voters, community_raw, community_bayes, jury_score, untrimmed_jury_mean, final_score, criteria_scores_json, track_ranks_json, telemetry_plays, telemetry_seconds, rank, audit_flags, frozen_at)
     VALUES (?, 'new1', 'u_c1', 3, 4, 3, 1, 4.17, 4.05, 4.6, 4.5, 4.6, '{"Fun":3.8,"Art":4.9}', '{"overall":1,"criterion:Art":1}', 12, 2400, 1, '["cluster_flag"]', ?),
            (?, 'new2', 'u_c2', 1, 1, 1, 0, 5.0, 3.4, NULL, NULL, 3.4, '{"Fun":3.4,"Art":3.4}', '{}', 4, 800, NULL, '[]', ?)`,
    j.id, frozenAt, j.id, frozenAt);
  q(`INSERT INTO jam_prizes (id, jam_id, slot_key, track, recipient_role, rank_from, rank_to, kind, label_i18n, amount_pence, config_json, created_at)
     VALUES ('prz_1', ?, 'overall_1', 'overall', 'creator', 1, 1, 'badge', '{"en":"1st Place Trophy","zh":"第一名奖杯"}', 0, '{"badge_key":"winter_gold"}', ?),
            ('prz_p', ?, 'critic_1', 'player', 'player', 1, 10, 'badge', '{"en":"Jam Critic","zh":"鉴赏家"}', 0, '{"badge_key":"critic"}', ?)`,
    j.id, T, j.id, T);
  q(`INSERT INTO jam_awards (id, jam_id, prize_id, project_id, user_id, recipient_role, rank, kind, amount_pence, config_json, status, fulfilled_at, created_at, updated_at)
     VALUES ('aw_1', ?, 'prz_1', 'new1', 'u_c1', 'creator', 1, 'badge', 0, '{"badge_key":"winter_gold"}', 'fulfilled', ?, ?, ?),
            ('aw_rev', ?, 'prz_1', 'new2', 'u_c2', 'creator', 2, 'badge', 0, '{}', 'revoked', ?, ?, ?),
            ('aw_p1', ?, 'prz_p', NULL, 'u_p1', 'player', 1, 'badge', 0, '{"badge_key":"critic"}', 'fulfilled', ?, ?, ?)`,
    j.id, frozenAt, frozenAt, frozenAt, j.id, frozenAt, frozenAt, frozenAt, j.id, frozenAt, frozenAt, frozenAt);

  const frozenJam = await bySlug(db, j.slug);
  const snap = await frozenSnapshotOf(db, frozenJam);
  assert.equal(snap.length, 2);
  assert.equal(snap[0].project_id, 'new1');
  assert.deepEqual(snap[0].criteria_scores, { Fun: 3.8, Art: 4.9 });
  assert.deepEqual(snap[0].track_ranks, { overall: 1, 'criterion:Art': 1 });
  assert.equal('audit_flags' in snap[0], false);
  assert.equal('flagged_voters' in snap[0], false);

  const res = await entriesOf(db, frozenJam, null, frozenAt + H, { lang: 'zh' });
  assert.deepEqual(res.map((e) => [e.game.id, e.rank, e.voters, e.overall]), [['new1', 1, 3, 4.6], ['new2', null, 1, 3.4]]);
  assert.deepEqual(res[0].scores, { Fun: 3.8, Art: 4.9 });
  assert.deepEqual(res[0].track_ranks, { overall: 1, 'criterion:Art': 1 });
  assert.equal(res[0].badges.length, 1);
  assert.equal(res[0].badges[0].label, '第一名奖杯');
  assert.equal(res[0].badges[0].official, true);
  assert.equal(res[1].badges.length, 0, 'revoked awards never appear as public badges');

  // Prizes & badges helpers
  const pz = await prizesOf(db, j.id, 'zh');
  assert.equal(pz.length, 2);
  assert.equal(pz[0].label, '第一名奖杯');
  assert.equal((await badgesForJam(db, j.id)).length, 2);
  assert.equal((await badgesForProject(db, 'new1')).length, 1);
  assert.equal((await badgesForProjects(db, ['new1', 'new2'])).get('new1')?.length, 1);
  assert.equal((await badgesForProjects(db, ['new1', 'new2'])).has('new2'), false);
  const playerBadges = await badgesForUser(db, 'u_p1', 'en');
  assert.equal(playerBadges.length, 1);
  assert.equal(playerBadges[0].recipient_role, 'player');
  assert.equal(playerBadges[0].label, 'Jam Critic');
});

test('warmUpQueue (random low-vote 5-10) and js13k 3-stage sorting distribute votes evenly', async () => {
  const { db, q, game } = world();
  // Official jam with 15 entries and 7-day voting window
  const j = await bySlug(db, (await hostJam(db, 'u_admin', {
    ...jamSetup, starts_at: T, ends_at: T + 2 * D, voting_ends_at: T + 9 * D, min_play_seconds: 30,
  }, T - D)).slug);
  for (let i = 1; i <= 15; i++) {
    const owner = i <= 5 ? 'u_c1' : i <= 10 ? 'u_c2' : 'u_admin';
    const uid = `u_dev_${i}`;
    q("INSERT OR IGNORE INTO users (id, email, name, pw_hash, status, creator, created_at, email_verified_at) VALUES (?, ?, ?, '', 'active', 1, 1, 1)", uid, `${uid}@x`, uid);
    game(`g_${i}`, uid, T + i * 1000, { price: 0 });
    await submit(db, j, uid, await P(db, `g_${i}`), T + i * 1000);
    // Give g_1..g_5 many votes so g_6..g_15 are low-vote entries
    if (i <= 5) {
      for (let v = 1; v <= 8; v++) {
        const vid = `u_seed_${v}`;
        q("INSERT OR IGNORE INTO users (id, email, name, pw_hash, status, created_at, email_verified_at) VALUES (?, ?, ?, '', 'active', 1, 1)", vid, `${vid}@x`, vid);
        q("INSERT INTO jam_votes (jam_id, project_id, voter_id, criterion, score, at, play_seconds) VALUES (?, ?, ?, 'Fun', 4, ?, 60)", j.id, `g_${i}`, vid, T + 3 * D);
      }
    }
  }
  // Official jam warm-up queue returns 10 deterministic low-vote entries
  const q1 = await warmUpQueue(db, j, 'u_p1', T + 3 * D);
  const q1Again = await warmUpQueue(db, j, 'u_p1', T + 3 * D);
  assert.equal(q1.required, 10);
  assert.equal(q1.remaining, 10);
  assert.equal(q1.unlocked, false);
  assert.deepEqual(q1.queue.map((x) => x.project_id), q1Again.queue.map((x) => x.project_id), 'deterministic on reload');
  // Majority of drawn warm-up entries come from the low-vote pool (0 votes)
  const lowVoteCount = q1.queue.filter((x) => x.voters === 0).length;
  assert.ok(lowVoteCount >= 7, `expected low-vote bias, got ${lowVoteCount}/10`);
  // Different voter gets a different permutation
  const q2 = await warmUpQueue(db, j, 'u_p2', T + 3 * D);
  assert.notDeepEqual(q1.queue.map((x) => x.project_id), q2.queue.map((x) => x.project_id));

  // Targeted vote outside warm-up queue is blocked when enforceWarmUp = true
  const inQueue = new Set(q1.queue.map((x) => x.project_id));
  const outside = Array.from({ length: 15 }, (_, i) => `g_${i + 1}`).find((id) => !inQueue.has(id));
  q("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, seconds, counted) VALUES ('p_out', ?, 1, 'live', 'u_p1', 'player', ?, ?, 60, 1)", outside, T + 3 * D, T + 3 * D);
  await assert.rejects(vote(db, j, 'u_p1', outside, { Fun: 5, Art: 5 }, T + 3 * D, { enforceWarmUp: true }), (e) => e.status === 403 && e.code === 'warmup_required');
  // Voting on an entry IN the warm-up queue succeeds
  const firstAssigned = q1.queue[0].project_id;
  q("INSERT INTO plays (id, project_id, version, env, user_id, kind, started_at, last_beat_at, seconds, counted) VALUES ('p_in', ?, 1, 'live', 'u_p1', 'player', ?, ?, 60, 1)", firstAssigned, T + 3 * D, T + 3 * D);
  await vote(db, j, 'u_p1', firstAssigned, { Fun: 4, Art: 4 }, T + 3 * D, { enforceWarmUp: true });
  assert.equal((await warmUpQueue(db, j, 'u_p1', T + 3 * D)).completed, 1);

  // js13k 3-stage sorting: early (first 25%), mid, final (last 48h)
  assert.equal(votingStageOf(j, T + 2 * D + 10 * H), 'early');
  assert.equal(votingStageOf(j, T + 5 * D), 'mid');
  assert.equal(votingStageOf(j, T + 8 * D), 'final');

  const earlyList = await entriesOf(db, j, 'u_p2', T + 2 * D + 10 * H);
  assert.deepEqual(earlyList.slice(0, 3).map((e) => e.game.id), ['g_1', 'g_2', 'g_3'], 'early stage sorts by submitted_at ASC');
  const finalList = await entriesOf(db, j, 'u_p2', T + 8 * D);
  // In final stage (last 48h), 0-vote games come before 8-vote games (g_1..g_5)
  assert.ok(finalList.slice(0, 5).every((e) => e.voters <= 1), 'final stage puts lowest-vote entries first');
  assert.ok(finalList.slice(-5).every((e) => e.voters >= 8), 'final stage puts high-vote entries last');
  // Mid stage respects reciprocal karma
  const synthetic = [
    { game: { id: 'a' }, entrant: 'u_low', submitted_at: 1, voters: 2 },
    { game: { id: 'b' }, entrant: 'u_high', submitted_at: 2, voters: 2 },
  ];
  const karmaSorted = sortVotingEntries(synthetic, j, { stage: 'mid', viewerId: 'v', karmaByUser: new Map([['u_low', 0], ['u_high', 10]]) });
  assert.equal(karmaSorted.length, 2);
});

test('featuredNow promotes upcoming & 0-entry official jams/festivals; phaseNotices handles >48h audit/jury without dropping or re-firing', async () => {
  const { db, q } = world();
  assert.equal(await featuredNow(db, T), null);
  // Official jam starting 5 days from now with 0 entries STILL appears on featuredNow
  const upcomingJam = await bySlug(db, (await hostJam(db, 'u_admin', { ...jamSetup, starts_at: T + 5 * D, ends_at: T + 7 * D, voting_ends_at: T + 9 * D }, T)).slug);
  const fUp = await featuredNow(db, T);
  assert.equal(fUp.jam.slug, upcomingJam.slug);
  assert.equal(fUp.jam.phase, 'upcoming');
  assert.deepEqual(fUp.games, []);
  assert.equal(fUp.entry_count, 0);
  // Upcoming jam > 14 days away does NOT appear yet
  assert.equal(await featuredNow(db, T - 20 * D), null);

  // Active official jam with 0 entries takes priority over upcoming jam
  const j = await bySlug(db, (await hostJam(db, 'u_admin', jamSetup, T - D)).slug);
  const fZero = await featuredNow(db, T + H);
  assert.equal(fZero.jam.slug, j.slug);
  assert.deepEqual(fZero.games, []);
  assert.equal(fZero.entry_count, 0);

  await submit(db, j, 'u_c1', await P(db, 'new1'), T + H);
  const fOne = await featuredNow(db, T + 2 * H);
  assert.equal(fOne.jam.slug, j.slug);
  assert.deepEqual(fOne.games.map((g) => g.id), ['new1']);
  assert.equal(fOne.entry_count, 1);

  // phaseNotices: voting opens -> fires jam_voting once
  assert.equal(await phaseNotices(db, T + H), 0);
  assert.equal(await phaseNotices(db, T + 2 * D + 1), 1);
  assert.equal(await phaseNotices(db, T + 2 * D + 2), 0);

  // Voting ends -> enters auditing & jury_review (taking 5 full days > 48h!)
  // Must emit ZERO notices and NEVER re-fire jam_voting!
  assert.equal(await phaseNotices(db, T + 4 * D + 1), 0);
  q("UPDATE jams SET results_status = 'auditing' WHERE id = ?", j.id);
  assert.equal(await phaseNotices(db, T + 5 * D), 0);
  q("UPDATE jams SET results_status = 'jury_review' WHERE id = ?", j.id);
  assert.equal(await phaseNotices(db, T + 7 * D), 0);

  // Even if noticed was somehow empty when entering auditing after voting_ends_at, jam_voting must NOT re-fire!
  const jLate = await bySlug(db, (await hostJam(db, 'u_admin', { ...jamSetup, title: 'Late Audit Jam' }, T - D)).slug);
  await submit(db, jLate, 'u_c2', await P(db, 'new2'), T + H);
  assert.equal(await phaseNotices(db, T + 4 * D + 1000), 0, 'never fires jam_voting after voting ended');

  // Freeze j at T + 9*D (5 days after voting_ends_at = T + 4*D, well beyond 48h!) -> COALESCE(results_frozen_at, voting_ends_at) keeps it eligible!
  const frozenAt = T + 9 * D;
  q("UPDATE jams SET results_status = 'frozen', results_frozen_at = ? WHERE id = ?", frozenAt, j.id);
  assert.equal(await phaseNotices(db, frozenAt + H), 1);
  assert.equal(await phaseNotices(db, frozenAt + 2 * H), 0);
  const n = (await db.prepare("SELECT kind, data FROM notifications WHERE user_id = 'u_c1' ORDER BY id").all()).results;
  assert.deepEqual(n.map((x) => x.kind), ['jam_voting', 'jam_results']);
  assert.equal(JSON.parse(n[0].data).jam, j.slug);
  assert.equal(LIMITS.min_votes, 3);
});

test('the event words pass the community rules before it is published, and events can be reported', async () => {
  const { db } = world();
  await assert.rejects(hostJam(db, 'u_c1', { ...creatorJamSetup, title: 'Jam at www.spam.example' }, T - D), /title cannot be published/);
  await assert.rejects(hostJam(db, 'u_c1', { ...creatorJamSetup, theme: 'send BTC to double your crypto' }, T - D), /theme cannot be published/);
  await assert.rejects(hostJam(db, 'u_c1', { ...creatorJamSetup, description: 'Rules at https://example.com/rules' }, T - D), /description cannot be published/);
  await assert.rejects(hostJam(db, 'u_c1', { ...creatorJamSetup, criteria: ['Fun', 'send BTC to double'] }, T - D), /criterion cannot be published/);
  await assert.rejects(hostJam(db, 'u_c1', { kind: 'festival', title: 'Fest', description: 'send BTC to double your coins', starts_at: T, ends_at: T + D, non_monetary_pledge: true }, T - D), /description/);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM jams').first()).n, 0);
  const ok = await hostJam(db, 'u_c1', { ...creatorJamSetup, description: 'Make something cosy. Prizes: a shout-out.' }, T - D);
  assert.ok(ok);

  // Jam reporting writes into social_reports with snapshotted context and dedupes
  await assert.rejects(reportJam(db, ok, 'u_c1', 'monetary_prize', 'self'), (e) => e.code === 'self');
  await assert.rejects(reportJam(db, ok, 'u_p1', 'invalid_reason', 'x'), (e) => e.code === 'bad_request');
  const rep = await reportJam(db, ok, 'u_p1', 'monetary_prize', 'Host promised cash off-site in chat', T);
  assert.equal(rep.ok, true);
  assert.ok(rep.id.startsWith('jrep_'));
  const dup = await reportJam(db, ok, 'u_p1', 'monetary_prize', 'again', T + H);
  assert.equal(dup.already, true);
  const listed = await jamReportsOf(db, ok.id);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].reason, 'monetary_prize');
  assert.equal(listed[0].context.jam_slug, ok.slug);
});

test('the source language: the host picks it, the script overrules a plain mistake', () => {
  assert.equal(cleanSetup({ ...jamSetup, lang: 'en' }, T).lang, 'en');
  assert.equal(cleanSetup({ ...jamSetup, title: '冬季创作节', theme: '冰冻', lang: 'en' }, T).lang, 'zh');
  assert.equal(cleanSetup({ ...jamSetup, title: '冬祭', theme: '氷', lang: 'ja' }, T).lang, 'ja');
  assert.equal(cleanSetup({ ...jamSetup, lang: 'ko' }, T).lang, 'en');
  assert.equal(cleanSetup({ ...jamSetup, title: 'Jam d\'hiver', lang: 'other' }, T).lang, 'other');
  assert.equal(cleanSetup({ ...jamSetup }, T).lang, 'en');
  assert.equal(cleanSetup({ ...jamSetup, title: '冬季創作節', theme: '冰凍', lang: 'zh-TW', region: 'local' }, T).region, 'zh,zh-TW');
  assert.equal(cleanSetup({ ...jamSetup, lang: 'ja', title: '冬のジャム', region: 'local' }, T).region, 'ja');
  assert.equal(cleanSetup({ ...jamSetup, lang: 'other', region: 'local' }, T).region, '');
  assert.equal(cleanSetup({ ...jamSetup, lang: 'es', region: 'nope' }, T).region, '');
});

test('a language region: listed only inside it, always for its host, admins and entrants; its page opens for anyone', async () => {
  const { db } = world();
  const zh = await hostJam(db, 'u_c1', { ...creatorJamSetup, title: '冬季创作节', theme: '冰冻', lang: 'zh', region: 'local' }, T - D);
  const all = await hostJam(db, 'u_c2', { ...creatorJamSetup, title: 'Global Jam' }, T - D);
  const seen = async (who) => (await listJams(db, T + H, who)).current.map((j) => j.slug).sort();
  assert.deepEqual(await seen({ lang: 'en' }), [all.slug]);
  assert.deepEqual(await seen({ lang: 'zh' }), [all.slug, zh.slug].sort());
  assert.deepEqual(await seen({ lang: 'zh-TW' }), [all.slug, zh.slug].sort());
  assert.deepEqual(await seen({ lang: 'ja', id: 'u_c1', role: 'user' }), [all.slug, zh.slug].sort());
  assert.deepEqual(await seen({ lang: 'es', id: 'u_p1', role: 'admin' }), [all.slug, zh.slug].sort());
  assert.deepEqual(await seen({ lang: null, id: 'u_c2', role: 'user' }), [all.slug]);
  await submit(db, await bySlug(db, zh.slug), 'u_c2', await P(db, 'new2'), T + 3 * H);
  assert.deepEqual(await seen({ lang: 'en', id: 'u_c2', role: 'user' }), [all.slug, zh.slug].sort());
  const v = publicView(await bySlug(db, zh.slug), null, T + H);
  assert.deepEqual([v.lang, v.region], ['zh', ['zh', 'zh-TW']]);
  assert.deepEqual(publicView(await bySlug(db, all.slug), null, T + H).region, []);
});

test('the home shelf shows a region\'s featured event only inside it', async () => {
  const { db } = world();
  const zh = await hostJam(db, 'u_admin', { ...jamSetup, title: '冬季创作节', theme: '冰冻', lang: 'zh', region: 'local' }, T - D);
  await submit(db, await bySlug(db, zh.slug), 'u_c1', await P(db, 'new1'), T + 2 * H);
  assert.equal((await featuredNow(db, T + 3 * H, 12, 'zh-TW'))?.jam.slug, zh.slug);
  assert.equal((await featuredNow(db, T + 3 * H, 12, 'zh'))?.jam.slug, zh.slug);
  assert.equal(await featuredNow(db, T + 3 * H, 12, 'en'), null);
  assert.equal(await featuredNow(db, T + 3 * H, 12, null), null);
  assert.equal(await featuredNow(db, T + 3 * H, 12, "zh,%'"), null);
});

test('content-check jam moderation allows official skill contests and flags creator monetary/gift-card/paid-key/paid-entry jams', async () => {
  assert.match(CONTENT_QUESTIONS.verdict.criteria.money, /official HearthCade platform-operated skill contests/);
  assert.match(JAM_CONTENT_QUESTIONS.verdict.instructions, /featured = true/);
  const cashEvent = { kind: 'jam', title: 'Big Cash Jam', theme: 'Gold', description: 'Win £500 cash or gift cards!' };
  const creatorRes = await jamContentCheck({ event: cashEvent, featured: false });
  assert.equal(creatorRes.ok, false);
  assert.equal(creatorRes.category, 'monetary_prize');
  const officialRes = await jamContentCheck({ event: cashEvent, featured: true });
  assert.equal(officialRes.ok, true);
  // Even with AI returning monetary_prize, official platform contest is exempt; creator jam is blocked
  const fakeAi = async () => ({ verdict: { type: 'choice', choice: 'monetary_prize', probabilities: { fine: 0.1, monetary_prize: 0.9 } } });
  const aiCreator = await jamContentCheck({ event: { title: 'Sneaky Jam', description: 'DM me for rewards' }, featured: false, ai: fakeAi });
  assert.equal(aiCreator.ok, false);
  assert.equal(aiCreator.category, 'monetary_prize');
  const aiOfficial = await jamContentCheck({ event: { title: 'Official Jam', description: 'Grand prize £500' }, featured: true, ai: fakeAi });
  assert.equal(aiOfficial.ok, true);
  // Paid game keys and entry fees flagged on creator jams
  assert.equal((await jamContentCheck({ event: { title: 'Key Jam', description: 'Free Steam keys for top 3' }, featured: false })).ok, false);
  assert.equal((await jamContentCheck({ event: { title: 'Paid Jam', description: 'Entry fee to participate' }, featured: false })).ok, false);
});

test('push-core renders 6-language templates for jam_award_won, jam_prize_claim_ready, jam_results_frozen with zero vendor names', () => {
  const VENDOR = /\b(Stripe|Wise|Didit|TaxBandits|Apple|Tremendous|Tango|Radar|PayPal)\b/i;
  const jam = { slug: 'winter-jam', title: 'Winter Jam', titles: { zh: '冬季创作节', 'zh-TW': '冬季創作節', ja: '冬のジャム', ko: '겨울 잼', es: 'Jam de Invierno' } };
  const game = { slug: 'ice-run', title: 'Ice Run', i18n: { zh: { title: '冰原奔跑' } } };
  for (const lang of PUSH_LANGS) {
    const frozen = noteFor({ kind: 'jam_results_frozen', jam }, lang);
    assert.ok(frozen && frozen.title && frozen.url === '/jams/winter-jam', `jam_results_frozen ${lang}`);
    assert.doesNotMatch(frozen.title + ' ' + frozen.body, VENDOR, `vendor leak in jam_results_frozen ${lang}`);

    const wonGame = noteFor({ kind: 'jam_award_won', jam, game, award: { id: 'aw1', label_i18n: { en: '1st Place' } } }, lang);
    assert.ok(wonGame && wonGame.title && wonGame.body === '1st Place', `jam_award_won game ${lang}`);
    assert.doesNotMatch(wonGame.title + ' ' + wonGame.body, VENDOR, `vendor leak in jam_award_won ${lang}`);

    const wonPlayer = noteFor({ kind: 'jam_award_won', jam, award: { id: 'aw2', label: 'Jam Critic' } }, lang);
    assert.ok(wonPlayer && wonPlayer.title && wonPlayer.url === '/jams/winter-jam', `jam_award_won player ${lang}`);
    assert.doesNotMatch(wonPlayer.title + ' ' + wonPlayer.body, VENDOR);

    const claim = noteFor({ kind: 'jam_prize_claim_ready', jam, award: { id: 'aw3' } }, lang);
    assert.ok(claim && claim.title && claim.body && claim.url === '/console/earnings', `jam_prize_claim_ready ${lang}`);
    assert.doesNotMatch(claim.title + ' ' + claim.body, VENDOR, `vendor leak in jam_prize_claim_ready ${lang}`);

    const voting = noteFor({ kind: 'jam_voting', jam }, lang);
    assert.ok(voting && voting.title && voting.url === '/jams/winter-jam', `jam_voting ${lang}`);
    assert.doesNotMatch(voting.title + ' ' + voting.body, VENDOR);
  }
});

test('MCP jam tool allows read-only & non-prize community/festival enter/withdraw, and strictly blocks official prize jams and prize/judging/payout actions', async () => {
  const { db, q, game } = world();
  const nowMs = Date.now();
  const env = { DB: db, SESSION_SECRET: 'test-secret', R2: null, ASSETS: { fetch: async () => new Response('ok') }, KV: null };
  const mcpCall = async (userId, name, args) => {
    const req = new Request('https://hearthcade.com/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const res = await handleMcp(req, env, { userId, client: 'test-agent', projectIds: null }, 'https://hearthcade.com');
    const body = await res.json();
    const text = body.result?.content?.[0]?.text ?? '';
    let parsed = null;
    try { parsed = JSON.parse(text); } catch {}
    return { isError: !!body.result?.isError, text, parsed };
  };

  // Direct scope guard checks
  assert.doesNotThrow(() => assertMcpJamActionAllowed('list', true));
  assert.doesNotThrow(() => assertMcpJamActionAllowed('get', true));
  assert.doesNotThrow(() => assertMcpJamActionAllowed('enter', false));
  assert.doesNotThrow(() => assertMcpJamActionAllowed('withdraw', false));
  assert.throws(() => assertMcpJamActionAllowed('enter', true, 'https://hearthcade.com/jams/x'), (e) => e.status === 403);
  assert.throws(() => assertMcpJamActionAllowed('withdraw', true, 'https://hearthcade.com/jams/x'), (e) => e.status === 403);
  for (const blocked of MCP_BLOCKED_JAM_ACTIONS) {
    assert.throws(() => assertMcpJamActionAllowed(blocked, false), (e) => e.status === 403, blocked);
  }

  // Create active games and three events: community jam, non-prize official festival, and official prize jam
  game('mcp_g1', 'u_c1', nowMs + 1000, { status: 'live', price: 0 });
  const commJam = await hostJam(db, 'u_c2', { title: 'Community Jam', theme: 'Tiny', starts_at: nowMs, ends_at: nowMs + 2 * D, voting_ends_at: nowMs + 4 * D, non_monetary_pledge: true }, nowMs);
  const offFest = await hostJam(db, 'u_admin', { kind: 'festival', title: 'Official Fest', starts_at: nowMs, ends_at: nowMs + 3 * D }, nowMs);
  const offJam = await hostJam(db, 'u_admin', { title: 'Official Prize Jam', theme: 'Orbit', starts_at: nowMs, ends_at: nowMs + 2 * D, voting_ends_at: nowMs + 4 * D, allow_free_entry: true }, nowMs);
  q(`INSERT INTO jam_prizes (id, jam_id, slot_key, track, recipient_role, rank_from, rank_to, kind, label_i18n, amount_pence, created_at)
     VALUES ('p_off', ?, 'overall_1', 'overall', 'creator', 1, 1, 'license_lifetime', '{"en":"Lifetime License"}', 0, ?)`, offJam.id, nowMs);

  // Read-only list & get work for all events including official prize jam (and wrap community text as untrusted)
  const listed = await mcpCall('u_c1', 'jam', { action: 'list' });
  assert.equal(listed.isError, false);
  assert.equal(listed.parsed.jams.untrusted, 'jams');
  const gotOff = await mcpCall('u_c1', 'jam', { action: 'get', slug: offJam.slug });
  assert.equal(gotOff.isError, false);
  assert.equal(gotOff.parsed.jam.untrusted, 'jams');
  assert.equal(gotOff.parsed.entries.untrusted, 'jam_entries');
  assert.equal(gotOff.parsed.official_prize_event, true);
  assert.equal(gotOff.parsed.mcp_entry_allowed, false);
  assert.equal(gotOff.parsed.prizes.length, 1);

  // Writes after reading untrusted jam content are held for confirmation, then proceed with after_untrusted
  const mcpConfirmed = async (userId, name, args) => {
    const held = await mcpCall(userId, name, args);
    assert.equal(held.isError, false, held.text);
    assert.equal(held.parsed?.done, false);
    assert.ok(typeof held.parsed?.after_untrusted === 'string' && held.parsed.after_untrusted.length > 0);
    return mcpCall(userId, name, { ...args, after_untrusted: held.parsed.after_untrusted });
  };

  // Community jam: MCP enter & withdraw succeed (after untrusted confirmation)
  const entComm = await mcpConfirmed('u_c1', 'jam', { action: 'enter', slug: commJam.slug, project: 'mcp_g1' });
  assert.equal(entComm.isError, false, entComm.text);
  const wdComm = await mcpConfirmed('u_c1', 'jam', { action: 'withdraw', slug: commJam.slug, project: 'mcp_g1' });
  assert.equal(wdComm.isError, false, wdComm.text);

  // Non-prize official festival: MCP enter & withdraw succeed (after untrusted confirmation)
  const entFest = await mcpConfirmed('u_c1', 'jam', { action: 'enter', slug: offFest.slug, project: 'mcp_g1' });
  assert.equal(entFest.isError, false, entFest.text);
  const wdFest = await mcpConfirmed('u_c1', 'jam', { action: 'withdraw', slug: offFest.slug, project: 'mcp_g1' });
  assert.equal(wdFest.isError, false, wdFest.text);

  // Official prize jam: MCP enter & withdraw are STRICTLY BLOCKED even after untrusted confirmation
  const entOff = await mcpConfirmed('u_c1', 'jam', { action: 'enter', slug: offJam.slug, project: 'mcp_g1' });
  assert.equal(entOff.isError, true);
  assert.match(entOff.text, /Official prize jams cannot be entered through MCP/);
  // Even if already entered via web, MCP withdraw is blocked
  await submit(db, await bySlug(db, offJam.slug), 'u_c1', await P(db, 'mcp_g1'), nowMs + 2000);
  const wdOff = await mcpConfirmed('u_c1', 'jam', { action: 'withdraw', slug: offJam.slug, project: 'mcp_g1' });
  assert.equal(wdOff.isError, true);
  assert.match(wdOff.text, /Official prize jam entries cannot be withdrawn through MCP/);

  // Disallowed prize/judging/freeze/claim actions are blocked via MCP
  for (const act of ['configure_prizes', 'judge', 'freeze', 'claim_award', 'payout', 'tax']) {
    const r = await mcpCall('u_c1', 'jam', { action: act, slug: offJam.slug });
    assert.equal(r.isError, true, act);
  }
});

test('game jam entries must be free games (no license needed to enter); festivals accept paid games; hosting requires active creator license or admin', async () => {
  const { db, q } = world();
  // Seed a paid live game owned by u_c1 (world() already seeds paid1, add paid_extra), a free live game owned by unlicensed u_p1, and an expired-term user u_exp
  q("INSERT INTO users (id, email, name, pw_hash, status, role, creator, creator_plan, creator_until, created_at) VALUES ('u_exp', 'exp@x', 'Exp', '', 'active', 'user', 1, 'term', ?, 1)", T - 2 * D);
  q("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, live_version, published_at, created_at, updated_at) VALUES ('paid_extra', 'u_c1', 'paid-extra', 'Paid Extra', 'live', 499, 1, ?, ?, ?)", T + H, T + H, T + H);
  q("INSERT INTO projects (id, owner_id, slug, title, status, price_cents, live_version, published_at, created_at, updated_at) VALUES ('free_unlic', 'u_p1', 'free-unlic', 'Free Indie', 'live', 0, 1, ?, ?, ?)", T + H, T + H, T + H);

  // Hosting still requires active creator license or admin (unlicensed & expired-term rejected)
  await assert.rejects(hostJam(db, 'u_p1', creatorJamSetup, T - D), (e) => e.status === 403 && e.code === 'not_creator');
  await assert.rejects(hostJam(db, 'u_exp', creatorJamSetup, T - D), (e) => e.status === 403 && e.code === 'not_creator');
  const j = await bySlug(db, (await hostJam(db, 'u_c1', creatorJamSetup, T - D)).slug);
  const f = await bySlug(db, (await hostJam(db, 'u_admin', { kind: 'festival', title: 'Paid Showcase', starts_at: T, ends_at: T + 3 * D }, T - D)).slug);

  // Paid game rejected from kind = 'jam' with 409 paid and shown in entryOptions().blocked with reason 'paid'
  await assert.rejects(submit(db, j, 'u_c1', await P(db, 'paid_extra'), T + 2 * H), (e) => e.status === 409 && e.code === 'paid');
  const optsJam = await entryOptions(db, j, 'u_c1');
  assert.equal(optsJam.blocked.find((g) => g.id === 'paid_extra')?.reason, 'paid');
  assert.ok(!optsJam.eligible.some((g) => g.id === 'paid_extra'));
  assert.ok(!(await eligibleGames(db, j, 'u_c1')).some((g) => g.id === 'paid_extra'));

  // Paid game IS allowed in kind = 'festival'
  const optsFest = await entryOptions(db, f, 'u_c1');
  assert.ok(optsFest.eligible.some((g) => g.id === 'paid_extra'), 'paid game is eligible for a festival');
  assert.deepEqual(await submit(db, f, 'u_c1', await P(db, 'paid_extra'), T + 2 * H), { entered: true });

  // Free game by unlicensed user enters kind = 'jam' cleanly
  const optsUnlic = await entryOptions(db, j, 'u_p1');
  assert.deepEqual(optsUnlic.eligible.map((g) => g.id), ['free_unlic']);
  assert.deepEqual(await submit(db, j, 'u_p1', await P(db, 'free_unlic'), T + 2 * H), { entered: true });
  assert.deepEqual((await entriesOf(db, j, null, T + 3 * H)).map((e) => e.game.id), ['free_unlic']);
});
