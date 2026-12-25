// Official Game Jam & Festival automated judging, anti-manipulation auditing, immutable snapshot freeze,
// serial prize fulfillment, free entry passes, activatable commercial promos, player PlayClock badges,
// takedown holds/clawbacks, and three-channel notification fan-out.
//
// Standing rules enforced here:
//   - GBP integer pence only; cash prizes require settings.jam_cash_prizes_enabled and at least jam_cash_prize_min_cents (£150).
//   - Commercial promos (commission_promo, subsidy_pool) require settings.jam_commercial_promos_enabled && settings.gbp_prices_confirmed,
//     enforce commission_bps >= 500, enforce cashback-immune subsidy ceiling s <= (c - 2%) / (1 - 2%), and rely on the
//     DB partial unique index `project_promos_commercial_active` for mutual exclusion.
//   - Creator awards are strictly locked to projects.owner_id (never split to team members); player awards use
//     project_id = NULL and recipient_role = 'player'.
//   - Cash prizes are 100% decided by Stage 2 official jury with >= 1 independent judge (is_independent = 1), never
//     community votes, and claiming NEVER requires purchasing a creator license.
//   - A cash prize never enters a creator's balance or a withdrawal (sanchai, 2026-12-22): once the winner's checks are
//     done, an admin pays it from the company's business account and records it (src/prize-payments.ts).
//   - Serial execution under job_locks ('jam_judge', 'jam_awards'); chunked D1 IN/batch <= 60 bindings; zero vendor names
//     in user-facing copy.
import { AppError, bad, forbidden, notFound, type Env, type Project } from './env';
import { acquire, release, withLease, renew, type Lease } from './locks';
import { getSettings, type Settings } from './settings';
import { budgetOf, setGameStorage } from './storage';
import { enqueueMail, notifyAdmins } from './mail';
import { NO_PAYOUT_COUNTRIES, payoutCountryOpen, profileOf } from './payouts';
import { WINNER_STEPS, payeeOf } from './prize-payee';
import { alertPaidStopped, livePayment } from './prize-payments';
import { verifiedSeconds } from './play-clock';
import { logEvent } from './projects';
import { undeployGame } from './deploy';
import { resolveSiteOrigins } from './sites';
import { gbp, money } from './money';
import { clamp, hmacHex, now, parseJson, rid } from './util';
import { currentLicense, grantPrizeLicense, restorePrizeLicense, revokePrizeLicense } from './license';
// @ts-ignore plain JS module
import { createKeys, showKey } from './coupons.js';
import { lockEntriesAtClose } from './jams.js';

// ---- Constants & Types ----------------------------------------------------------------------------------------------

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;
export const D1_CHUNK = 60;
export const D1_BATCH_CHUNK = 50;
export const MIN_COMMISSION_BPS = 500;
/** How long a cash winner has to claim and complete the checks (setting jam_prize_claim_days). */
export const claimWindowMs = (s: Pick<Settings, 'jam_prize_claim_days'>) => Math.max(1, Math.min(180, Math.round(s.jam_prize_claim_days) || 14)) * DAY_MS;
/** The smallest cash prize an event can offer (setting jam_cash_prize_min_cents). */
export const cashPrizeMin = (s: Pick<Settings, 'jam_cash_prize_min_cents'>) => Math.max(100, Math.round(s.jam_cash_prize_min_cents) || 15_000);
/** Days before the end of the claim window when a winner who still has something to do is reminded. */
export const CLAIM_REMINDER_DAYS = [7, 2] as const;
export const DEFAULT_PROMO_ACTIVATE_DAYS = 180;
export const MAX_PROMO_ACTIVATE_DAYS = 365;
export const DEFAULT_PROMO_DURATION_DAYS = 90;
export const DEFAULT_SPOTLIGHT_DAYS = 7;
export const SPOTLIGHT_MAX_CONCURRENT = 2;
export const JAM_JUDGE_LEASE = 'jam_judge';
export const JAM_AWARDS_LEASE = 'jam_awards';
export const LEASE_TTL_MS = 5 * 60_000;
/** Judges who must score every criterion of each cash prize winner, at least one of them independent (owner decision 2026-12-19). */
export const CASH_MIN_FULL_JUDGES = 2;
export const OFFICIAL_VOTER_MIN_AGE_MS = 14 * DAY_MS;
export const COMMUNITY_VOTER_MIN_AGE_MS = 3 * DAY_MS;

export const PRIZE_KINDS = [
  'badge',
  'license_term',
  'license_lifetime',
  'spotlight',
  'main_shelf',
  'storage_boost',
  'assistant_boost',
  'commission_promo',
  'subsidy_pool',
  'game_key',
  'cash_gbp',
] as const;
export type PrizeKind = (typeof PRIZE_KINDS)[number];
export type JudgingMode = 'community' | 'hybrid' | 'jury' | 'telemetry';
export type ResultsStatus = 'open' | 'auditing' | 'jury_review' | 'frozen';
export type AwardStatus =
  | 'pending'
  | 'awaiting_claim'
  | 'checking'
  | 'held'
  | 'fulfilled'
  | 'fallback_fulfilled'
  | 'expired'
  | 'revoked';
export type RecipientRole = 'creator' | 'player';

export interface WeightedVote {
  score: number;
  weight: number;
}

export interface JamRow {
  id: string;
  slug: string;
  host_id: string;
  kind: 'jam' | 'festival';
  title: string;
  theme: string | null;
  description: string | null;
  criteria: string;
  new_only: number;
  starts_at: number;
  ends_at: number;
  voting_ends_at: number | null;
  featured: number;
  status: string;
  allow_free_entry: number;
  judging_mode: JudgingMode;
  audit_hours: number;
  min_play_seconds: number;
  official_rules_url: string | null;
  results_status: ResultsStatus;
  results_frozen_at: number | null;
  results_frozen_by: string | null;
  lang?: string | null;
}

export interface JamPrizeRow {
  id: string;
  jam_id: string;
  slot_key: string;
  track: string;
  recipient_role: RecipientRole;
  rank_from: number;
  rank_to: number;
  kind: PrizeKind;
  label_i18n: string;
  amount_pence: number;
  config_json: string;
  created_at: number;
}

export interface JamAwardRow {
  id: string;
  jam_id: string;
  prize_id: string;
  project_id: string | null;
  user_id: string;
  recipient_role: RecipientRole;
  rank: number | null;
  kind: PrizeKind;
  amount_pence: number;
  hold_free_pence: number;
  config_json: string;
  status: AwardStatus;
  claim_due_at: number | null;
  claimed_at: number | null;
  fulfilled_at: number | null;
  revoked_at: number | null;
  revoked_reason: string | null;
  check_reason?: string | null;
  pay_ready_at?: number | null;
  passed_from?: string | null;
  ledger_event_key: string | null;
  clawback_event_key: string | null;
  evidence_json: string | null;
  created_at: number;
  updated_at: number;
}

export interface JamPassRow {
  id: string;
  jam_id: string;
  user_id: string;
  project_id: string | null;
  status: 'issued' | 'bound' | 'consumed' | 'revoked' | 'expired';
  issued_at: number;
  expires_at: number;
}

export interface ProjectPromoRow {
  id: string;
  project_id: string;
  award_id: string | null;
  kind: 'spotlight' | 'commission_bps' | 'subsidy_pool';
  status: 'pending_activation' | 'active' | 'expired' | 'revoked';
  value_int: number;
  cap_pence: number;
  spent_pence: number;
  activate_by: number | null;
  duration_days: number | null;
  starts_at: number | null;
  ends_at: number | null;
  previous_featured: number;
  revoked_at: number | null;
}

export interface CommunityAuditEntry {
  project_id: string;
  owner_id: string;
  frozen_version: number | null;
  submitted_at: number;
  open_implementation: boolean;
  raw_voters: number;
  valid_voters: number;
  effective_votes: number;
  flagged_voters: number;
  community_raw: number | null;
  community_bayes: number | null;
  criteria_scores: Record<string, number>;
  telemetry_plays: number;
  telemetry_seconds: number;
  audit_flags: string[];
  rank: number | null;
}

export interface CommunityAuditResult {
  jam_id: string;
  featured: boolean;
  criteria: string[];
  median_votes: number;
  prior_m: number;
  min_effective_votes: number;
  global_criteria_means: Record<string, number>;
  entries: CommunityAuditEntry[];
  top20_finalists: string[];
  has_redline_flags: boolean;
}

export interface JuryRubricScore {
  project_id: string;
  judge_id: string;
  criterion: string;
  score: number;
}

export interface JuryRankingBatch {
  batch_id: string;
  judge_id: string;
  order: string[];
}

export interface PlackettLuceOptions {
  priorStrength?: number;
  maxIterations?: number;
  tolerance?: number;
  scaleMode?: 'fixed' | 'std';
  scale?: number;
  projectIds?: string[];
}

export interface PlackettLuceResult {
  theta: Record<string, number>;
  normalized: Record<string, number>;
  visits: Record<string, number>;
  connected: boolean;
  converged: boolean;
  iterations: number;
  scaleUsed: number;
}

export interface RankingCandidate {
  project_id: string;
  final_score: number | null;
  untrimmed_jury_mean: number | null;
  criteria_scores: Record<string, number>;
  valid_voters: number;
  telemetry_seconds: number;
  submitted_at: number;
}

export interface FreezeOptions {
  actorId?: string;
  now?: number;
  primaryCriterion?: string | null;
  tiebreakVotes?: Record<string, number>;
  juryScaleMode?: 'fixed' | 'std';
  playerWinners?: Record<string, string[]>;
  force?: boolean;
}

export interface FreezeResult {
  jam_id: string;
  already_frozen: boolean;
  frozen_at: number;
  entries_snapshotted: number;
  awards_created: number;
  top_ranks: { project_id: string; owner_id: string; rank: number | null; final_score: number | null }[];
}

export interface CreateJamPrizeInput {
  slot_key: string;
  track?: string;
  recipient_role?: RecipientRole;
  rank_from: number;
  rank_to: number;
  kind: PrizeKind;
  label_i18n: string | Record<string, string>;
  amount_pence?: number;
  config?: Record<string, unknown>;
}

// ---- Helpers --------------------------------------------------------------------------------------------------------

const round4 = (v: number) => Math.round(v * 10_000) / 10_000;
const escHtml = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
const originOf = (env: Env) => env.PUBLIC_ORIGIN || 'https://hearthcade.com';
const creatorOriginOf = (env: Env) => resolveSiteOrigins({ ...env, PUBLIC_ORIGIN: originOf(env) }, new URL(originOf(env))).creator;

function chunkArray<T>(list: readonly T[], size = D1_CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

async function queryInChunks<T>(
  db: D1Database,
  ids: readonly string[],
  build: (placeholders: string, chunk: string[]) => { sql: string; args: unknown[] },
  chunkSize = D1_CHUNK,
): Promise<T[]> {
  const unique = [...new Set(ids.filter((x) => typeof x === 'string' && x.length > 0))];
  if (!unique.length) return [];
  const results: T[] = [];
  for (const part of chunkArray(unique, chunkSize)) {
    const placeholders = part.map(() => '?').join(',');
    const { sql, args } = build(placeholders, part);
    const res = await db.prepare(sql).bind(...args).all<T>();
    if (res.results?.length) results.push(...res.results);
  }
  return results;
}

async function batchInChunks(db: D1Database, stmts: D1PreparedStatement[], chunkSize = D1_BATCH_CHUNK): Promise<void> {
  for (let i = 0; i < stmts.length; i += chunkSize) {
    await db.batch(stmts.slice(i, i + chunkSize));
  }
}

async function readBoolSetting(env: Env, s: Record<string, unknown>, key: string): Promise<boolean> {
  if (key in s) return !!s[key];
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first<{ value: string }>().catch(() => null);
  if (!row) return false;
  try {
    return JSON.parse(row.value) === true;
  } catch {
    return false;
  }
}

async function commercialPromosOpen(env: Env, s?: Settings): Promise<boolean> {
  const st = (s ?? (await getSettings(env, true))) as unknown as Record<string, unknown>;
  const enabled = await readBoolSetting(env, st, 'jam_commercial_promos_enabled');
  const confirmed = await readBoolSetting(env, st, 'gbp_prices_confirmed');
  return enabled && confirmed;
}

async function cashPrizesOpen(env: Env, s?: Settings): Promise<boolean> {
  const st = (s ?? (await getSettings(env, true))) as unknown as Record<string, unknown>;
  return readBoolSetting(env, st, 'jam_cash_prizes_enabled');
}

function canonicalEmail(raw: string): string {
  const e = String(raw || '').trim().toLowerCase().slice(0, 254);
  const at = e.lastIndexOf('@');
  if (at <= 0) return e;
  let local = e.slice(0, at);
  let domain = e.slice(at + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  const plus = local.indexOf('+');
  if (plus >= 0) local = local.slice(0, plus);
  if (domain === 'gmail.com') local = local.replace(/\./g, '');
  return `${local}@${domain}`;
}

async function deletedAbuseHash(secret: string, kind: 'email' | 'card', value: string): Promise<string> {
  const key = String(secret || '') || 'hearthcade-abuse-salt';
  const norm = kind === 'email' ? canonicalEmail(value) : String(value || '').trim();
  return hmacHex(key, `deleted-abuse:${kind}:${norm}`);
}

/**
 * Cashback-immune platform subsidy ceiling (Report §7.4 & §8.1):
 *   s <= (c - 2%) / (1 - 2%)
 * where c is the effective platform commission rate (e.g. 15% standard -> <= 13%, default cap 12%;
 * 8% Open Implementation -> <= 6%, tightened to 5%-6%).
 */
export function maxCashbackImmuneSubsidyBps(commissionBps: number): number {
  const c = Math.max(0, commissionBps) / 10_000;
  if (c <= 0.02) return 0;
  const exactBps = Math.floor(((c - 0.02) / (1 - 0.02)) * 10_000);
  // Conservative defaults: 1200 bps (12%) at 15% commission, 600 bps (6%) at 8% Open Impl commission
  const conservativeCap = commissionBps <= 800 ? 600 : commissionBps <= 1500 ? 1200 : exactBps;
  return Math.max(0, Math.min(exactBps, conservativeCap));
}

/** Whole-percent cashback-immune ceiling for subsidy_pool promos (6% at 8% Open Impl, 12% at 15% standard). */
export function maxCashbackImmuneSubsidyPercent(commissionBps: number): number {
  return Math.floor(maxCashbackImmuneSubsidyBps(commissionBps) / 100);
}

// ---- 1. Pure Judging & Statistical Math -----------------------------------------------------------------------------

/**
 * Continuous linearly ramped trim fraction alpha(W_pre) (Report §6.3):
 *   alpha(W_pre) = 0.10 * clamp((W_pre - 5) / 10, 0, 1)
 * Zero trim for W_pre <= 5, linear ramp over (5, 15), symmetric 10% for W_pre >= 15.
 */
export function trimAlpha(wPre: number): number {
  if (!(wPre > 5)) return 0;
  return 0.1 * clamp((wPre - 5) / 10, 0, 1);
}

/**
 * Continuous ramped weighted-mass trimmed mean (Report §6.3).
 * Trims exact weight mass alpha(W_pre) * W_pre from each tail (proportionally splitting votes that straddle a cut).
 * Prevents the 5x shill-inversion bug of count-based trimming and eliminates the n=9->10 cliff.
 */
export function weightedMassTrimmedMean(votes: readonly WeightedVote[]): {
  wPre: number;
  alpha: number;
  trimmedMean: number | null;
  rawWeightedMean: number | null;
} {
  const valid = votes.filter((v) => Number.isFinite(v.score) && Number.isFinite(v.weight) && v.weight > 0);
  if (!valid.length) return { wPre: 0, alpha: 0, trimmedMean: null, rawWeightedMean: null };
  let wPre = 0;
  let rawSum = 0;
  for (const v of valid) {
    wPre += v.weight;
    rawSum += v.score * v.weight;
  }
  const rawWeightedMean = rawSum / wPre;
  const alpha = trimAlpha(wPre);
  if (alpha <= 0) {
    return { wPre, alpha: 0, trimmedMean: rawWeightedMean, rawWeightedMean };
  }
  const sorted = [...valid].sort((a, b) => a.score - b.score);
  const lo = alpha * wPre;
  const hi = wPre - lo;
  let cursor = 0;
  let keptWeight = 0;
  let keptSum = 0;
  for (const v of sorted) {
    const start = cursor;
    const end = cursor + v.weight;
    cursor = end;
    const overlap = Math.max(0, Math.min(end, hi) - Math.max(start, lo));
    if (overlap > 0) {
      keptWeight += overlap;
      keptSum += v.score * overlap;
    }
  }
  return {
    wPre,
    alpha,
    trimmedMean: keptWeight > 0 ? keptSum / keptWeight : rawWeightedMean,
    rawWeightedMean,
  };
}

/**
 * Bayesian smoothed community criterion score (Report §6.3):
 *   Score = (W_pre * R_trim + m * C) / (W_pre + m)
 * Strictly uses pre-trim mass v = W_pre (never post-trim weight) so monotonicity holds.
 */
export function bayesianCommunityScore(wPre: number, rTrim: number, priorM: number, globalMeanC: number): number {
  const v = Math.max(0, wPre);
  const m = Math.max(0, priorM);
  if (v + m <= 0) return globalMeanC;
  return (v * rTrim + m * globalMeanC) / (v + m);
}

/** Dynamic Bayesian prior m and min_effective_votes floor (Report §6.3). */
export function communityParams(featured: boolean, medianVotes: number): { priorM: number; minEffectiveVotes: number } {
  const med = Math.max(0, medianVotes);
  if (featured) {
    return {
      priorM: Math.max(10, Math.round(0.5 * med)),
      minEffectiveVotes: Math.max(5, Math.round(0.3 * med)),
    };
  }
  return {
    priorM: Math.max(5, Math.round(0.25 * med)),
    minEffectiveVotes: 3,
  };
}

/** Median of a numeric array (0 when empty). */
export function medianOf(values: readonly number[]): number {
  const sorted = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  const n = sorted.length;
  if (!n) return 0;
  const mid = Math.floor(n / 2);
  return n % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Stage 2 Olympic trimmed mean with mandatory n >= 3 NaN guard (Report §6.2 & §6.3).
 * Drops 1 highest and 1 lowest ONLY when n >= 3; returns plain mean for n = 1 or n = 2; null for n = 0.
 */
export function olympicTrimmedMean(scores: readonly number[]): number | null {
  const valid = scores.filter((s) => Number.isFinite(s));
  const n = valid.length;
  if (n === 0) return null;
  if (n < 3) {
    return valid.reduce((a, b) => a + b, 0) / n;
  }
  const sorted = [...valid].sort((a, b) => a - b);
  let sum = 0;
  for (let i = 1; i < n - 1; i++) sum += sorted[i];
  return sum / (n - 2);
}

/** Aggregates Stage 2 Rubric jury scores per entry using Olympic trimmed mean (with n >= 3 guard) + untrimmed mean. */
export function scoreJuryRubric(
  scores: readonly JuryRubricScore[],
  criteria: readonly string[],
  weights?: Record<string, number>,
): Map<string, { jury_score: number; untrimmed_jury_mean: number; criteria_scores: Record<string, number>; judges: number }> {
  const byProject = new Map<string, Map<string, number[]>>();
  const judgesByProject = new Map<string, Set<string>>();
  for (const row of scores) {
    if (!Number.isFinite(row.score)) continue;
    let cmap = byProject.get(row.project_id);
    if (!cmap) {
      cmap = new Map();
      byProject.set(row.project_id, cmap);
    }
    const list = cmap.get(row.criterion) || [];
    list.push(row.score);
    cmap.set(row.criterion, list);
    let jset = judgesByProject.get(row.project_id);
    if (!jset) {
      jset = new Set();
      judgesByProject.set(row.project_id, jset);
    }
    jset.add(row.judge_id);
  }
  const out = new Map<string, { jury_score: number; untrimmed_jury_mean: number; criteria_scores: Record<string, number>; judges: number }>();
  for (const [pid, cmap] of byProject) {
    const keys = criteria.length ? criteria.filter((c) => cmap.has(c)) : [...cmap.keys()];
    if (!keys.length) continue;
    const cScores: Record<string, number> = {};
    let trimNum = 0;
    let untrimNum = 0;
    let wDen = 0;
    for (const c of keys) {
      const vals = cmap.get(c)!;
      const w = weights && weights[c] > 0 ? weights[c] : 1;
      const tm = olympicTrimmedMean(vals);
      if (tm == null) continue;
      const um = vals.reduce((a, b) => a + b, 0) / vals.length;
      cScores[c] = round4(tm);
      trimNum += tm * w;
      untrimNum += um * w;
      wDen += w;
    }
    if (wDen > 0) {
      out.set(pid, {
        jury_score: round4(trimNum / wDen),
        untrimmed_jury_mean: round4(untrimNum / wDen),
        criteria_scores: cScores,
        judges: judgesByProject.get(pid)?.size || 0,
      });
    }
  }
  return out;
}

/**
 * Calibrated Logistic map compressing Plackett-Luce latent strength theta in (-inf, +inf) to (1, 5) (Report §6.3):
 *   jury_norm_i = 1 + 4 / (1 + exp(-theta_i / s))
 */
export function logisticNormalizeTheta(
  thetaMap: Record<string, number>,
  opts: { scaleMode?: 'fixed' | 'std'; scale?: number } = {},
): { normalized: Record<string, number>; scaleUsed: number } {
  const keys = Object.keys(thetaMap);
  if (!keys.length) return { normalized: {}, scaleUsed: 1 };
  let s = opts.scale && opts.scale > 0 ? opts.scale : 1.0;
  if (opts.scaleMode === 'std' && keys.length >= 2) {
    const vals = keys.map((k) => thetaMap[k]);
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const variance = vals.reduce((a, v) => a + (v - mean) ** 2, 0) / vals.length;
    const sd = Math.sqrt(variance);
    if (sd > 1e-6) s = sd;
  }
  const normalized: Record<string, number> = {};
  for (const k of keys) {
    const z = clamp(thetaMap[k] / s, -40, 40);
    normalized[k] = round4(1 + 4 / (1 + Math.exp(-z)));
  }
  return { normalized, scaleUsed: s };
}

/** Checks whether the comparison graph induced by ranking batches is connected across all items. */
export function isComparisonGraphConnected(projectIds: readonly string[], rankings: readonly JuryRankingBatch[]): boolean {
  if (projectIds.length <= 1) return true;
  const adj = new Map<string, Set<string>>();
  for (const id of projectIds) adj.set(id, new Set());
  for (const b of rankings) {
    const uniq = [...new Set(b.order)].filter((id) => adj.has(id));
    for (let i = 0; i < uniq.length; i++) {
      for (let j = i + 1; j < uniq.length; j++) {
        adj.get(uniq[i])!.add(uniq[j]);
        adj.get(uniq[j])!.add(uniq[i]);
      }
    }
  }
  const seen = new Set<string>();
  const queue = [projectIds[0]];
  seen.add(projectIds[0]);
  while (queue.length) {
    const cur = queue.shift()!;
    for (const nxt of adj.get(cur) || []) {
      if (!seen.has(nxt)) {
        seen.add(nxt);
        queue.push(nxt);
      }
    }
  }
  return seen.size === projectIds.length;
}

/**
 * Bayesian Plackett-Luce MAP solver with Gaussian N(0, 1/lambda) prior (Report §6.2 & §6.3).
 * Strictly concave objective guarantees a unique finite global optimum even with undefeated entries.
 */
export function solvePlackettLuce(rankings: readonly JuryRankingBatch[], opts: PlackettLuceOptions = {}): PlackettLuceResult {
  const lambda = opts.priorStrength != null && opts.priorStrength > 0 ? opts.priorStrength : 0.5;
  const maxIter = opts.maxIterations ?? 200;
  const tol = opts.tolerance ?? 1e-7;
  const idSet = new Set<string>(opts.projectIds || []);
  for (const b of rankings) for (const pid of b.order) idSet.add(pid);
  const ids = [...idSet].sort();
  const n = ids.length;
  const idx = new Map(ids.map((id, i) => [id, i]));
  const visits: Record<string, number> = Object.fromEntries(ids.map((id) => [id, 0]));
  const batches: number[][] = [];
  for (const b of rankings) {
    const seen = new Set<string>();
    const row: number[] = [];
    for (const pid of b.order) {
      if (!seen.has(pid) && idx.has(pid)) {
        seen.add(pid);
        row.push(idx.get(pid)!);
        visits[pid] = (visits[pid] || 0) + 1;
      }
    }
    if (row.length >= 2) batches.push(row);
  }
  const connected = isComparisonGraphConnected(ids, rankings);
  const thetaArr = new Float64Array(n);

  const evalObj = (th: Float64Array): number => {
    let val = 0;
    for (const row of batches) {
      for (let r = 0; r < row.length - 1; r++) {
        let maxT = -Infinity;
        for (let j = r; j < row.length; j++) if (th[row[j]] > maxT) maxT = th[row[j]];
        let sumExp = 0;
        for (let j = r; j < row.length; j++) sumExp += Math.exp(th[row[j]] - maxT);
        val += th[row[r]] - (maxT + Math.log(sumExp));
      }
    }
    let reg = 0;
    for (let i = 0; i < n; i++) reg += th[i] * th[i];
    return val - 0.5 * lambda * reg;
  };

  let converged = n <= 1 || !batches.length;
  let iterations = 0;
  const grad = new Float64Array(n);
  const hess = new Float64Array(n);
  const step = new Float64Array(n);
  const trial = new Float64Array(n);

  if (!converged) {
    let curObj = evalObj(thetaArr);
    for (let iter = 1; iter <= maxIter; iter++) {
      iterations = iter;
      grad.fill(0);
      hess.fill(lambda);
      for (const row of batches) {
        for (let r = 0; r < row.length - 1; r++) {
          let maxT = -Infinity;
          for (let j = r; j < row.length; j++) if (thetaArr[row[j]] > maxT) maxT = thetaArr[row[j]];
          let sumExp = 0;
          for (let j = r; j < row.length; j++) sumExp += Math.exp(thetaArr[row[j]] - maxT);
          grad[row[r]] += 1;
          for (let j = r; j < row.length; j++) {
            const p = Math.exp(thetaArr[row[j]] - maxT) / sumExp;
            grad[row[j]] -= p;
            hess[row[j]] += p * (1 - p);
          }
        }
      }
      let maxGrad = 0;
      let dirDeriv = 0;
      for (let i = 0; i < n; i++) {
        grad[i] -= lambda * thetaArr[i];
        if (Math.abs(grad[i]) > maxGrad) maxGrad = Math.abs(grad[i]);
        step[i] = grad[i] / Math.max(hess[i], 1e-6);
        dirDeriv += grad[i] * step[i];
      }
      if (maxGrad < tol) {
        converged = true;
        break;
      }
      let lr = 1.0;
      let accepted = false;
      for (let bt = 0; bt < 25; bt++) {
        for (let i = 0; i < n; i++) trial[i] = thetaArr[i] + lr * step[i];
        const nextObj = evalObj(trial);
        if (nextObj >= curObj + 1e-4 * lr * dirDeriv) {
          thetaArr.set(trial);
          curObj = nextObj;
          accepted = true;
          break;
        }
        lr *= 0.5;
      }
      if (!accepted) break;
    }
  }

  // Zero-center theta (analytical identity at MAP optimum, removes tiny numerical drift)
  if (n > 0) {
    let mean = 0;
    for (let i = 0; i < n; i++) mean += thetaArr[i];
    mean /= n;
    for (let i = 0; i < n; i++) thetaArr[i] -= mean;
  }

  const theta: Record<string, number> = {};
  for (let i = 0; i < n; i++) theta[ids[i]] = round4(thetaArr[i]);
  const { normalized, scaleUsed } = logisticNormalizeTheta(theta, { scaleMode: opts.scaleMode, scale: opts.scale });
  return { theta, normalized, visits, connected, converged, iterations, scaleUsed };
}

/**
 * Balanced two-round Bayesian Plackett-Luce solver (Report §6.2 & §6.3):
 * Round 1 screens full finalist pool (balanced connected batches, targeting >= 4 visits/entry);
 * Round 2 ranks Top 5-6 finalists across the full jury panel so finalist ordering is strictly decided by Round 2
 * and positioned cleanly above non-finalists.
 */
export function solveTwoRoundPlackettLuce(
  round1Rankings: readonly JuryRankingBatch[],
  round2Rankings: readonly JuryRankingBatch[],
  opts: PlackettLuceOptions = {},
): PlackettLuceResult & { round1MinVisits: number; round2Finalists: string[]; round1Connected: boolean } {
  const r1Ids = new Set<string>(opts.projectIds || []);
  for (const b of round1Rankings) for (const pid of b.order) r1Ids.add(pid);
  for (const b of round2Rankings) for (const pid of b.order) r1Ids.add(pid);
  const allIds = [...r1Ids].sort();

  const r1 = solvePlackettLuce(round1Rankings, { ...opts, projectIds: allIds });
  const r1VisitVals = allIds.map((id) => r1.visits[id] || 0);
  const round1MinVisits = r1VisitVals.length ? Math.min(...r1VisitVals) : 0;

  if (!round2Rankings.length) {
    return { ...r1, round1MinVisits, round2Finalists: [], round1Connected: r1.connected };
  }

  const r2IdSet = new Set<string>();
  for (const b of round2Rankings) for (const pid of b.order) r2IdSet.add(pid);
  const finalists = [...r2IdSet].sort();
  const r2 = solvePlackettLuce(round2Rankings, { ...opts, projectIds: finalists });

  // Merge latent strengths: non-finalists keep Round 1 theta; finalists use Round 2 theta shifted strictly above
  // the best non-finalist so full-panel Round 2 order is strictly preserved at the top of the leaderboard.
  const nonFinalists = allIds.filter((id) => !r2IdSet.has(id));
  const maxNonFinalist = nonFinalists.length ? Math.max(...nonFinalists.map((id) => r1.theta[id] ?? 0)) : -1;
  const minFinalist = finalists.length ? Math.min(...finalists.map((id) => r2.theta[id] ?? 0)) : 0;
  const shift = nonFinalists.length ? maxNonFinalist - minFinalist + 0.5 : 0;

  const combinedTheta: Record<string, number> = {};
  const visits: Record<string, number> = {};
  for (const id of allIds) {
    visits[id] = (r1.visits[id] || 0) + (r2.visits[id] || 0);
    combinedTheta[id] = r2IdSet.has(id) ? round4((r2.theta[id] ?? 0) + shift) : round4(r1.theta[id] ?? 0);
  }
  const { normalized, scaleUsed } = logisticNormalizeTheta(combinedTheta, { scaleMode: opts.scaleMode, scale: opts.scale });
  return {
    theta: combinedTheta,
    normalized,
    visits,
    connected: r1.connected && r2.connected,
    converged: r1.converged && r2.converged,
    iterations: r1.iterations + r2.iterations,
    scaleUsed,
    round1MinVisits,
    round2Finalists: finalists,
    round1Connected: r1.connected,
  };
}

/** Builds balanced overlapping Round 1 batches ensuring high connectivity across all finalists. */
export function buildBalancedJuryBatches(
  projectIds: readonly string[],
  judgeIds: readonly string[],
  minVisitsPerProject = 4,
): { batch_id: string; judge_id: string; project_ids: string[] }[] {
  if (!projectIds.length || !judgeIds.length) return [];
  const totalSlots = projectIds.length * Math.min(minVisitsPerProject, judgeIds.length);
  const perJudge = Math.min(projectIds.length, Math.max(2, Math.ceil(totalSlots / judgeIds.length)));
  const out: { batch_id: string; judge_id: string; project_ids: string[] }[] = [];
  const n = projectIds.length;
  // Stride across cyclic shifted windows so every pair of consecutive batches overlaps strongly
  const step = Math.max(1, Math.floor(n / judgeIds.length));
  for (let j = 0; j < judgeIds.length; j++) {
    const start = (j * step) % n;
    const picked: string[] = [];
    for (let k = 0; k < perJudge; k++) picked.push(projectIds[(start + k) % n]);
    out.push({ batch_id: `r1:${j + 1}`, judge_id: judgeIds[j], project_ids: picked });
  }
  return out;
}

/**
 * Deterministic layered tie-breaker (Report §6.3):
 *   1. final_score DESC
 *   2. For jury / cash tracks (quality-first, BEFORE valid_voters):
 *      (a) untrimmed_jury_mean DESC
 *      (b) primary rubric criterion score DESC
 *      (c) independent-judge-led tiebreak runoff vote DESC
 *   3. Community / ultimate fallbacks:
 *      valid_voters DESC -> telemetry_seconds DESC -> submitted_at ASC -> project_id ASC
 */
export function compareJamCandidates(
  a: RankingCandidate,
  b: RankingCandidate,
  opts: { mode: 'jury' | 'cash' | 'hybrid' | 'community' | 'telemetry'; primaryCriterion?: string | null; tiebreakVotes?: Record<string, number> },
): number {
  const EPS = 1e-9;
  const fa = a.final_score ?? -Infinity;
  const fb = b.final_score ?? -Infinity;
  if (Math.abs(fb - fa) > EPS) return fb - fa;

  if (opts.mode === 'jury' || opts.mode === 'cash') {
    const ua = a.untrimmed_jury_mean ?? -Infinity;
    const ub = b.untrimmed_jury_mean ?? -Infinity;
    if (Math.abs(ub - ua) > EPS) return ub - ua;

    if (opts.primaryCriterion) {
      const pa = a.criteria_scores[opts.primaryCriterion] ?? -Infinity;
      const pb = b.criteria_scores[opts.primaryCriterion] ?? -Infinity;
      if (Math.abs(pb - pa) > EPS) return pb - pa;
    }

    if (opts.tiebreakVotes) {
      const ta = opts.tiebreakVotes[a.project_id] ?? 0;
      const tb = opts.tiebreakVotes[b.project_id] ?? 0;
      if (tb !== ta) return tb - ta;
    }
  }

  if (b.valid_voters !== a.valid_voters) return b.valid_voters - a.valid_voters;
  if (b.telemetry_seconds !== a.telemetry_seconds) return b.telemetry_seconds - a.telemetry_seconds;
  if (a.submitted_at !== b.submitted_at) return a.submitted_at - b.submitted_at;
  return a.project_id < b.project_id ? -1 : a.project_id > b.project_id ? 1 : 0;
}

// ---- 2. Anti-Manipulation Community Audit Aggregation ---------------------------------------------------------------

/**
 * Audits all community votes for a jam using chunked D1 queries (<= 60 bindings per statement):
 *   - PlayClock min_play_seconds verification via verifiedSeconds()
 *   - Team / owner / locked_members_json exclusion
 *   - Upgraded trustedVoter check (14d verified / paid purchase / >=2 non-jam games >=5 min for official jams)
 *   - IP (90d account_signins + vote ip_hash) / card_fp / payout recipient_hash collusion dedup (w = 0)
 *   - risk_bans & deleted_abuse_hashes (ban_flag = 1) exclusion (w = 0)
 *   - Same ip_hash + ua_hash burst cluster (>= 3 distinct voters on one entry -> w = 1/k each, total 1.0)
 *   - Single-game drive-by/sleeper voter downweighting (w = 0.2) & low-play 1-star sniper suppression (w = 0)
 *   - Continuous ramped weighted-mass trimmed mean + Bayesian smoothing (v = W_pre) + min_effective_votes floor
 */
export async function auditJamCommunityVotes(env: Env, jamId: string, at = now()): Promise<CommunityAuditResult> {
  const jam = await env.DB.prepare('SELECT * FROM jams WHERE id = ?').bind(jamId).first<JamRow>();
  if (!jam) throw notFound('Jam not found.');

  const criteria = parseJson<string[]>(jam.criteria, []);
  const featured = !!jam.featured;
  const minPlaySec = Math.max(0, Number(jam.min_play_seconds ?? 30));

  // Load eligible non-disqualified entries
  const entries = (
    await env.DB.prepare(
      `SELECT e.project_id, e.user_id AS entrant_id, e.version, e.locked_version, e.locked_members_json, e.submitted_at,
              p.owner_id, p.live_version, p.open_implementation, p.skill_price_cents
       FROM jam_entries e
       JOIN projects p ON p.id = e.project_id
       JOIN users u ON u.id = p.owner_id
       WHERE e.jam_id = ?
         AND e.disqualified_at IS NULL
         AND p.status != 'removed'
         AND p.hidden_at IS NULL
         AND COALESCE(p.age, 0) < 18
         AND u.status = 'active'
       ORDER BY e.submitted_at ASC, e.project_id ASC`,
    )
      .bind(jamId)
      .all<{
        project_id: string;
        entrant_id: string;
        version: number | null;
        locked_version: number | null;
        locked_members_json: string | null;
        submitted_at: number;
        owner_id: string;
        live_version: number | null;
        open_implementation: number;
        skill_price_cents: number;
      }>()
  ).results;

  const projectIds = entries.map((e) => e.project_id);
  const entrySet = new Set(projectIds);

  // Load current project members (chunked) and combine with locked_members_json + owner
  const teamByProject = new Map<string, Set<string>>();
  const allTeamUserIds = new Set<string>();
  for (const e of entries) {
    const s = new Set<string>([e.owner_id, e.entrant_id]);
    for (const mid of parseJson<string[]>(e.locked_members_json, [])) if (mid) s.add(mid);
    teamByProject.set(e.project_id, s);
    for (const u of s) allTeamUserIds.add(u);
  }
  const memberRows = await queryInChunks<{ project_id: string; user_id: string }>(env.DB, projectIds, (ph, chunk) => ({
    sql: `SELECT project_id, user_id FROM project_members WHERE project_id IN (${ph})`,
    args: chunk,
  }));
  for (const m of memberRows) {
    teamByProject.get(m.project_id)?.add(m.user_id);
    allTeamUserIds.add(m.user_id);
  }

  // Load all votes by active users
  const rawVotes = (
    await env.DB.prepare(
      `SELECT v.project_id, v.voter_id, v.criterion, v.score, v.at, v.ip_hash, v.ua_hash, v.play_seconds
       FROM jam_votes v
       JOIN users u ON u.id = v.voter_id AND u.status = 'active'
       WHERE v.jam_id = ?`,
    )
      .bind(jamId)
      .all<{
        project_id: string;
        voter_id: string;
        criterion: string;
        score: number;
        at: number;
        ip_hash: string | null;
        ua_hash: string | null;
        play_seconds: number;
      }>()
  ).results.filter((v) => entrySet.has(v.project_id));

  // Group per (project_id, voter_id)
  interface Ballot {
    project_id: string;
    voter_id: string;
    scores: Record<string, number>;
    at: number;
    ip_hash: string | null;
    ua_hash: string | null;
    vote_play_seconds: number;
    effective_play_seconds: number;
    weight: number;
    flags: Set<string>;
  }
  const ballotMap = new Map<string, Ballot>();
  const voterIds = new Set<string>();
  const voterProjects = new Map<string, Set<string>>();
  for (const v of rawVotes) {
    voterIds.add(v.voter_id);
    if (!voterProjects.has(v.voter_id)) voterProjects.set(v.voter_id, new Set());
    voterProjects.get(v.voter_id)!.add(v.project_id);
    const key = `${v.project_id}\u0000${v.voter_id}`;
    let b = ballotMap.get(key);
    if (!b) {
      b = {
        project_id: v.project_id,
        voter_id: v.voter_id,
        scores: {},
        at: v.at,
        ip_hash: v.ip_hash || null,
        ua_hash: v.ua_hash || null,
        vote_play_seconds: Number(v.play_seconds || 0),
        effective_play_seconds: 0,
        weight: 1.0,
        flags: new Set(),
      };
      ballotMap.set(key, b);
    }
    b.scores[v.criterion] = v.score;
    if (v.at > b.at) b.at = v.at;
    if (v.ip_hash && !b.ip_hash) b.ip_hash = v.ip_hash;
    if (v.ua_hash && !b.ua_hash) b.ua_hash = v.ua_hash;
    if (v.play_seconds > b.vote_play_seconds) b.vote_play_seconds = v.play_seconds;
  }

  const allVoterList = [...voterIds];
  const allRelevantUsers = [...new Set([...allVoterList, ...allTeamUserIds])];

  const jamStart = Number(jam.starts_at || 0);
  const jamClose = Number((jam.kind === 'jam' ? (jam.voting_ends_at ?? jam.ends_at) : jam.ends_at) || 0);

  // Chunked loads for PlayClock + Telemetry on jam entries
  const entryPlays = await queryInChunks<{
    project_id: string;
    user_id: string;
    kind: string | null;
    user_status: string | null;
    started_at: number;
    seen_at: number | null;
    gap_ms: number;
    seconds: number;
    counted: number;
  }>(env.DB, projectIds, (ph, chunk) => ({
    sql: `SELECT pl.project_id, pl.user_id, pl.kind, u.status AS user_status, pl.started_at, pl.seen_at, pl.gap_ms, pl.seconds, pl.counted
          FROM plays pl LEFT JOIN users u ON u.id = pl.user_id
          WHERE pl.env = 'live' AND pl.project_id IN (${ph})`,
    args: chunk,
  }));

  const playsByPair = new Map<string, typeof entryPlays>();
  const telemetryByProject = new Map<string, { plays: number; seconds: number }>();
  const playsByEntryUser = new Map<string, Map<string, typeof entryPlays>>();
  for (const pl of entryPlays) {
    const pairKey = `${pl.project_id}\u0000${pl.user_id}`;
    const arr = playsByPair.get(pairKey) || [];
    arr.push(pl);
    playsByPair.set(pairKey, arr);

    // Telemetry playtime rankings only count active non-team player sessions inside the jam window (JAM-2).
    const team = teamByProject.get(pl.project_id);
    const inWindow = pl.started_at >= jamStart && (!jamClose || pl.started_at <= jamClose);
    const isExternalActivePlayer =
      !!pl.user_id &&
      pl.user_status === 'active' &&
      pl.kind === 'player' &&
      !team?.has(pl.user_id);
    if (!inWindow || !isExternalActivePlayer) continue;

    let byUser = playsByEntryUser.get(pl.project_id);
    if (!byUser) {
      byUser = new Map();
      playsByEntryUser.set(pl.project_id, byUser);
    }
    const uarr = byUser.get(pl.user_id) || [];
    uarr.push(pl);
    byUser.set(pl.user_id, uarr);
  }
  for (const pid of projectIds) {
    const byUser = playsByEntryUser.get(pid);
    if (!byUser) {
      telemetryByProject.set(pid, { plays: 0, seconds: 0 });
      continue;
    }
    let countedPlays = 0;
    let totalSec = 0;
    for (const rows of byUser.values()) {
      for (const r of rows) if (r.counted) countedPlays++;
      const vs = verifiedSeconds(rows);
      totalSec += vs > 0 ? vs : rows.reduce((acc, r) => acc + Math.max(0, Number(r.seconds || 0)), 0);
    }
    telemetryByProject.set(pid, { plays: countedPlays, seconds: totalSec });
  }

  // Chunked loads for voter trust & anti-collusion signals
  const userRows = await queryInChunks<{
    id: string;
    email: string;
    role: string;
    created_at: number;
    email_verified_at: number | null;
  }>(env.DB, allVoterList, (ph, chunk) => ({
    sql: `SELECT id, email, role, created_at, email_verified_at FROM users WHERE id IN (${ph})`,
    args: chunk,
  }));
  const userById = new Map(userRows.map((u) => [u.id, u]));

  const paidBuyers = new Set(
    (
      await queryInChunks<{ user_id: string }>(env.DB, allVoterList, (ph, chunk) => ({
        sql: `SELECT DISTINCT user_id FROM purchases WHERE status = 'paid' AND price_cents > 0 AND user_id IN (${ph})`,
        args: chunk,
      }))
    ).map((r) => r.user_id),
  );

  // Other non-jam games played by voters (for upgraded trustedVoter & sleeper check)
  const otherPlays = await queryInChunks<{
    user_id: string;
    project_id: string;
    started_at: number;
    seen_at: number | null;
    gap_ms: number;
    seconds: number;
  }>(env.DB, allVoterList, (ph, chunk) => ({
    sql: `SELECT user_id, project_id, started_at, seen_at, gap_ms, seconds FROM plays WHERE env = 'live' AND user_id IN (${ph})`,
    args: chunk,
  }));
  const otherPlayStats = new Map<string, { games: number; seconds: number }>();
  const otherByVoterGame = new Map<string, Map<string, typeof otherPlays>>();
  for (const r of otherPlays) {
    if (entrySet.has(r.project_id)) continue;
    let gm = otherByVoterGame.get(r.user_id);
    if (!gm) {
      gm = new Map();
      otherByVoterGame.set(r.user_id, gm);
    }
    const arr = gm.get(r.project_id) || [];
    arr.push(r);
    gm.set(r.project_id, arr);
  }
  for (const [uid, gm] of otherByVoterGame) {
    let sec = 0;
    let games = 0;
    for (const rows of gm.values()) {
      const vs = verifiedSeconds(rows);
      const s = vs > 0 ? vs : rows.reduce((a, r) => a + Math.max(0, Number(r.seconds || 0)), 0);
      if (s > 0) {
        games++;
        sec += s;
      }
    }
    otherPlayStats.set(uid, { games, seconds: sec });
  }

  // 90-day sign-in IP hashes for voters and team members
  const since90 = at - 90 * DAY_MS;
  const signinRows = await queryInChunks<{ user_id: string; ip_hash: string | null; ua_hash: string | null }>(
    env.DB,
    allRelevantUsers,
    (ph, chunk) => ({
      sql: `SELECT user_id, ip_hash, ua_hash FROM account_signins WHERE at >= ? AND user_id IN (${ph})`,
      args: [since90, ...chunk],
    }),
  );
  const ipsByUser = new Map<string, Set<string>>();
  for (const r of signinRows) {
    if (!r.ip_hash) continue;
    let s = ipsByUser.get(r.user_id);
    if (!s) {
      s = new Set();
      ipsByUser.set(r.user_id, s);
    }
    s.add(r.ip_hash);
  }

  // Card fingerprints for voters and team members
  const cardRows = await queryInChunks<{ user_id: string; card_fp: string }>(env.DB, allRelevantUsers, (ph, chunk) => ({
    sql: `SELECT user_id, card_fp FROM account_cards WHERE user_id IN (${ph})`,
    args: chunk,
  }));
  const cardsByUser = new Map<string, Set<string>>();
  const allCardFps = new Set<string>();
  for (const r of cardRows) {
    if (!r.card_fp) continue;
    allCardFps.add(r.card_fp);
    let s = cardsByUser.get(r.user_id);
    if (!s) {
      s = new Set();
      cardsByUser.set(r.user_id, s);
    }
    s.add(r.card_fp);
  }

  // Payout recipient hashes for voters and team members
  const recRows = await queryInChunks<{ user_id: string; recipient_hash: string | null }>(
    env.DB,
    allRelevantUsers,
    (ph, chunk) => ({
      sql: `SELECT user_id, recipient_hash FROM payout_recipients WHERE recipient_hash IS NOT NULL AND user_id IN (${ph})`,
      args: chunk,
    }),
  );
  const recsByUser = new Map<string, Set<string>>();
  const allRecHashes = new Set<string>();
  for (const r of recRows) {
    if (!r.recipient_hash) continue;
    allRecHashes.add(r.recipient_hash);
    let s = recsByUser.get(r.user_id);
    if (!s) {
      s = new Set();
      recsByUser.set(r.user_id, s);
    }
    s.add(r.recipient_hash);
  }

  // Check risk_bans on cards, recipients, and creator_id
  const bannedValues = new Set<string>();
  const banCheckValues = [...allCardFps, ...allRecHashes];
  if (banCheckValues.length) {
    const bans = await queryInChunks<{ kind: string; value: string }>(env.DB, banCheckValues, (ph, chunk) => ({
      sql: `SELECT kind, value FROM risk_bans WHERE value IN (${ph})`,
      args: chunk,
    }));
    for (const b of bans) bannedValues.add(`${b.kind}:${b.value}`);
  }
  const bannedCreators = new Set(
    (
      await queryInChunks<{ creator_id: string }>(env.DB, allVoterList, (ph, chunk) => ({
        sql: `SELECT DISTINCT creator_id FROM risk_bans WHERE creator_id IN (${ph})`,
        args: chunk,
      }))
    ).map((r) => r.creator_id),
  );

  // Check deleted_abuse_hashes (ban_flag = 1) for voters
  const bannedVoters = new Set<string>(bannedCreators);
  const secret = env.SESSION_SECRET || '';
  const voterEmailHashes = new Map<string, string>();
  const voterCardHashes = new Map<string, string[]>();
  const allAbuseHashes: string[] = [];
  for (const uid of allVoterList) {
    const u = userById.get(uid);
    if (u?.email && !u.email.endsWith('@deleted.invalid')) {
      const h = await deletedAbuseHash(secret, 'email', u.email);
      voterEmailHashes.set(uid, h);
      allAbuseHashes.push(h);
    }
    const cs = cardsByUser.get(uid);
    if (cs?.size) {
      const arr: string[] = [];
      for (const fp of cs) {
        if (bannedValues.has(`card:${fp}`)) bannedVoters.add(uid);
        const h = await deletedAbuseHash(secret, 'card', fp);
        arr.push(h);
        allAbuseHashes.push(h);
      }
      voterCardHashes.set(uid, arr);
    }
    const rs = recsByUser.get(uid);
    if (rs?.size) {
      for (const rh of rs) if (bannedValues.has(`recipient:${rh}`)) bannedVoters.add(uid);
    }
  }
  if (allAbuseHashes.length) {
    const hits = await queryInChunks<{ kind: string; hash: string }>(env.DB, allAbuseHashes, (ph, chunk) => ({
      sql: `SELECT kind, hash FROM deleted_abuse_hashes WHERE ban_flag = 1 AND hash IN (${ph})`,
      args: chunk,
    }));
    const hitSet = new Set(hits.map((h) => `${h.kind}:${h.hash}`));
    for (const uid of allVoterList) {
      const eh = voterEmailHashes.get(uid);
      if (eh && hitSet.has(`email:${eh}`)) bannedVoters.add(uid);
      for (const ch of voterCardHashes.get(uid) || []) {
        if (hitSet.has(`card:${ch}`)) bannedVoters.add(uid);
      }
    }
  }

  // Precompute per-entry team IP / card / payout sets
  const teamSignals = new Map<string, { ips: Set<string>; cards: Set<string>; recs: Set<string> }>();
  for (const e of entries) {
    const ips = new Set<string>();
    const cards = new Set<string>();
    const recs = new Set<string>();
    for (const memberId of teamByProject.get(e.project_id) || []) {
      for (const ip of ipsByUser.get(memberId) || []) ips.add(ip);
      for (const c of cardsByUser.get(memberId) || []) cards.add(c);
      for (const r of recsByUser.get(memberId) || []) recs.add(r);
    }
    teamSignals.set(e.project_id, { ips, cards, recs });
  }

  // Evaluate PlayClock, team exclusion, voter trust, collusion, and 1-star sniper behavior per ballot
  const ballotsByVoter = new Map<string, Ballot[]>();
  for (const b of ballotMap.values()) {
    const arr = ballotsByVoter.get(b.voter_id) || [];
    arr.push(b);
    ballotsByVoter.set(b.voter_id, arr);

    // 1) PlayClock verification
    const pRows = playsByPair.get(`${b.project_id}\u0000${b.voter_id}`) || [];
    const hasSeen = pRows.some((r) => r.seen_at != null);
    let effSec = 0;
    if (hasSeen) {
      effSec = verifiedSeconds(pRows);
    } else if (b.vote_play_seconds > 0) {
      effSec = b.vote_play_seconds;
    } else if (pRows.some((r) => r.seconds > 0)) {
      effSec = pRows.reduce((a, r) => a + Math.max(0, Number(r.seconds || 0)), 0);
    } else if (minPlaySec <= 30 && pRows.some((r) => r.counted === 1)) {
      effSec = 30;
    }
    b.effective_play_seconds = effSec;
    if (effSec < minPlaySec) {
      b.weight = 0;
      b.flags.add('insufficient_play');
    }

    // 2) Team / owner / locked_members_json exclusion
    if (teamByProject.get(b.project_id)?.has(b.voter_id)) {
      b.weight = 0;
      b.flags.add('team_member');
    }

    // 3) Risk-banned / deleted-abuse-banned voter
    if (bannedVoters.has(b.voter_id)) {
      b.weight = 0;
      b.flags.add('banned_voter');
    }

    // 4) Voter trust (upgraded for official jams)
    const u = userById.get(b.voter_id);
    const hasPurchase = paidBuyers.has(b.voter_id);
    const other = otherPlayStats.get(b.voter_id) || { games: 0, seconds: 0 };
    const hasOtherPlay = other.games >= 2 && other.seconds >= 300;
    if (!u) {
      b.weight = 0;
      b.flags.add('untrusted_voter');
    } else if (u.role !== 'admin' && !hasPurchase) {
      const age = b.at - u.created_at;
      if (!u.email_verified_at || age < COMMUNITY_VOTER_MIN_AGE_MS) {
        if (!hasOtherPlay) {
          b.weight = 0;
          b.flags.add('untrusted_voter');
        }
      } else if (featured && age < OFFICIAL_VOTER_MIN_AGE_MS && !hasOtherPlay) {
        b.weight = Math.min(b.weight, 0.2);
        b.flags.add('low_trust_new_account');
      }
    }

    // 5) Direct collusion with entry owner/team (IP / card / payout recipient)
    const ts = teamSignals.get(b.project_id);
    if (ts) {
      const voterIps = new Set<string>(ipsByUser.get(b.voter_id) || []);
      if (b.ip_hash) voterIps.add(b.ip_hash);
      for (const ip of voterIps) {
        if (ts.ips.has(ip)) {
          b.weight = 0;
          b.flags.add('collusion_ip');
          break;
        }
      }
      for (const c of cardsByUser.get(b.voter_id) || []) {
        if (ts.cards.has(c)) {
          b.weight = 0;
          b.flags.add('collusion_card');
          break;
        }
      }
      for (const r of recsByUser.get(b.voter_id) || []) {
        if (ts.recs.has(r)) {
          b.weight = 0;
          b.flags.add('collusion_payout');
          break;
        }
      }
    }
  }

  // 6) Single-game drive-by/sleeper downweighting & low-play 1-star sniper suppression
  const manyEntries = entries.length >= 3;
  for (const [uid, list] of ballotsByVoter) {
    const u = userById.get(uid);
    const hasPurchase = paidBuyers.has(uid);
    const other = otherPlayStats.get(uid) || { games: 0, seconds: 0 };
    const established = u?.role === 'admin' || hasPurchase || (other.games >= 2 && other.seconds >= 300);

    // Single-game drive-by voter on a multi-entry jam (anti-friend-brigade)
    if (manyEntries && list.length === 1 && !established) {
      const b = list[0];
      if (b.weight > 0) {
        b.weight = Math.min(b.weight, 0.2);
        b.flags.add('single_game_sleeper');
      }
    }

    // 1-star sniper: gives all-1★ to >= 2 games with barely-passing play time while either giving 5★ to 1 game or zero >=3★
    const allOne = list.filter((b) => {
      const vals = Object.values(b.scores);
      return vals.length > 0 && vals.every((s) => s === 1);
    });
    const allFive = list.filter((b) => {
      const vals = Object.values(b.scores);
      return vals.length > 0 && vals.every((s) => s === 5);
    });
    const lowPlaySnipe = allOne.filter((b) => b.effective_play_seconds <= Math.max(minPlaySec * 1.25, minPlaySec + 15));
    const hasModerate = list.some((b) => {
      const vals = Object.values(b.scores);
      const avg = vals.length ? vals.reduce((a, x) => a + x, 0) / vals.length : 0;
      return avg >= 2 && avg <= 4.5;
    });
    if ((lowPlaySnipe.length >= 2 && allFive.length === 1) || (lowPlaySnipe.length >= 3 && !hasModerate)) {
      for (const b of lowPlaySnipe) {
        b.weight = 0;
        b.flags.add('sniper_1star');
      }
      for (const b of allFive) {
        if (b.weight > 0) {
          b.weight = Math.min(b.weight, 0.2);
          b.flags.add('sniper_boost');
        }
      }
    }
  }

  // 7) Same ip_hash + ua_hash burst cluster dedup per entry (>= 3 voters -> collective weight 1.0, each w <= 1/k)
  const clusterGroups = new Map<string, Ballot[]>();
  for (const b of ballotMap.values()) {
    if (b.weight <= 0 || !b.ip_hash) continue;
    const cKey = `${b.project_id}\u0000${b.ip_hash}\u0000${b.ua_hash || ''}`;
    const arr = clusterGroups.get(cKey) || [];
    arr.push(b);
    clusterGroups.set(cKey, arr);
  }
  for (const group of clusterGroups.values()) {
    if (group.length >= 3) {
      const share = 1 / group.length;
      for (const b of group) {
        b.weight = Math.min(b.weight, share);
        b.flags.add('ip_ua_cluster');
      }
    }
  }

  // Gather per-entry ballot lists & global criterion weighted means C^(k)
  const ballotsByProject = new Map<string, Ballot[]>();
  for (const e of entries) ballotsByProject.set(e.project_id, []);
  for (const b of ballotMap.values()) ballotsByProject.get(b.project_id)?.push(b);

  const globalNum: Record<string, number> = {};
  const globalDen: Record<string, number> = {};
  for (const c of criteria) {
    globalNum[c] = 0;
    globalDen[c] = 0;
  }
  const entryEffectiveVotes: number[] = [];
  for (const e of entries) {
    const list = ballotsByProject.get(e.project_id) || [];
    let wSum = 0;
    for (const b of list) {
      if (!(b.weight > 0)) continue;
      wSum += b.weight;
      for (const c of criteria) {
        const s = b.scores[c];
        if (Number.isFinite(s)) {
          globalNum[c] = (globalNum[c] || 0) + s * b.weight;
          globalDen[c] = (globalDen[c] || 0) + b.weight;
        }
      }
    }
    if (wSum > 0) entryEffectiveVotes.push(wSum);
  }

  const medianVotes = medianOf(entryEffectiveVotes);
  const { priorM, minEffectiveVotes } = communityParams(featured, medianVotes);
  const globalMeans: Record<string, number> = {};
  for (const c of criteria) {
    globalMeans[c] = globalDen[c] > 0 ? round4(globalNum[c] / globalDen[c]) : 3.0;
  }

  // Compute per-entry community_raw, criteria_scores, community_bayes
  const auditedEntries: CommunityAuditEntry[] = [];
  let hasRedlineFlags = false;
  for (const e of entries) {
    const list = ballotsByProject.get(e.project_id) || [];
    const rawVoters = list.length;
    const validBallots = list.filter((b) => b.weight > 0);
    const validVoters = validBallots.length;
    const flaggedVoters = list.filter((b) => b.flags.size > 0).length;
    const effectiveVotes = validBallots.reduce((a, b) => a + b.weight, 0);

    let rawTotal = 0;
    let rawCount = 0;
    for (const b of list) {
      for (const c of criteria) {
        if (Number.isFinite(b.scores[c])) {
          rawTotal += b.scores[c];
          rawCount++;
        }
      }
    }
    const communityRaw = rawCount > 0 ? round4(rawTotal / rawCount) : null;

    const criteriaScores: Record<string, number> = {};
    let bayesSum = 0;
    let bayesCount = 0;
    for (const c of criteria) {
      const wv: WeightedVote[] = [];
      for (const b of validBallots) {
        if (Number.isFinite(b.scores[c])) wv.push({ score: b.scores[c], weight: b.weight });
      }
      if (!wv.length) continue;
      const { wPre, trimmedMean } = weightedMassTrimmedMean(wv);
      if (trimmedMean != null) {
        const sc = bayesianCommunityScore(wPre, trimmedMean, priorM, globalMeans[c]);
        criteriaScores[c] = round4(sc);
        bayesSum += sc;
        bayesCount++;
      }
    }
    const communityBayes = bayesCount > 0 ? round4(bayesSum / bayesCount) : null;

    const flagSet = new Set<string>();
    for (const b of list) for (const f of b.flags) flagSet.add(f);
    const auditFlags = [...flagSet].sort();
    if (auditFlags.some((f) => f === 'collusion_ip' || f === 'collusion_card' || f === 'collusion_payout' || f === 'banned_voter')) {
      hasRedlineFlags = true;
    }

    const tel = telemetryByProject.get(e.project_id) || { plays: 0, seconds: 0 };
    auditedEntries.push({
      project_id: e.project_id,
      owner_id: e.owner_id,
      frozen_version: e.locked_version ?? e.version ?? e.live_version ?? null,
      submitted_at: e.submitted_at,
      open_implementation: !!e.open_implementation && !(Number(e.skill_price_cents) > 0),
      raw_voters: rawVoters,
      valid_voters: validVoters,
      effective_votes: round4(effectiveVotes),
      flagged_voters: flaggedVoters,
      community_raw: communityRaw,
      community_bayes: communityBayes,
      criteria_scores: criteriaScores,
      telemetry_plays: tel.plays,
      telemetry_seconds: tel.seconds,
      audit_flags: auditFlags,
      rank: null,
    });
  }

  // Assign community ranks (strictly honoring min_effective_votes floor)
  const rankable = auditedEntries.filter((e) => e.effective_votes >= minEffectiveVotes && e.community_bayes != null);
  rankable.sort((a, b) =>
    compareJamCandidates(
      {
        project_id: a.project_id,
        final_score: a.community_bayes,
        untrimmed_jury_mean: null,
        criteria_scores: a.criteria_scores,
        valid_voters: a.valid_voters,
        telemetry_seconds: a.telemetry_seconds,
        submitted_at: a.submitted_at,
      },
      {
        project_id: b.project_id,
        final_score: b.community_bayes,
        untrimmed_jury_mean: null,
        criteria_scores: b.criteria_scores,
        valid_voters: b.valid_voters,
        telemetry_seconds: b.telemetry_seconds,
        submitted_at: b.submitted_at,
      },
      { mode: 'community' },
    ),
  );
  rankable.forEach((e, i) => {
    e.rank = i + 1;
  });

  const top20Finalists = rankable.slice(0, 20).map((e) => e.project_id);

  return {
    jam_id: jamId,
    featured,
    criteria,
    median_votes: round4(medianVotes),
    prior_m: priorM,
    min_effective_votes: minEffectiveVotes,
    global_criteria_means: globalMeans,
    entries: auditedEntries,
    top20_finalists: top20Finalists,
    has_redline_flags: hasRedlineFlags,
  };
}

// ---- 3. Prize Slot Validation & Creation ----------------------------------------------------------------------------

/** Validates and inserts a jam prize slot with all compliance, floor, and settings gates enforced. */
export async function createJamPrize(env: Env, jamId: string, input: CreateJamPrizeInput, at = now()): Promise<JamPrizeRow> {
  const jam = await env.DB.prepare('SELECT * FROM jams WHERE id = ?').bind(jamId).first<JamRow>();
  if (!jam) throw notFound('Jam not found.');
  if (jam.results_status === 'frozen') throw new AppError(409, 'Cannot modify prizes after results are frozen.', 'results_frozen');

  const kind = input.kind;
  if (!PRIZE_KINDS.includes(kind)) throw bad(`Invalid prize kind: ${kind}.`);
  const role: RecipientRole = input.recipient_role === 'player' ? 'player' : 'creator';
  const rankFrom = Math.round(Number(input.rank_from));
  const rankTo = Math.round(Number(input.rank_to));
  if (!(rankFrom >= 1 && rankTo >= rankFrom)) throw bad('rank_from must be >= 1 and rank_to >= rank_from.');
  const slotKey = String(input.slot_key || '').trim().slice(0, 80);
  if (!slotKey) throw bad('slot_key is required.');
  const track = String(input.track || 'overall').trim().slice(0, 80) || 'overall';
  const amountPence = Math.max(0, Math.round(Number(input.amount_pence ?? 0)));
  const cfg = input.config && typeof input.config === 'object' ? input.config : {};

  // Non-featured community jams may ONLY configure non-monetary badges
  if (!jam.featured && kind !== 'badge') {
    throw forbidden('Community events may only award non-monetary recognition badges.');
  }
  if (kind === 'game_key' && role !== 'player') {
    throw bad('Official game_key awards are for players only.');
  }
  // Prizes that act on the winning game need a game: a player has none (review 2026-12-19 C3).
  if (role === 'player' && (kind === 'spotlight' || kind === 'main_shelf' || kind === 'storage_boost' || kind === 'commission_promo' || kind === 'subsidy_pool')) {
    throw bad('This prize applies to a winning game, so it can only go to creators.');
  }
  if (kind === 'game_key') {
    const keyProjectId = String(cfg.key_project_id || '');
    const keyGame = keyProjectId
      ? await env.DB.prepare("SELECT 1 FROM projects WHERE id = ? AND status = 'live' AND price_cents > 0").bind(keyProjectId).first()
      : null;
    if (!keyGame) throw bad('Choose a live paid game for the game key prize.');
  }
  // Cash goes only to the owners of games the official jury ranked: players are named by an admin, never by the jury
  if (kind === 'cash_gbp' && role === 'player') {
    throw new AppError(409, 'Cash prizes can only be awarded to games ranked by the official jury, not to players.', 'cash_requires_jury');
  }

  const s = await getSettings(env, true);
  if (kind === 'cash_gbp') {
    if (!(await cashPrizesOpen(env, s))) {
      throw forbidden('Cash prizes are currently disabled.');
    }
    if (amountPence < cashPrizeMin(s)) {
      throw bad(`Cash prizes must be at least ${gbp(cashPrizeMin(s))}.`);
    }
    if (jam.judging_mode !== 'jury') {
      throw new AppError(409, 'Events offering cash prizes must use official jury judging.', 'cash_requires_jury');
    }
  }
  if (kind === 'commission_promo' || kind === 'subsidy_pool') {
    if (!(await commercialPromosOpen(env, s))) {
      throw forbidden('Commercial promotional awards are not enabled yet.');
    }
    if (kind === 'commission_promo') {
      const bps = Math.round(Number(cfg.commission_bps ?? 0));
      if (!(bps >= MIN_COMMISSION_BPS)) {
        throw bad(`Promotional commission rate must be at least ${MIN_COMMISSION_BPS} bps (5%).`);
      }
    }
    if (kind === 'subsidy_pool') {
      const subPct = Math.round(Number(cfg.subsidy_percent ?? cfg.value_int ?? 0));
      const maxStd = maxCashbackImmuneSubsidyPercent(Math.round((s.platform_fee_percent || 15) * 100));
      if (!(subPct >= 1 && subPct <= maxStd)) {
        throw bad(`Subsidy percent must be between 1% and ${maxStd}%.`);
      }
    }
  }

  const labelStr = typeof input.label_i18n === 'string' ? input.label_i18n : JSON.stringify(input.label_i18n);
  const id = 'jp_' + rid(14);
  await env.DB.prepare(
    `INSERT INTO jam_prizes (id, jam_id, slot_key, track, recipient_role, rank_from, rank_to, kind, label_i18n, amount_pence, config_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, jamId, slotKey, track, role, rankFrom, rankTo, kind, labelStr, amountPence, JSON.stringify(cfg), at)
    .run();
  return (await env.DB.prepare('SELECT * FROM jam_prizes WHERE id = ?').bind(id).first<JamPrizeRow>())!;
}

// ---- 4. Immutable Snapshot Freeze & Award Instantiation -------------------------------------------------------------

function labelSummary(raw: string): string {
  const obj = parseJson<Record<string, string> | null>(raw, null);
  if (obj && typeof obj === 'object') return obj.en || Object.values(obj)[0] || 'Official Jam Award';
  return String(raw || 'Official Jam Award');
}

/** Per entry: the judges who scored every criterion, and how many of them are independent (review 2026-12-19 C9). With
 *  rankings only there are no per-criterion scores: a judge who ranked the entry has judged it as a whole. */
export function juryCoverage(
  judges: readonly { user_id: string; is_independent: number }[],
  scores: readonly { project_id: string; judge_id: string; criterion: string }[],
  rankings: readonly { project_id: string; judge_id: string }[],
  criteria: readonly string[],
): Map<string, { judges: number; independent: number }> {
  const known = new Set(judges.map((j) => j.user_id)), independent = new Set(judges.filter((j) => j.is_independent).map((j) => j.user_id));
  const by = new Map<string, Map<string, Set<string>>>();
  const add = (pid: string, jid: string, what: string) => {
    if (!known.has(jid)) return;
    const m = by.get(pid) || by.set(pid, new Map()).get(pid)!;
    (m.get(jid) || m.set(jid, new Set()).get(jid)!).add(what);
  };
  for (const r of scores) add(r.project_id, r.judge_id, r.criterion);
  const need = by.size ? criteria : ['ranked'];
  if (!by.size) for (const r of rankings) add(r.project_id, r.judge_id, 'ranked');
  const out = new Map<string, { judges: number; independent: number }>();
  for (const [pid, m] of by) {
    const full = [...m].filter(([, c]) => need.length > 0 && need.every((k) => c.has(k))).map(([jid]) => jid);
    out.set(pid, { judges: full.length, independent: full.filter((jid) => independent.has(jid)).length });
  }
  return out;
}

/**
 * Explicitly freezes jam results into immutable `jam_results_snapshot` and instantiates `jam_awards` in a single D1
 * batch. Enforces:
 *   - Immutability: freezing an already-frozen jam returns the existing snapshot without overwriting.
 *   - Official cash_gbp gates: jam_cash_prizes_enabled, amount_pence >= jam_cash_prize_min_cents, judging_mode === 'jury', and >= 1
 *     independent judge (is_independent = 1) in jam_judges.
 *   - Commercial promo gates: jam_commercial_promos_enabled && gbp_prices_confirmed.
 *   - Owner-only creator awards (user_id = projects.owner_id); player awards (project_id = NULL, recipient_role = 'player').
 */
export async function freezeJamResults(env: Env, jamId: string, opts: FreezeOptions = {}): Promise<FreezeResult> {
  const at = opts.now ?? now();
  const actorId = opts.actorId || 'system';
  const jam = await env.DB.prepare('SELECT * FROM jams WHERE id = ?').bind(jamId).first<JamRow>();
  if (!jam) throw notFound('Jam not found.');

  if (jam.results_status === 'frozen') {
    const snap = (
      await env.DB.prepare('SELECT project_id, owner_id, rank, final_score FROM jam_results_snapshot WHERE jam_id = ? ORDER BY rank IS NULL, rank ASC')
        .bind(jamId)
        .all<{ project_id: string; owner_id: string; rank: number | null; final_score: number | null }>()
    ).results;
    const awardCount =
      (await env.DB.prepare('SELECT COUNT(*) AS n FROM jam_awards WHERE jam_id = ?').bind(jamId).first<{ n: number }>())?.n || 0;
    return {
      jam_id: jamId,
      already_frozen: true,
      frozen_at: jam.results_frozen_at ?? at,
      entries_snapshotted: snap.length,
      awards_created: awardCount,
      top_ranks: snap.slice(0, 20),
    };
  }

  // A cancelled event has no results to freeze and no prizes to give (review 2026-12-19 C8).
  if (jam.status === 'cancelled') throw new AppError(409, 'This event was cancelled, so its results cannot be frozen.', 'jam_cancelled');

  const closeAt = jam.kind === 'jam' ? (jam.voting_ends_at ?? jam.ends_at) : jam.ends_at;
  if (!opts.force && at < closeAt) {
    throw new AppError(409, 'Results cannot be frozen before voting closes.', 'voting_still_open');
  }

  const prizes = (
    await env.DB.prepare('SELECT * FROM jam_prizes WHERE jam_id = ? ORDER BY rank_from ASC, id ASC').bind(jamId).all<JamPrizeRow>()
  ).results;

  const s = await getSettings(env, true);
  const hasCash = prizes.some((p) => p.kind === 'cash_gbp');
  const hasCommercial = prizes.some((p) => p.kind === 'commission_promo' || p.kind === 'subsidy_pool');

  if (!jam.featured && prizes.some((p) => p.kind !== 'badge')) {
    throw forbidden('Community events may only award non-monetary badges.');
  }
  if (hasCash) {
    if (!(await cashPrizesOpen(env, s))) {
      throw forbidden('Cash prizes are disabled; cannot freeze cash awards.');
    }
    for (const p of prizes) {
      if (p.kind === 'cash_gbp' && p.recipient_role !== 'creator') {
        throw new AppError(409, `Cash prize ${p.slot_key} is for players; cash prizes can only go to games ranked by the official jury.`, 'cash_requires_jury');
      }
      if (p.kind === 'cash_gbp' && p.amount_pence < cashPrizeMin(s)) {
        throw bad(`Cash prize ${p.slot_key} is below the minimum of ${gbp(cashPrizeMin(s))}.`);
      }
    }
    if (jam.judging_mode !== 'jury') {
      throw new AppError(409, 'Cash prizes require 100% official jury judging mode.', 'cash_requires_jury');
    }
    const indep = await env.DB.prepare('SELECT COUNT(*) AS n FROM jam_judges WHERE jam_id = ? AND is_independent = 1')
      .bind(jamId)
      .first<{ n: number }>();
    if (!((indep?.n || 0) >= 1)) {
      throw new AppError(409, 'Cash prize events require at least one independent judge before freezing results.', 'independent_judge_required');
    }
  }
  if (hasCommercial && !(await commercialPromosOpen(env, s))) {
    throw forbidden('Commercial promotional awards require commercial promos enabled and GBP prices confirmed.');
  }

  // Run community audit aggregation
  const audit = await auditJamCommunityVotes(env, jamId, at);
  const criteria = audit.criteria;

  // Load Stage 2 official jury data if mode uses jury
  const juryScoreMap = new Map<string, { jury_score: number; untrimmed_jury_mean: number | null; criteria_scores: Record<string, number> }>();
  // Per entry: the judges who scored every criterion, and how many of them are independent (review 2026-12-19 C9).
  const fullJudges = new Map<string, { judges: number; independent: number }>();
  if (jam.judging_mode === 'jury' || jam.judging_mode === 'hybrid') {
    const judges = (
      await env.DB.prepare('SELECT user_id, is_independent FROM jam_judges WHERE jam_id = ?')
        .bind(jamId)
        .all<{ user_id: string; is_independent: number }>()
    ).results;
    const judgeSet = new Set(judges.map((j) => j.user_id));

    const rubricRows = (
      await env.DB.prepare('SELECT project_id, judge_id, criterion, score FROM jam_jury_scores WHERE jam_id = ?')
        .bind(jamId)
        .all<JuryRubricScore>()
    ).results.filter((r) => judgeSet.has(r.judge_id));

    const rankingRows = (
      await env.DB.prepare(
        'SELECT batch_id, judge_id, project_id, rank_pos FROM jam_jury_rankings WHERE jam_id = ? ORDER BY batch_id ASC, judge_id ASC, rank_pos ASC',
      )
        .bind(jamId)
        .all<{ batch_id: string; judge_id: string; project_id: string; rank_pos: number }>()
    ).results.filter((r) => judgeSet.has(r.judge_id));

    for (const [pid, v] of juryCoverage(judges, rubricRows, rankingRows, criteria)) fullJudges.set(pid, v);

    if (rubricRows.length) {
      const scored = scoreJuryRubric(rubricRows, criteria);
      for (const [pid, val] of scored) {
        juryScoreMap.set(pid, {
          jury_score: val.jury_score,
          untrimmed_jury_mean: val.untrimmed_jury_mean,
          criteria_scores: val.criteria_scores,
        });
      }
    } else if (rankingRows.length) {
      const batchMap = new Map<string, JuryRankingBatch>();
      for (const r of rankingRows) {
        const k = `${r.batch_id}\u0000${r.judge_id}`;
        let b = batchMap.get(k);
        if (!b) {
          b = { batch_id: r.batch_id, judge_id: r.judge_id, order: [] };
          batchMap.set(k, b);
        }
        b.order.push(r.project_id);
      }
      const allBatches = [...batchMap.values()];
      const r2 = allBatches.filter((b) => /^(r2|round2|final)[:_-]/i.test(b.batch_id));
      const r1 = allBatches.filter((b) => !/^(r2|round2|final)[:_-]/i.test(b.batch_id));
      const pl = r2.length
        ? solveTwoRoundPlackettLuce(r1, r2, { scaleMode: opts.juryScaleMode ?? 'fixed' })
        : solvePlackettLuce(allBatches, { scaleMode: opts.juryScaleMode ?? 'fixed' });
      for (const [pid, norm] of Object.entries(pl.normalized)) {
        juryScoreMap.set(pid, {
          jury_score: norm,
          untrimmed_jury_mean: pl.theta[pid] ?? null,
          criteria_scores: {},
        });
      }
    }
    if (hasCash && audit.entries.length > 0 && juryScoreMap.size === 0) {
      throw new AppError(409, 'Cash prize events require submitted jury scores or rankings before freezing.', 'jury_scores_required');
    }
  }

  // Combine per-entry final scores and track rankings
  interface ComputedEntry extends CommunityAuditEntry {
    jury_score: number | null;
    untrimmed_jury_mean: number | null;
    jury_criteria: Record<string, number>;
    final_score: number | null;
    final_criteria: Record<string, number>;
    track_ranks: Record<string, number>;
  }

  const computed: ComputedEntry[] = audit.entries.map((e) => {
    const j = juryScoreMap.get(e.project_id) || null;
    let finalScore: number | null = null;
    if (jam.judging_mode === 'jury') {
      finalScore = j ? j.jury_score : null;
    } else if (jam.judging_mode === 'hybrid') {
      if (j && e.community_bayes != null) finalScore = round4(0.4 * e.community_bayes + 0.6 * j.jury_score);
      else if (j) finalScore = j.jury_score;
      else finalScore = e.community_bayes;
    } else if (jam.judging_mode === 'telemetry') {
      finalScore = e.telemetry_seconds;
    } else {
      finalScore = e.community_bayes;
    }
    // In official jury mode, per-criterion scores must come strictly from jury rubric scores — never silently falling
    // back to community vote scores when rankings-only Plackett-Luce was used (JAM-1).
    const juryCriteria = j?.criteria_scores ?? {};
    const finalCriteria = jam.judging_mode === 'jury' ? juryCriteria : e.criteria_scores;
    return {
      ...e,
      jury_score: j?.jury_score ?? null,
      untrimmed_jury_mean: j?.untrimmed_jury_mean ?? null,
      jury_criteria: juryCriteria,
      final_score: finalScore,
      final_criteria: finalCriteria,
      track_ranks: {},
      rank: null,
    };
  });

  const primaryCriterion = opts.primaryCriterion ?? criteria[0] ?? null;
  const sortMode: 'jury' | 'cash' | 'hybrid' | 'community' | 'telemetry' = hasCash
    ? 'cash'
    : jam.judging_mode;

  // Overall rank
  const overallEligible = computed.filter((e) => {
    if (jam.judging_mode === 'jury') return e.jury_score != null;
    if (jam.judging_mode === 'telemetry') return e.telemetry_seconds > 0;
    return e.effective_votes >= audit.min_effective_votes && e.final_score != null;
  });
  overallEligible.sort((a, b) =>
    compareJamCandidates(
      {
        project_id: a.project_id,
        final_score: a.final_score,
        untrimmed_jury_mean: a.untrimmed_jury_mean,
        criteria_scores: a.final_criteria,
        valid_voters: a.valid_voters,
        telemetry_seconds: a.telemetry_seconds,
        submitted_at: a.submitted_at,
      },
      {
        project_id: b.project_id,
        final_score: b.final_score,
        untrimmed_jury_mean: b.untrimmed_jury_mean,
        criteria_scores: b.final_criteria,
        valid_voters: b.valid_voters,
        telemetry_seconds: b.telemetry_seconds,
        submitted_at: b.submitted_at,
      },
      { mode: sortMode, primaryCriterion, tiebreakVotes: opts.tiebreakVotes },
    ),
  );
  overallEligible.forEach((e, i) => {
    e.rank = i + 1;
    e.track_ranks.overall = i + 1;
  });

  // Independent community / players_choice track
  const commEligible = computed.filter((e) => e.effective_votes >= audit.min_effective_votes && e.community_bayes != null);
  commEligible.sort((a, b) =>
    compareJamCandidates(
      {
        project_id: a.project_id,
        final_score: a.community_bayes,
        untrimmed_jury_mean: null,
        criteria_scores: a.criteria_scores,
        valid_voters: a.valid_voters,
        telemetry_seconds: a.telemetry_seconds,
        submitted_at: a.submitted_at,
      },
      {
        project_id: b.project_id,
        final_score: b.community_bayes,
        untrimmed_jury_mean: null,
        criteria_scores: b.criteria_scores,
        valid_voters: b.valid_voters,
        telemetry_seconds: b.telemetry_seconds,
        submitted_at: b.submitted_at,
      },
      { mode: 'community' },
    ),
  );
  commEligible.forEach((e, i) => {
    e.track_ranks.community = i + 1;
    e.track_ranks.players_choice = i + 1;
  });

  // Open Implementation track
  const openEligible = overallEligible.filter((e) => e.open_implementation);
  openEligible.forEach((e, i) => {
    e.track_ranks.open_implementation = i + 1;
  });

  // Per-criterion tracks (`criterion:<name>`)
  for (const c of criteria) {
    const cEligible = computed.filter((e) => {
      const ok = jam.judging_mode === 'jury' ? e.jury_score != null : e.effective_votes >= audit.min_effective_votes;
      return ok && e.final_criteria[c] != null;
    });
    cEligible.sort((a, b) =>
      compareJamCandidates(
        {
          project_id: a.project_id,
          final_score: a.final_criteria[c] ?? null,
          untrimmed_jury_mean: a.untrimmed_jury_mean,
          criteria_scores: a.final_criteria,
          valid_voters: a.valid_voters,
          telemetry_seconds: a.telemetry_seconds,
          submitted_at: a.submitted_at,
        },
        {
          project_id: b.project_id,
          final_score: b.final_criteria[c] ?? null,
          untrimmed_jury_mean: b.untrimmed_jury_mean,
          criteria_scores: b.final_criteria,
          valid_voters: b.valid_voters,
          telemetry_seconds: b.telemetry_seconds,
          submitted_at: b.submitted_at,
        },
        { mode: sortMode, primaryCriterion: c, tiebreakVotes: opts.tiebreakVotes },
      ),
    );
    cEligible.forEach((e, i) => {
      e.track_ranks[`criterion:${c}`] = i + 1;
    });
  }

  // Prepare awards to instantiate
  interface PlannedAward {
    id: string;
    prize: JamPrizeRow;
    project_id: string | null;
    user_id: string;
    recipient_role: RecipientRole;
    rank: number | null;
    status: AwardStatus;
    claim_due_at: number | null;
  }
  const plannedAwards: PlannedAward[] = [];
  for (const prize of prizes) {
    if (prize.recipient_role === 'creator') {
      const trackKey = prize.track || 'overall';
      // Cash prizes strictly require overall/jury track, never pure community track; criterion:* cash prizes require
      // official jury rubric scores for that criterion (JAM-1).
      if (prize.kind === 'cash_gbp' && (trackKey === 'community' || trackKey === 'players_choice')) {
        throw new AppError(409, 'Cash prizes cannot be attached to community voting tracks.', 'cash_requires_jury');
      }
      if (prize.kind === 'cash_gbp' && trackKey.startsWith('criterion:')) {
        const critName = trackKey.slice('criterion:'.length);
        if (!computed.some((e) => e.jury_criteria[critName] != null)) {
          throw new AppError(409, 'Cash prizes cannot be attached to community voting tracks.', 'cash_requires_jury');
        }
      }
      const matches = computed
        .filter((e) => {
          const r = trackKey === 'overall' ? e.rank : e.track_ranks[trackKey];
          return r != null && r >= prize.rank_from && r <= prize.rank_to;
        })
        .sort((a, b) => (a.track_ranks[trackKey] ?? 999999) - (b.track_ranks[trackKey] ?? 999999));
      for (const e of matches) {
        const r = trackKey === 'overall' ? e.rank : e.track_ranks[trackKey];
        const isCash = prize.kind === 'cash_gbp';
        plannedAwards.push({
          id: 'jaw_' + rid(14),
          prize,
          project_id: e.project_id,
          user_id: e.owner_id, // Owner-only payee lock
          recipient_role: 'creator',
          rank: r ?? null,
          status: isCash ? 'awaiting_claim' : 'pending',
          claim_due_at: isCash ? at + claimWindowMs(s) : null,
        });
      }
    } else if (prize.recipient_role === 'player') {
      const explicitUsers = opts.playerWinners?.[prize.slot_key] || opts.playerWinners?.[prize.id] || [];
      explicitUsers.forEach((uid, i) => {
        const rank = i + 1;
        if (rank >= prize.rank_from && rank <= prize.rank_to) {
          plannedAwards.push({
            id: 'jaw_' + rid(14),
            prize,
            project_id: null,
            user_id: uid,
            recipient_role: 'player',
            rank,
            status: 'pending',
            claim_due_at: null,
          });
        }
      });
    }
  }

  // Cash prizes (owner decision 2026-12-19, review C9): every entry winning one was scored on every criterion by at
  // least two judges, at least one of them independent. Otherwise the freeze is refused and says which entries.
  if (hasCash) {
    const short = [
      ...new Set(plannedAwards.filter((a) => a.prize.kind === 'cash_gbp' && a.project_id).map((a) => a.project_id as string)),
    ].filter((pid) => {
      const f = fullJudges.get(pid);
      return !f || f.judges < CASH_MIN_FULL_JUDGES || f.independent < 1;
    });
    if (short.length) {
      const titles = (
        await queryInChunks<{ id: string; title: string }>(env.DB, short, (ph, chunk) => ({ sql: `SELECT id, title FROM projects WHERE id IN (${ph})`, args: chunk }))
      ).map((p) => p.title);
      throw new AppError(
        409,
        `Each cash prize winner needs complete scores on every criterion from at least ${CASH_MIN_FULL_JUDGES} judges, including at least one independent judge. Missing for: ${titles.join(', ') || short.join(', ')}.`,
        'cash_jury_incomplete',
      );
    }
  }

  // Freeze write (review 2026-12-19 C5). Snapshot rows and awards are written first, guarded by "not frozen yet", and the
  // jam is marked frozen only by the last statement, once every snapshot row is in. Up to 90 statements this is one
  // batch; past that the rows go in chunks and a failure part way leaves the jam unfrozen, so the next attempt (cron or
  // an admin) clears what the failed one wrote and starts over. Until the jam is frozen its awards stay inert
  // (awardStanding waits on unfrozen results). A per-jam lease keeps two attempts from writing at once.
  const notFrozenSql = "NOT EXISTS (SELECT 1 FROM jams WHERE id = ? AND results_status = 'frozen')";
  const clearStmts = [
    env.DB.prepare(`DELETE FROM jam_results_snapshot WHERE jam_id = ?1 AND ${notFrozenSql.replace('?', '?1')}`).bind(jamId),
    env.DB.prepare(
      // Every award a failed attempt left that has given nothing yet goes, `checking` and `held` included (review #678b):
      // rescoring can move a prize to another entry, and a leftover would then be paid next to the new award. Rows that
      // gave something (a payment, a promo, a perk) are never touched.
      `DELETE FROM jam_awards WHERE jam_id = ?1 AND status IN ('pending', 'awaiting_claim', 'checking', 'held') AND created_at < ?2
         AND fulfilled_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM jam_prize_payments WHERE award_id = jam_awards.id)
         AND NOT EXISTS (SELECT 1 FROM project_promos WHERE award_id = jam_awards.id)
         AND NOT EXISTS (SELECT 1 FROM user_perks WHERE award_id = jam_awards.id)
         AND ${notFrozenSql.replace('?', '?1')}`,
    ).bind(jamId, at),
  ];

  const snapStmts = computed.map((e) =>
    env.DB.prepare(
      `INSERT OR IGNORE INTO jam_results_snapshot
         (jam_id, project_id, owner_id, frozen_version, raw_voters, valid_voters, flagged_voters,
          community_raw, community_bayes, jury_score, untrimmed_jury_mean, final_score,
          criteria_scores_json, track_ranks_json, telemetry_plays, telemetry_seconds, rank, audit_flags, frozen_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
       WHERE ${notFrozenSql}`,
    ).bind(
      jamId,
      e.project_id,
      e.owner_id,
      e.frozen_version,
      e.raw_voters,
      e.valid_voters,
      e.flagged_voters,
      e.community_raw,
      e.community_bayes,
      e.jury_score,
      e.untrimmed_jury_mean,
      e.final_score,
      JSON.stringify(e.final_criteria),
      JSON.stringify(e.track_ranks),
      e.telemetry_plays,
      e.telemetry_seconds,
      e.rank,
      JSON.stringify(e.audit_flags),
      at,
      jamId,
    ),
  );

  const awardStmts = plannedAwards.map((a) =>
    env.DB.prepare(
      `INSERT OR IGNORE INTO jam_awards
         (id, jam_id, prize_id, project_id, user_id, recipient_role, rank, kind, amount_pence, hold_free_pence,
          config_json, status, claim_due_at, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?
       WHERE ${notFrozenSql}`,
    ).bind(
      a.id,
      jamId,
      a.prize.id,
      a.project_id,
      a.user_id,
      a.recipient_role,
      a.rank,
      a.prize.kind,
      a.prize.amount_pence,
      a.prize.config_json,
      a.status,
      a.claim_due_at,
      at,
      at,
      jamId,
    ),
  );

  const freezeStmt = env.DB.prepare(
    `UPDATE jams SET results_status = 'frozen', results_frozen_at = ?1, results_frozen_by = ?2
     WHERE id = ?3 AND results_status != 'frozen' AND status != 'cancelled' AND (SELECT COUNT(*) FROM jam_results_snapshot WHERE jam_id = ?3) = ?4`,
  ).bind(at, actorId, jamId, computed.length);

  let freezeChanges = 0;
  const lease = await acquire(env, 'jam_freeze:' + jamId, LEASE_TTL_MS);
  if (!lease) throw new AppError(409, 'These results are being frozen right now. Try again in a few minutes.', 'freeze_in_progress');
  try {
    const rowStmts = [...snapStmts, ...awardStmts];
    if (clearStmts.length + rowStmts.length + 1 <= 90) {
      const res = await env.DB.batch([...clearStmts, ...rowStmts, freezeStmt]);
      freezeChanges = res[res.length - 1]?.meta?.changes || 0;
    } else {
      await env.DB.batch(clearStmts);
      await batchInChunks(env.DB, rowStmts, D1_BATCH_CHUNK);
      const [r] = await env.DB.batch([freezeStmt]);
      freezeChanges = r?.meta?.changes || 0;
    }
  } finally {
    await release(env, lease).catch(() => 0);
  }

  if (!freezeChanges) {
    // Lost a race to another freeze: return its snapshot. Anything else is an incomplete write: refuse, retry later.
    const fresh = await env.DB.prepare('SELECT status, results_status FROM jams WHERE id = ?').bind(jamId).first<{ status: string; results_status: string }>();
    if (fresh?.results_status === 'frozen') return freezeJamResults(env, jamId, opts);
    if (fresh?.status === 'cancelled') throw new AppError(409, 'This event was cancelled, so its results cannot be frozen.', 'jam_cancelled');
    throw new AppError(409, 'The results could not be frozen completely. Try again.', 'freeze_incomplete');
  }

  // Three-channel notifications: results frozen to entrants + claim-ready to cash winners
  const entrantIds = [...new Set(computed.map((e) => e.owner_id))];
  if (entrantIds.length) {
    await notifyJamResultsFrozen(env, jam, entrantIds, at).catch(() => 0);
  }
  for (const a of plannedAwards) {
    if (a.prize.kind === 'cash_gbp') {
      const game = a.project_id
        ? await env.DB.prepare('SELECT id, slug, title FROM projects WHERE id = ?').bind(a.project_id).first<{ id: string; slug: string; title: string }>()
        : null;
      await notifyJamAwardEvent(env, {
        event: 'jam_prize_claim_ready',
        jam,
        userId: a.user_id,
        awardId: a.id,
        kind: a.prize.kind,
        label: labelSummary(a.prize.label_i18n),
        rank: a.rank,
        amountPence: a.prize.amount_pence,
        claimDueAt: a.claim_due_at,
        game,
        at,
      }).catch(() => 0);
    }
  }

  return {
    jam_id: jamId,
    already_frozen: false,
    frozen_at: at,
    entries_snapshotted: computed.length,
    awards_created: plannedAwards.length,
    top_ranks: overallEligible.slice(0, 20).map((e) => ({
      project_id: e.project_id,
      owner_id: e.owner_id,
      rank: e.rank,
      final_score: e.final_score,
    })),
  };
}

// ---- 5. Free Official Jam Entry Passes ------------------------------------------------------------------------------

/** Issues a free official jam entry pass (No Purchase Necessary), gated by verified email, 18+, and abuse hashes. */
export async function issueFreeEntryPass(
  env: Env,
  jamId: string,
  userId: string,
  opts: { age18Confirmed?: boolean; now?: number } = {},
): Promise<JamPassRow> {
  const at = opts.now ?? now();
  const jam = await env.DB.prepare('SELECT * FROM jams WHERE id = ?').bind(jamId).first<JamRow>();
  if (!jam || jam.status !== 'active') throw notFound('Event not found.');
  if (!jam.featured || !jam.allow_free_entry) {
    throw forbidden('Free entry passes are only available for eligible official events.');
  }
  if (at >= jam.ends_at) {
    throw new AppError(409, 'Entries for this event have already closed.', 'entries_closed');
  }
  if (opts.age18Confirmed === false) {
    throw forbidden('You must be at least 18 years old to publish a game.');
  }

  const user = await env.DB.prepare("SELECT id, email, status, email_verified_at FROM users WHERE id = ? AND status = 'active'")
    .bind(userId)
    .first<{ id: string; email: string; status: string; email_verified_at: number | null }>();
  if (!user) throw forbidden('Active account required.');
  if (!user.email_verified_at) {
    throw forbidden('Verify your email address before claiming a free event entry pass.');
  }

  // Check risk_bans & deleted_abuse_hashes (mirroring src/coupons.js checkDeletedAbuse)
  if (await env.DB.prepare('SELECT 1 FROM risk_bans WHERE creator_id = ? LIMIT 1').bind(userId).first()) {
    throw forbidden('This account is not eligible for a free event entry pass.');
  }
  const secret = env.SESSION_SECRET || '';
  const checks: ['email' | 'card', string][] = [];
  if (user.email && !user.email.endsWith('@deleted.invalid')) {
    checks.push(['email', await deletedAbuseHash(secret, 'email', user.email)]);
  }
  const cards = (await env.DB.prepare('SELECT card_fp FROM account_cards WHERE user_id = ?').bind(userId).all<{ card_fp: string }>()).results;
  for (const c of cards) if (c.card_fp) checks.push(['card', await deletedAbuseHash(secret, 'card', c.card_fp)]);
  for (const [kind, hash] of checks) {
    const hit = await env.DB.prepare('SELECT deleted_at, ban_flag FROM deleted_abuse_hashes WHERE kind = ? AND hash = ?')
      .bind(kind, hash)
      .first<{ deleted_at: number; ban_flag: number }>();
    if (hit) {
      if (hit.ban_flag) throw forbidden('This account is not eligible for a free event entry pass.');
      if (hit.deleted_at > at - 30 * DAY_MS) {
        throw new AppError(409, 'A free event pass cannot be issued because an earlier account with your details was recently closed.', 'deleted_account_cooldown');
      }
    }
  }

  const existing = await env.DB.prepare('SELECT * FROM jam_publish_passes WHERE jam_id = ? AND user_id = ?')
    .bind(jamId, userId)
    .first<JamPassRow>();
  if (existing) {
    if (existing.status === 'revoked') throw forbidden('Your entry pass for this event was revoked.');
    return existing;
  }

  const id = 'jpp_' + rid(14);
  const expiresAt = Math.max(jam.ends_at + DAY_MS, jam.voting_ends_at ?? jam.ends_at + DAY_MS);
  await env.DB.prepare(
    "INSERT OR IGNORE INTO jam_publish_passes (id, jam_id, user_id, project_id, status, issued_at, expires_at) VALUES (?, ?, ?, NULL, 'issued', ?, ?)",
  )
    .bind(id, jamId, userId, at, expiresAt)
    .run();
  return (await env.DB.prepare('SELECT * FROM jam_publish_passes WHERE jam_id = ? AND user_id = ?').bind(jamId, userId).first<JamPassRow>())!;
}

/**
 * Atomically binds an issued free entry pass to a single free project (CAS: status 'issued' -> 'bound',
 * or idempotent when already bound to the same project_id). Enforces price_cents === 0 and UNIQUE(project_id).
 */
export async function bindPassToProject(
  env: Env,
  passOrJamId: string,
  userId: string,
  projectId: string,
  at = now(),
): Promise<JamPassRow> {
  const proj = await env.DB.prepare("SELECT id, owner_id, price_cents, status FROM projects WHERE id = ? AND status != 'removed'")
    .bind(projectId)
    .first<{ id: string; owner_id: string; price_cents: number; status: string }>();
  if (!proj || proj.owner_id !== userId) throw notFound('Project not found.');
  if (proj.price_cents > 0) {
    throw new AppError(409, 'Free event entry passes can only be used with free games.', 'pass_requires_free_game');
  }

  try {
    const r = await env.DB.prepare(
      `UPDATE jam_publish_passes
       SET project_id = ?1, status = 'bound'
       WHERE (id = ?2 OR jam_id = ?2)
         AND user_id = ?3
         AND status IN ('issued', 'bound')
         AND (project_id IS NULL OR project_id = ?1)
         AND expires_at > ?4`,
    )
      .bind(projectId, passOrJamId, userId, at)
      .run();
    if (!r.meta.changes) {
      const cur = await env.DB.prepare('SELECT * FROM jam_publish_passes WHERE (id = ?1 OR jam_id = ?1) AND user_id = ?2')
        .bind(passOrJamId, userId)
        .first<JamPassRow>();
      if (!cur) throw notFound('No entry pass found for this event.');
      if (cur.status === 'consumed' && cur.project_id === projectId) return cur;
      if (cur.project_id && cur.project_id !== projectId) {
        throw new AppError(409, 'This entry pass is already bound to another project.', 'pass_already_bound');
      }
      if (cur.expires_at <= at || cur.status === 'expired') {
        throw new AppError(409, 'This entry pass has expired.', 'pass_expired');
      }
      throw new AppError(409, 'This entry pass cannot be bound.', 'pass_unavailable');
    }
  } catch (e) {
    if (/UNIQUE/i.test(String((e as Error).message))) {
      throw new AppError(409, 'This project is already bound to another event entry pass.', 'project_pass_conflict');
    }
    throw e;
  }

  return (await env.DB.prepare('SELECT * FROM jam_publish_passes WHERE (id = ?1 OR jam_id = ?1) AND user_id = ?2')
    .bind(passOrJamId, userId)
    .first<JamPassRow>())!;
}

/** Transitions a bound pass to 'consumed' once the project is submitted into jam_entries. */
export async function consumePassForSubmission(env: Env, jamId: string, userId: string, projectId: string): Promise<boolean> {
  const r = await env.DB.prepare(
    "UPDATE jam_publish_passes SET status = 'consumed' WHERE jam_id = ? AND user_id = ? AND project_id = ? AND status = 'bound'",
  )
    .bind(jamId, userId, projectId)
    .run();
  return !!r.meta.changes;
}

/**
 * Revokes unused/unsubmitted/withdrawn passes for a jam after entries close (or on withdrawal).
 * Free games (price_cents === 0) are open to every active account without a creator license (owner decision 2026-12-17),
 * so only a live paid project (price_cents > 0) whose owner holds no active creator license would be taken offline.
 */
export async function revokeUnusedPassesForJam(
  env: Env,
  jamId: string,
  at = now(),
): Promise<{ expiredUnbound: number; revokedBound: number; unpublishedProjects: number }> {
  const jam = await env.DB.prepare('SELECT id, ends_at FROM jams WHERE id = ?').bind(jamId).first<{ id: string; ends_at: number }>();
  if (!jam) return { expiredUnbound: 0, revokedBound: 0, unpublishedProjects: 0 };

  let expiredUnbound = 0;
  let revokedBound = 0;
  let unpublishedProjects = 0;

  if (at >= jam.ends_at) {
    const exp = await env.DB.prepare(
      "UPDATE jam_publish_passes SET status = 'expired' WHERE jam_id = ? AND status = 'issued' AND project_id IS NULL",
    )
      .bind(jamId)
      .run();
    expiredUnbound = exp.meta.changes || 0;
  }

  // Bound or consumed passes whose project is NOT an active non-disqualified entry in jam_entries
  const orphanPasses = (
    await env.DB.prepare(
      `SELECT p.id, p.user_id, p.project_id, p.status
       FROM jam_publish_passes p
       WHERE p.jam_id = ?1
         AND p.project_id IS NOT NULL
         AND p.status IN ('bound', 'consumed')
         AND NOT EXISTS (
           SELECT 1 FROM jam_entries e
           WHERE e.jam_id = ?1 AND e.project_id = p.project_id AND e.disqualified_at IS NULL
         )`,
    )
      .bind(jamId)
      .all<{ id: string; user_id: string; project_id: string; status: string }>()
  ).results;

  for (const pass of orphanPasses) {
    // Only revoke unsubmitted bound passes once entries closed (consumed without entry means withdrawn/disqualified -> revoke immediately)
    if (pass.status === 'bound' && at < jam.ends_at) continue;
    const upd = await env.DB.prepare(
      "UPDATE jam_publish_passes SET status = 'revoked' WHERE id = ? AND status IN ('bound', 'consumed')",
    )
      .bind(pass.id)
      .run();
    if (!upd.meta.changes) continue;
    revokedBound++;

    const lic = await currentLicense(env, pass.user_id);
    if (!lic.active) {
      const off = await env.DB.prepare(
        "UPDATE projects SET status = 'offline', owners_only = 0, updated_at = ?1 WHERE id = ?2 AND owner_id = ?3 AND status = 'live' AND price_cents > 0",
      )
        .bind(at, pass.project_id, pass.user_id)
        .run();
      if (off.meta.changes) {
        unpublishedProjects++;
        await undeployGame(env, pass.project_id, 'live').catch(() => 0);
        await logEvent(env, pass.project_id, 'offline', 'Unpublished: official event entry pass ended without an active creator license.', null, 'system').catch(() => 0);
      }
    }
  }

  return { expiredUnbound, revokedBound, unpublishedProjects };
}

/** Immediate cleanup when a pass-backed entry is withdrawn or disqualified from an official jam (free games stay live). */
export async function revokePassOnWithdraw(
  env: Env,
  jamId: string,
  userId: string,
  projectId: string,
  at = now(),
): Promise<{ revoked: boolean; unpublished: boolean }> {
  const upd = await env.DB.prepare(
    "UPDATE jam_publish_passes SET status = 'revoked' WHERE jam_id = ? AND user_id = ? AND project_id = ? AND status IN ('bound', 'consumed')",
  )
    .bind(jamId, userId, projectId)
    .run();
  if (!upd.meta.changes) return { revoked: false, unpublished: false };
  const lic = await currentLicense(env, userId);
  if (lic.active) return { revoked: true, unpublished: false };
  const off = await env.DB.prepare(
    "UPDATE projects SET status = 'offline', owners_only = 0, updated_at = ?1 WHERE id = ?2 AND owner_id = ?3 AND status = 'live' AND price_cents > 0",
  )
    .bind(at, projectId, userId)
    .run();
  if (off.meta.changes) {
    await undeployGame(env, projectId, 'live').catch(() => 0);
    await logEvent(env, projectId, 'offline', 'Unpublished after withdrawing an entry without an active creator license.', null, 'system').catch(() => 0);
    return { revoked: true, unpublished: true };
  }
  return { revoked: true, unpublished: false };
}

// ---- 6. Activatable Commercial Promos & Expiry ----------------------------------------------------------------------

/**
 * Activates a `pending_activation` commercial promo voucher (`commission_bps` or `subsidy_pool`) once the game is
 * live and priced > 0. Enforces the commercial promo settings gate, commission floor, cashback-immune subsidy ceiling,
 * and atomic DB mutual exclusion via `project_promos_commercial_active`.
 */
export async function activateProjectPromo(
  env: Env,
  userId: string,
  promoId: string,
  at = now(),
): Promise<ProjectPromoRow> {
  const promo = await env.DB.prepare('SELECT * FROM project_promos WHERE id = ?').bind(promoId).first<ProjectPromoRow>();
  if (!promo) throw notFound('Promotional voucher not found.');

  const project = await env.DB.prepare(
    'SELECT id, owner_id, status, price_cents, open_implementation, skill_price_cents, takedown_category FROM projects WHERE id = ?',
  )
    .bind(promo.project_id)
    .first<{
      id: string;
      owner_id: string;
      status: string;
      price_cents: number;
      open_implementation: number;
      skill_price_cents: number;
      takedown_category: string | null;
    }>();
  if (!project || project.owner_id !== userId) throw forbidden('Only the project owner can activate this voucher.');
  if (promo.revoked_at != null || promo.status === 'revoked') {
    throw new AppError(409, 'This promotional voucher has been revoked.', 'promo_revoked');
  }
  if (promo.status === 'active') return promo;
  if (promo.status !== 'pending_activation') {
    throw new AppError(409, 'This promotional voucher is no longer available to activate.', 'promo_unavailable');
  }
  if (promo.activate_by != null && at > promo.activate_by) {
    await env.DB.prepare("UPDATE project_promos SET status = 'expired' WHERE id = ? AND status = 'pending_activation'").bind(promo.id).run();
    throw new AppError(409, 'The activation window for this promotional voucher has expired.', 'promo_expired');
  }
  if (project.takedown_category && project.takedown_category !== 'minor') {
    throw forbidden('This project is not eligible to activate promotional vouchers.');
  }

  const s = await getSettings(env, true);
  if (!(await commercialPromosOpen(env, s))) {
    throw forbidden('Commercial promotional vouchers are not enabled yet.');
  }
  if (project.status !== 'live' || !(project.price_cents > 0)) {
    throw new AppError(409, 'Publish this game with a paid price before activating a commercial voucher.', 'requires_paid_live_game');
  }

  // Block activation while project is still inside an unfrozen official jam
  const activeOfficialJam = await env.DB.prepare(
    `SELECT 1 FROM jam_entries e JOIN jams j ON j.id = e.jam_id
     WHERE e.project_id = ? AND e.disqualified_at IS NULL AND j.featured = 1 AND j.status = 'active' AND j.results_status != 'frozen' LIMIT 1`,
  )
    .bind(project.id)
    .first();
  if (activeOfficialJam) {
    throw new AppError(409, 'Commercial vouchers can be activated after the official event results are finalized.', 'jam_not_frozen');
  }

  if (promo.kind === 'commission_bps' && promo.value_int < MIN_COMMISSION_BPS) {
    throw new AppError(409, `Promotional commission cannot be below ${MIN_COMMISSION_BPS} bps.`, 'commission_floor');
  }

  let effectiveValueInt = promo.value_int;
  if (promo.kind === 'subsidy_pool') {
    const isOpen = !!project.open_implementation && !(Number(project.skill_price_cents) > 0);
    const commBps = Math.round((isOpen ? s.platform_fee_open_percent : s.platform_fee_percent) * 100);
    const maxPct = maxCashbackImmuneSubsidyPercent(commBps);
    if (effectiveValueInt > maxPct) effectiveValueInt = maxPct;
    if (effectiveValueInt <= 0) {
      throw new AppError(409, 'Subsidy cannot be activated under the current commission rate.', 'subsidy_ceiling');
    }
  }

  const durDays = Math.max(1, promo.duration_days ?? DEFAULT_PROMO_DURATION_DAYS);
  const startsAt = at;
  const endsAt = at + durDays * DAY_MS;

  try {
    const upd = await env.DB.prepare(
      `UPDATE project_promos
       SET status = 'active', value_int = ?1, starts_at = ?2, ends_at = ?3
       WHERE id = ?4 AND status = 'pending_activation' AND revoked_at IS NULL AND (activate_by IS NULL OR activate_by >= ?2)`,
    )
      .bind(effectiveValueInt, startsAt, endsAt, promo.id)
      .run();
    if (!upd.meta.changes) {
      throw new AppError(409, 'This promotional voucher could not be activated.', 'promo_conflict');
    }
  } catch (e) {
    if (/UNIQUE/i.test(String((e as Error).message))) {
      throw new AppError(409, 'This game already has an active commercial promotional voucher.', 'commercial_promo_active');
    }
    throw e;
  }

  return (await env.DB.prepare('SELECT * FROM project_promos WHERE id = ?').bind(promo.id).first<ProjectPromoRow>())!;
}

/**
 * Cron maintenance for project_promos & promo_holds:
 *   - Activates staggered spotlights whose starts_at <= at
 *   - Expires unactivated vouchers past activate_by
 *   - Expires active promos past ends_at, restoring projects.featured = 0 ONLY if previous_featured = 0 AND no other
 *     active spotlight promo exists for that project
 *   - Cleans expired promo_holds
 */
export async function expireProjectPromosTick(
  env: Env,
  at = now(),
): Promise<{ activatedSpotlights: number; expiredVouchers: number; expiredPromos: number; cleanedHolds: number }> {
  // 1) Ensure due staggered spotlights mark projects.featured = 1
  const dueSpotlights = (
    await env.DB.prepare(
      `SELECT DISTINCT pp.project_id
       FROM project_promos pp
       JOIN projects p ON p.id = pp.project_id
       WHERE pp.kind = 'spotlight' AND pp.status = 'active' AND pp.revoked_at IS NULL
         AND pp.starts_at <= ?1 AND pp.ends_at > ?1
         AND p.status = 'live' AND p.shelf = 'main' AND p.featured = 0
       LIMIT 50`,
    )
      .bind(at)
      .all<{ project_id: string }>()
  ).results;
  let activatedSpotlights = 0;
  for (const row of dueSpotlights) {
    const u = await env.DB.prepare("UPDATE projects SET featured = 1 WHERE id = ? AND status = 'live' AND shelf = 'main' AND featured = 0")
      .bind(row.project_id)
      .run();
    if (u.meta.changes) activatedSpotlights++;
  }

  // 2) Expire unactivated commercial vouchers past activate_by
  const vExp = await env.DB.prepare(
    "UPDATE project_promos SET status = 'expired' WHERE status = 'pending_activation' AND activate_by IS NOT NULL AND activate_by <= ?1 AND revoked_at IS NULL",
  )
    .bind(at)
    .run();
  const expiredVouchers = vExp.meta.changes || 0;

  // 3) Expire active promos past ends_at
  const ending = (
    await env.DB.prepare(
      "SELECT id, project_id, kind, previous_featured FROM project_promos WHERE status = 'active' AND ends_at <= ?1 AND revoked_at IS NULL LIMIT 100",
    )
      .bind(at)
      .all<{ id: string; project_id: string; kind: string; previous_featured: number }>()
  ).results;
  let expiredPromos = 0;
  for (const p of ending) {
    const u = await env.DB.prepare("UPDATE project_promos SET status = 'expired' WHERE id = ? AND status = 'active'").bind(p.id).run();
    if (!u.meta.changes) continue;
    expiredPromos++;
    if (p.kind === 'spotlight' && p.previous_featured === 0) {
      await restoreFeaturedIfNoActiveSpotlight(env, p.project_id, at);
    }
  }

  // 4) Clean expired promo holds
  const hDel = await env.DB.prepare('DELETE FROM promo_holds WHERE expires_at <= ?1').bind(at).run();
  return { activatedSpotlights, expiredVouchers, expiredPromos, cleanedHolds: hDel.meta.changes || 0 };
}

async function restoreFeaturedIfNoActiveSpotlight(env: Env, projectId: string, at: number): Promise<void> {
  await env.DB.prepare(
    `UPDATE projects SET featured = 0
     WHERE id = ?1
       AND NOT EXISTS (
         SELECT 1 FROM project_promos
         WHERE project_id = ?1 AND kind = 'spotlight' AND status = 'active' AND revoked_at IS NULL
           AND starts_at <= ?2 AND ends_at > ?2
       )`,
  )
    .bind(projectId, at)
    .run();
}

// ---- 7. Non-Cash & Cash Award Fulfillment ---------------------------------------------------------------------------

/** Schedules a spotlight promo with max 2 concurrent active windows unless config.rotate === true. */
async function scheduleSpotlightWindow(
  env: Env,
  durationDays: number,
  rotate: boolean,
  at: number,
): Promise<{ startsAt: number; endsAt: number }> {
  const durMs = Math.max(1, durationDays) * DAY_MS;
  if (rotate) return { startsAt: at, endsAt: at + durMs };

  const active = (
    await env.DB.prepare(
      "SELECT starts_at, ends_at FROM project_promos WHERE kind = 'spotlight' AND status = 'active' AND revoked_at IS NULL AND ends_at > ? ORDER BY starts_at ASC, ends_at ASC",
    )
      .bind(at)
      .all<{ starts_at: number; ends_at: number }>()
  ).results;

  let candidate = at;
  for (let guard = 0; guard < 500; guard++) {
    const overlapping = active.filter((w) => w.starts_at < candidate + durMs && w.ends_at > candidate);
    if (overlapping.length < SPOTLIGHT_MAX_CONCURRENT) {
      return { startsAt: candidate, endsAt: candidate + durMs };
    }
    // Advance candidate to earliest end among currently covering slots (or earliest end > candidate)
    const nextEnd = Math.min(...overlapping.map((w) => w.ends_at).filter((t) => t > candidate));
    candidate = Number.isFinite(nextEnd) ? nextEnd : candidate + durMs;
  }
  return { startsAt: candidate, endsAt: candidate + durMs };
}

async function promoteProjectToMainShelf(env: Env, projectId: string, awardId: string, at: number): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("UPDATE projects SET shelf = 'main', shelf_at = COALESCE(shelf_at, ?1) WHERE id = ?2 AND shelf = 'new'").bind(at, projectId),
    env.DB.prepare(
      "UPDATE shelf_requests SET status = 'closed', answer = 'Promoted via official event award.', decided_by = 'system', decided_at = ?1 WHERE project_id = ?2 AND status = 'pending'",
    ).bind(at, projectId),
  ]);
  await logEvent(env, projectId, 'shelf', `Promoted to the main store via official event award (${awardId}).`, null, 'system').catch(() => 0);
}

/** Applies a single non-cash fallback item (used when a lifetime licensee wins a license or a closed-country cash fallback runs). */
async function applyFallbackReward(
  env: Env,
  award: JamAwardRow,
  fallbackKind: string,
  fallbackCfg: Record<string, unknown>,
  at: number,
): Promise<Record<string, unknown>> {
  const details: Record<string, unknown> = { fallback_kind: fallbackKind };
  if (fallbackKind === 'assistant_boost') {
    const val = Math.max(1, Math.round(Number(fallbackCfg.daily_messages ?? fallbackCfg.value_int ?? 50)));
    const days = Math.max(1, Math.round(Number(fallbackCfg.duration_days ?? 90)));
    await env.DB.prepare(
      "INSERT OR IGNORE INTO user_perks (id, user_id, award_id, kind, value_int, starts_at, ends_at) VALUES (?, ?, ?, 'assistant_boost', ?, ?, ?)",
    )
      .bind('upk_' + rid(14), award.user_id, award.id, val, at, at + days * DAY_MS)
      .run();
    details.daily_messages = val;
    details.duration_days = days;
  } else if (fallbackKind === 'storage_boost' && award.project_id) {
    const p = await env.DB.prepare('SELECT * FROM projects WHERE id = ?').bind(award.project_id).first<Project>();
    if (p) {
      const s = await getSettings(env);
      const target = Math.max(
        1,
        Math.round(Number(fallbackCfg.storage_bytes ?? Number(fallbackCfg.storage_mb ?? 300) * 1024 * 1024)),
      );
      if (target > budgetOf(p, s).bytes) {
        await setGameStorage(env, p, target, 'jam_prize:' + award.id);
      }
      details.storage_bytes = target;
    }
  } else if (fallbackKind === 'spotlight' && award.project_id) {
    await promoteProjectToMainShelf(env, award.project_id, award.id, at);
    const p = await env.DB.prepare('SELECT featured FROM projects WHERE id = ?').bind(award.project_id).first<{ featured: number }>();
    const prevFeatured = p?.featured ? 1 : 0;
    const days = Math.max(1, Math.round(Number(fallbackCfg.duration_days ?? DEFAULT_SPOTLIGHT_DAYS)));
    const { startsAt, endsAt } = await scheduleSpotlightWindow(env, days, !!fallbackCfg.rotate, at);
    await env.DB.prepare(
      `INSERT OR IGNORE INTO project_promos
         (id, project_id, award_id, kind, status, value_int, cap_pence, spent_pence, duration_days, starts_at, ends_at, previous_featured)
       VALUES (?, ?, ?, 'spotlight', 'active', 1, 0, 0, ?, ?, ?, ?)`,
    )
      .bind('prm_' + rid(14), award.project_id, award.id, days, startsAt, endsAt, prevFeatured)
      .run();
    if (startsAt <= at) {
      await env.DB.prepare("UPDATE projects SET featured = 1 WHERE id = ? AND status = 'live' AND shelf = 'main'").bind(award.project_id).run();
    }
    details.starts_at = startsAt;
    details.ends_at = endsAt;
  } else if (fallbackKind === 'main_shelf' && award.project_id) {
    await promoteProjectToMainShelf(env, award.project_id, award.id, at);
  }
  return details;
}

/** Idempotently fulfills one `pending` non-cash award. */
export async function fulfillPendingAward(
  env: Env,
  award: JamAwardRow,
  at = now(),
): Promise<{ status: AwardStatus | 'deferred'; detail?: Record<string, unknown> }> {
  if (award.status !== 'pending') return { status: award.status };

  // Verify jam & project standing
  const jam = await env.DB.prepare('SELECT * FROM jams WHERE id = ?').bind(award.jam_id).first<JamRow>();
  if (!jam || jam.status === 'cancelled') {
    await env.DB.prepare("UPDATE jam_awards SET status = 'revoked', revoked_at = ?1, revoked_reason = 'jam_cancelled', updated_at = ?1 WHERE id = ?2 AND status = 'pending'")
      .bind(at, award.id)
      .run();
    return { status: 'revoked' };
  }

  let project: (Project & { takedown_category?: string | null; shelf?: string }) | null = null;
  if (award.project_id) {
    project = await env.DB.prepare('SELECT * FROM projects WHERE id = ?')
      .bind(award.project_id)
      .first<Project & { takedown_category?: string | null; shelf?: string }>();
    if (!project || project.status === 'removed' || (project.takedown_category && project.takedown_category !== 'minor')) {
      await env.DB.prepare(
        "UPDATE jam_awards SET status = 'revoked', revoked_at = ?1, revoked_reason = 'project_takedown', updated_at = ?1 WHERE id = ?2 AND status = 'pending'",
      )
        .bind(at, award.id)
        .run();
      return { status: 'revoked' };
    }
  }

  // A suspended, risk-banned or L3+ reviewed winner gets nothing until cleared (review 2026-12-19, with C1).
  const standing = await awardStanding(env, award);
  if (standing.wait) return { status: 'deferred', detail: { reason: standing.wait } };

  const cfg = parseJson<Record<string, unknown>>(award.config_json, {});
  const prizeRow = await env.DB.prepare('SELECT label_i18n FROM jam_prizes WHERE id = ?').bind(award.prize_id).first<{ label_i18n: string }>();
  const label = labelSummary(prizeRow?.label_i18n || award.kind);

  let finalStatus: AwardStatus = 'fulfilled';
  let evidence: Record<string, unknown> = parseJson<Record<string, unknown>>(award.evidence_json, {});

  switch (award.kind) {
    case 'badge': {
      evidence = { ...evidence, kind: 'badge', role: award.recipient_role };
      break;
    }

    case 'license_term':
    case 'license_lifetime': {
      const plan = award.kind === 'license_lifetime' ? 'lifetime' : 'term';
      const durationDays = plan === 'term' ? Math.max(1, Math.round(Number(cfg.duration_days ?? 365))) : undefined;
      const grant = await grantPrizeLicense(env, {
        userId: award.user_id,
        plan,
        durationDays,
        awardId: award.id,
        now: at,
      });
      if (grant.status === 'already_lifetime') {
        const fbKind = String(cfg.fallback_kind || 'assistant_boost');
        const fbCfg = (cfg.fallback_config as Record<string, unknown>) || {};
        const fbDetails = await applyFallbackReward(env, award, fbKind, fbCfg, at);
        finalStatus = 'fallback_fulfilled';
        evidence = { ...evidence, reason: 'already_lifetime', fallback_from: award.kind, ...fbDetails };
      } else {
        evidence = { ...evidence, license_status: grant.status, plan: grant.plan, creator_until: grant.creatorUntil };
      }
      break;
    }

    case 'main_shelf': {
      if (!project) throw bad('main_shelf award requires project_id.');
      await promoteProjectToMainShelf(env, project.id, award.id, at);
      evidence = { ...evidence, promoted_shelf: 'main' };
      break;
    }

    case 'spotlight': {
      if (!project) throw bad('spotlight award requires project_id.');
      await promoteProjectToMainShelf(env, project.id, award.id, at);
      const prevFeatured = project.featured ? 1 : 0;
      const days = Math.max(1, Math.round(Number(cfg.duration_days ?? DEFAULT_SPOTLIGHT_DAYS)));
      const rotate = !!cfg.rotate;
      const existing = await env.DB.prepare('SELECT id, starts_at, ends_at FROM project_promos WHERE award_id = ? AND revoked_at IS NULL')
        .bind(award.id)
        .first<{ id: string; starts_at: number; ends_at: number }>();
      let promoId = existing?.id;
      let startsAt = existing?.starts_at ?? at;
      let endsAt = existing?.ends_at ?? at + days * DAY_MS;
      if (!existing) {
        const win = await scheduleSpotlightWindow(env, days, rotate, at);
        startsAt = win.startsAt;
        endsAt = win.endsAt;
        promoId = 'prm_' + rid(14);
        await env.DB.prepare(
          `INSERT OR IGNORE INTO project_promos
             (id, project_id, award_id, kind, status, value_int, cap_pence, spent_pence, duration_days, starts_at, ends_at, previous_featured)
           VALUES (?, ?, ?, 'spotlight', 'active', ?, 0, 0, ?, ?, ?, ?)`,
        )
          .bind(promoId, project.id, award.id, Math.max(1, Math.round(Number(cfg.weight ?? 1))), days, startsAt, endsAt, prevFeatured)
          .run();
      }
      if (startsAt <= at) {
        await env.DB.prepare("UPDATE projects SET featured = 1 WHERE id = ? AND status = 'live' AND shelf = 'main'").bind(project.id).run();
      }
      evidence = { ...evidence, promo_id: promoId, starts_at: startsAt, ends_at: endsAt, previous_featured: prevFeatured };
      break;
    }

    case 'storage_boost': {
      if (!project) throw bad('storage_boost award requires project_id.');
      const s = await getSettings(env);
      const currentBytes = budgetOf(project, s).bytes;
      const targetBytes = Math.round(Number(cfg.storage_bytes ?? Number(cfg.storage_mb ?? 250) * 1024 * 1024));
      if (targetBytes > currentBytes) {
        await setGameStorage(env, project, targetBytes, 'jam_prize:' + award.id);
      }
      evidence = { ...evidence, previous_bytes: currentBytes, granted_bytes: Math.max(currentBytes, targetBytes) };
      break;
    }

    case 'assistant_boost': {
      const valueInt = Math.max(1, Math.round(Number(cfg.daily_messages ?? cfg.value_int ?? 50)));
      const days = Math.max(1, Math.round(Number(cfg.duration_days ?? 90)));
      const perkId = 'upk_' + rid(14);
      await env.DB.prepare(
        "INSERT OR IGNORE INTO user_perks (id, user_id, award_id, kind, value_int, starts_at, ends_at) VALUES (?, ?, ?, 'assistant_boost', ?, ?, ?)",
      )
        .bind(perkId, award.user_id, award.id, valueInt, at, at + days * DAY_MS)
        .run();
      evidence = { ...evidence, daily_messages: valueInt, duration_days: days, ends_at: at + days * DAY_MS };
      break;
    }

    case 'commission_promo': {
      if (!project) throw bad('commission_promo award requires project_id.');
      const s = await getSettings(env, true);
      if (!(await commercialPromosOpen(env, s))) return { status: 'deferred', detail: { reason: 'commercial_promos_disabled' } };
      const bps = Math.round(Number(cfg.commission_bps ?? MIN_COMMISSION_BPS));
      if (bps < MIN_COMMISSION_BPS) throw bad(`commission_bps must be >= ${MIN_COMMISSION_BPS}.`);
      const capPence = Math.max(0, Math.round(Number(cfg.cap_pence ?? award.amount_pence ?? 0)));
      const durDays = Math.max(1, Math.round(Number(cfg.duration_days ?? DEFAULT_PROMO_DURATION_DAYS)));
      const actDays = clamp(Math.round(Number(cfg.activate_days ?? DEFAULT_PROMO_ACTIVATE_DAYS)), 180, MAX_PROMO_ACTIVATE_DAYS);
      const activateBy = (jam.results_frozen_at ?? at) + actDays * DAY_MS;
      const promoId = 'prm_' + rid(14);
      await env.DB.prepare(
        `INSERT OR IGNORE INTO project_promos
           (id, project_id, award_id, kind, status, value_int, cap_pence, spent_pence, activate_by, duration_days, starts_at, ends_at, previous_featured)
         VALUES (?, ?, ?, 'commission_bps', 'pending_activation', ?, ?, 0, ?, ?, NULL, NULL, 0)`,
      )
        .bind(promoId, project.id, award.id, bps, capPence, activateBy, durDays)
        .run();
      const stored = await env.DB.prepare('SELECT id FROM project_promos WHERE award_id = ? AND revoked_at IS NULL').bind(award.id).first<{ id: string }>();
      evidence = { ...evidence, promo_id: stored?.id ?? promoId, commission_bps: bps, cap_pence: capPence, activate_by: activateBy, duration_days: durDays };
      break;
    }

    case 'subsidy_pool': {
      if (!project) throw bad('subsidy_pool award requires project_id.');
      const s = await getSettings(env, true);
      if (!(await commercialPromosOpen(env, s))) return { status: 'deferred', detail: { reason: 'commercial_promos_disabled' } };
      const isOpen = !!project.open_implementation && !(Number(project.skill_price_cents) > 0);
      const commBps = Math.round((isOpen ? s.platform_fee_open_percent : s.platform_fee_percent) * 100);
      const maxPct = maxCashbackImmuneSubsidyPercent(commBps);
      const requestedPct = Math.round(Number(cfg.subsidy_percent ?? cfg.value_int ?? maxPct));
      const subsidyPct = clamp(requestedPct, 1, Math.max(1, maxPct));
      const capPence = Math.max(0, Math.round(Number(cfg.cap_pence ?? award.amount_pence ?? 0)));
      const durDays = Math.max(1, Math.round(Number(cfg.duration_days ?? DEFAULT_PROMO_DURATION_DAYS)));
      const actDays = clamp(Math.round(Number(cfg.activate_days ?? DEFAULT_PROMO_ACTIVATE_DAYS)), 180, MAX_PROMO_ACTIVATE_DAYS);
      const activateBy = (jam.results_frozen_at ?? at) + actDays * DAY_MS;
      const promoId = 'prm_' + rid(14);
      await env.DB.prepare(
        `INSERT OR IGNORE INTO project_promos
           (id, project_id, award_id, kind, status, value_int, cap_pence, spent_pence, activate_by, duration_days, starts_at, ends_at, previous_featured)
         VALUES (?, ?, ?, 'subsidy_pool', 'pending_activation', ?, ?, 0, ?, ?, NULL, NULL, 0)`,
      )
        .bind(promoId, project.id, award.id, subsidyPct, capPence, activateBy, durDays)
        .run();
      const stored = await env.DB.prepare('SELECT id FROM project_promos WHERE award_id = ? AND revoked_at IS NULL').bind(award.id).first<{ id: string }>();
      evidence = { ...evidence, promo_id: stored?.id ?? promoId, subsidy_percent: subsidyPct, cap_pence: capPence, activate_by: activateBy, duration_days: durDays };
      break;
    }

    case 'game_key': {
      if (!jam.featured || award.recipient_role !== 'player') {
        throw forbidden('game_key awards are only for players in official platform events.');
      }
      if (!evidence.redeem_key) {
        const keyProjectId = String(cfg.key_project_id || '');
        const keyGame = keyProjectId
          ? await env.DB.prepare("SELECT * FROM projects WHERE id = ? AND status = 'live' AND price_cents > 0").bind(keyProjectId).first<Project>()
          : null;
        if (!keyGame) return { status: 'deferred', detail: { reason: 'key_project_unavailable' } };
        if (keyGame.owner_id === award.user_id) {
          const fbKind = String(cfg.fallback_kind || 'badge');
          finalStatus = 'fallback_fulfilled';
          evidence = { ...evidence, reason: 'own_game', fallback_kind: fbKind };
        } else {
          // The key is tied to this award by its note, so a retry after a stop between making the key and saving it
          // below finds the key already made instead of issuing a second one.
          const keyNote = `Official event award ${award.id}`;
          const prior = await env.DB.prepare(
            "SELECT code, batch FROM coupons WHERE project_id = ? AND kind = 'key' AND note = ? ORDER BY rowid LIMIT 1",
          )
            .bind(keyGame.id, keyNote)
            .first<{ code: string; batch: string }>();
          const made = prior
            ? { batch: prior.batch, codes: [showKey(prior.code) as string] }
            : ((await createKeys(env.DB, keyGame, { count: 1, note: keyNote }, at)) as { batch: string; codes: string[] });
          evidence = {
            ...evidence,
            redeem_key: made.codes[0],
            key_batch: made.batch,
            key_project_id: keyGame.id,
            key_game_title: keyGame.title,
          };
          // saved at once, before anything else can fail
          await env.DB.prepare("UPDATE jam_awards SET evidence_json = ?1 WHERE id = ?2 AND status = 'pending'")
            .bind(JSON.stringify(evidence), award.id)
            .run();
        }
      }
      break;
    }

    case 'cash_gbp': {
      const due = award.claim_due_at ?? at + claimWindowMs(await getSettings(env));
      await env.DB.prepare(
        "UPDATE jam_awards SET status = 'awaiting_claim', claim_due_at = ?1, updated_at = ?2 WHERE id = ?3 AND status = 'pending'",
      )
        .bind(due, at, award.id)
        .run();
      return { status: 'awaiting_claim' };
    }
  }

  const upd = await env.DB.prepare(
    "UPDATE jam_awards SET status = ?1, fulfilled_at = ?2, evidence_json = ?3, updated_at = ?2 WHERE id = ?4 AND status = 'pending'",
  )
    .bind(finalStatus, at, JSON.stringify(evidence), award.id)
    .run();

  if (upd.meta.changes) {
    await notifyJamAwardEvent(env, {
      event: 'jam_award_won',
      jam,
      userId: award.user_id,
      awardId: award.id,
      kind: award.kind,
      label,
      rank: award.rank,
      amountPence: award.amount_pence,
      game: project ? { id: project.id, slug: project.slug, title: project.title } : null,
      redeemKey: typeof evidence.redeem_key === 'string' ? evidence.redeem_key : null,
      keyGameTitle: typeof evidence.key_game_title === 'string' ? evidence.key_game_title : null,
      fallback: finalStatus === 'fallback_fulfilled',
      at,
    }).catch(() => 0);
  }
  return { status: finalStatus, detail: evidence };
}

// ---- 8. Cash Award Claim & Closed-Country Fallback ------------------------------------------------------------------

type AwardStandingStop = 'jam_cancelled' | 'project_takedown';
type AwardStandingWait = 'results_not_frozen' | 'account_suspended' | 'account_restricted' | 'risk_review';

/**
 * The checks every award must pass before anything is given for it, shared by the cash claim, the cash-to-package
 * switch and non-cash fulfillment (review 2026-12-19 C1): the event is not cancelled, its results are frozen, the entry was not taken down,
 * and the winner's account is active, not on the risk ban list and not under an L3+ risk review. `revoke` ends the
 * award; `wait` keeps it where it is until the account is cleared. Never checks a creator license.
 */
export async function awardStanding(
  env: Env,
  award: JamAwardRow,
): Promise<{ revoke?: AwardStandingStop; wait?: AwardStandingWait; jam?: JamRow; game: { id: string; slug: string; title: string } | null }> {
  const jam = await env.DB.prepare('SELECT * FROM jams WHERE id = ?').bind(award.jam_id).first<JamRow>();
  if (!jam || jam.status === 'cancelled') return { revoke: 'jam_cancelled', game: null };
  // Awards of results that are not frozen yet (a freeze that failed part way, review 2026-12-19 C5) give nothing.
  if (jam.results_status !== 'frozen') return { wait: 'results_not_frozen', jam, game: null };
  let game: { id: string; slug: string; title: string } | null = null;
  if (award.project_id) {
    const p = await env.DB.prepare('SELECT id, slug, title, status, takedown_category FROM projects WHERE id = ?')
      .bind(award.project_id)
      .first<{ id: string; slug: string; title: string; status: string; takedown_category: string | null }>();
    if (!p || p.status === 'removed' || (p.takedown_category && p.takedown_category !== 'minor')) return { revoke: 'project_takedown', game: null };
    game = { id: p.id, slug: p.slug, title: p.title };
  }
  const user = await env.DB.prepare('SELECT id, status FROM users WHERE id = ?').bind(award.user_id).first<{ id: string; status: string }>();
  if (!user || user.status !== 'active') return { wait: 'account_suspended', jam, game };
  if (await env.DB.prepare('SELECT 1 FROM risk_bans WHERE creator_id = ? LIMIT 1').bind(award.user_id).first()) {
    return { wait: 'account_restricted', jam, game };
  }
  const rc = await env.DB.prepare('SELECT level, manual_level, finding_level FROM risk_cases WHERE creator_id = ?')
    .bind(award.user_id)
    .first<{ level: number; manual_level: number | null; finding_level: number | null }>();
  if (rc && Math.max(rc.level || 0, rc.manual_level || 0, rc.finding_level || 0) >= 3) return { wait: 'risk_review', jam, game };
  return { jam, game };
}

/** Revokes an award that has not been given yet (pending, awaiting_claim or checking) because its event or entry fell away. */
async function revokeForStanding(env: Env, awardId: string, reason: AwardStandingStop, at: number): Promise<void> {
  await env.DB.prepare(
    "UPDATE jam_awards SET status = 'revoked', revoked_at = ?1, revoked_reason = ?2, updated_at = ?1 WHERE id = ?3 AND status IN ('pending', 'awaiting_claim', 'checking')",
  )
    .bind(at, reason, awardId)
    .run();
}

/** An award's prize name in English. */
export async function prizeLabel(env: Env, prizeId: string): Promise<string> {
  const row = await env.DB.prepare('SELECT label_i18n FROM jam_prizes WHERE id = ?').bind(prizeId).first<{ label_i18n: string }>();
  return labelSummary(row?.label_i18n || 'Official Cash Prize');
}

export interface CashClaimState { status: AwardStatus; reason?: string; can_fallback?: boolean; ready?: boolean }

/**
 * Checks where a claimed cash prize stands and keeps the answer on the award: `check_reason` is what is still missing
 * (null once nothing is) and `pay_ready_at` is since when it can be paid, which puts it in the admins' queue
 * (src/admin-inbox.ts). It never pays and never touches a balance: an admin pays it (src/prize-payments.ts).
 */
export async function processCheckingCashAward(env: Env, awardId: string, at = now()): Promise<CashClaimState> {
  const award = await env.DB.prepare('SELECT * FROM jam_awards WHERE id = ?').bind(awardId).first<JamAwardRow>();
  if (!award) throw notFound('Award not found.');
  if (award.kind !== 'cash_gbp') throw bad('Not a cash award.');
  if (award.status !== 'checking') return { status: award.status };
  if (await livePayment(env, award.id)) return { status: 'checking', reason: 'payment_in_progress' };

  const keep = async (reason: string | null, extra: { can_fallback?: boolean } = {}): Promise<CashClaimState> => {
    await env.DB.prepare(
      `UPDATE jam_awards SET check_reason = ?1, pay_ready_at = CASE WHEN ?1 IS NULL THEN COALESCE(pay_ready_at, ?2) ELSE NULL END
       WHERE id = ?3 AND status = 'checking'`,
    )
      .bind(reason, at, award.id)
      .run();
    return reason ? { status: 'checking', reason, ...extra } : { status: 'checking', reason: 'ready_to_pay', ready: true };
  };

  const s = await getSettings(env, true);
  if (!(await cashPrizesOpen(env, s))) return keep('cash_prizes_disabled');
  const standing = await awardStanding(env, award);
  if (standing.revoke) {
    await revokeForStanding(env, award.id, standing.revoke, at);
    return { status: 'revoked', reason: standing.revoke };
  }
  if (standing.wait) return keep(standing.wait);
  const c = await payeeOf(env, s, award.user_id, award.amount_pence, at);
  return keep(c.reason || c.account, c.canFallback ? { can_fallback: true } : {});
}

/** Refuses a claim or switch while the award's event results are not frozen (review #678b). */
async function refuseUnlessFrozen(env: Env, award: JamAwardRow): Promise<void> {
  const j = await env.DB.prepare('SELECT results_status FROM jams WHERE id = ?').bind(award.jam_id).first<{ results_status: string }>();
  if (j?.results_status !== 'frozen') {
    throw new AppError(409, "This event's results are not final yet. You can claim your award once they are.", 'results_not_frozen');
  }
}

/**
 * Project owner claims a `cash_gbp` award: awaiting_claim -> checking, where it stays until an admin has paid it
 * (src/prize-payments.ts) or the winner takes the non-cash package. NEVER requires a creator license.
 */
export async function claimCashAward(
  env: Env,
  userId: string,
  awardId: string,
  opts: { rulesAccepted: boolean; age18Confirmed: boolean; mfaVerified?: boolean; now?: number },
): Promise<CashClaimState> {
  const at = opts.now ?? now();
  const award = await env.DB.prepare('SELECT * FROM jam_awards WHERE id = ?').bind(awardId).first<JamAwardRow>();
  if (!award || award.user_id !== userId) throw notFound('Award not found.');
  if (award.kind !== 'cash_gbp') throw bad('Only cash awards use the claim flow.');
  if (award.status === 'fulfilled' || award.status === 'fallback_fulfilled') {
    return { status: award.status };
  }
  if (award.status === 'expired' || award.status === 'revoked' || award.status === 'held') {
    throw new AppError(409, `This award cannot be claimed (${award.status}).`, 'award_not_claimable');
  }
  if (award.claim_due_at != null && at >= award.claim_due_at && award.status === 'awaiting_claim') {
    await env.DB.prepare("UPDATE jam_awards SET status = 'expired', updated_at = ?1 WHERE id = ?2 AND status = 'awaiting_claim'").bind(at, award.id).run();
    throw new AppError(409, 'The time to claim this award has passed.', 'claim_expired');
  }
  if (!(await cashPrizesOpen(env))) {
    throw forbidden('Cash prize claims are not enabled yet.');
  }
  if (opts.mfaVerified === false) {
    throw forbidden('Confirm with two-step verification before claiming a cash award.');
  }
  if (!opts.rulesAccepted) throw bad('Accept the Official Rules to claim your award.');
  if (!opts.age18Confirmed) throw bad('Confirm that you are at least 18 years old.');
  // An award of results that are not frozen (left by a freeze that failed part way) cannot be claimed: the retry clears
  // it and may give the prize to another entry (review #678b).
  await refuseUnlessFrozen(env, award);

  if (award.status === 'awaiting_claim') {
    const prevEv = parseJson<Record<string, unknown>>(award.evidence_json, {});
    await env.DB.prepare(
      "UPDATE jam_awards SET status = 'checking', claimed_at = COALESCE(claimed_at, ?1), evidence_json = ?2, updated_at = ?1 WHERE id = ?3 AND status = 'awaiting_claim'",
    )
      .bind(at, JSON.stringify({ ...prevEv, rules_accepted_at: at, age_18_confirmed: true }), award.id)
      .run();
  }

  return processCheckingCashAward(env, award.id, at);
}

/**
 * Lets a winner in a closed payout country (or where voluntary fallback is configured) switch a `cash_gbp` award into
 * an equivalent non-cash platform package (`fallback_fulfilled`).
 *
 * The package is worth as much as the cash, so the switch passes the same checks as a cash claim (review 2026-12-19
 * C1): cash prizes are open, the claim window has not passed, fresh two-step verification, the Official Rules and the
 * 18+ confirmation, the event and entry still stand, the account is active and clear of risk bans, L3+ reviews and
 * sanctions holds. The country is the one on the winner's payout details, never one sent with the request.
 */
export async function switchAwardToFallback(
  env: Env,
  userId: string,
  awardId: string,
  opts: { rulesAccepted?: boolean; age18Confirmed?: boolean; mfaVerified?: boolean; now?: number } = {},
): Promise<{ status: 'fallback_fulfilled'; granted: Record<string, unknown>[] }> {
  const at = opts.now ?? now();
  const award = await env.DB.prepare('SELECT * FROM jam_awards WHERE id = ?').bind(awardId).first<JamAwardRow>();
  if (!award || award.user_id !== userId) throw notFound('Award not found.');
  if (award.kind !== 'cash_gbp') throw bad('Fallback conversion is only for cash awards.');
  if (award.status === 'fallback_fulfilled') return giveFallbackPackage(env, award, at);
  if (award.status !== 'awaiting_claim' && award.status !== 'checking') {
    throw new AppError(409, `This award cannot be converted (${award.status}).`, 'award_not_convertible');
  }
  if (award.claim_due_at != null && at >= award.claim_due_at && award.status === 'awaiting_claim') {
    await env.DB.prepare("UPDATE jam_awards SET status = 'expired', updated_at = ?1 WHERE id = ?2 AND status = 'awaiting_claim'").bind(at, award.id).run();
    throw new AppError(409, 'The time to claim this award has passed.', 'claim_expired');
  }

  const s = await getSettings(env, true);
  if (!(await cashPrizesOpen(env, s))) throw forbidden('Cash prize claims are not enabled yet.');
  if (opts.mfaVerified !== true) throw forbidden('Confirm with two-step verification before switching this award.');
  if (!opts.rulesAccepted) throw bad('Accept the Official Rules to switch this award.');
  if (!opts.age18Confirmed) throw bad('Confirm that you are at least 18 years old.');
  await refuseUnlessFrozen(env, award);
  if (await livePayment(env, award.id)) throw new AppError(409, 'Your prize is being paid, so it can no longer be switched.', 'prize_payment_exists');

  const standing = await awardStanding(env, award);
  if (standing.revoke) {
    await revokeForStanding(env, award.id, standing.revoke, at);
    throw new AppError(409, 'This award can no longer be claimed.', standing.revoke);
  }
  if (standing.wait) {
    throw new AppError(409, 'This award cannot be switched while your account is under review.', standing.wait);
  }

  const prof = await profileOf(env, userId);
  if (!prof) {
    throw new AppError(409, 'Add your payout details first, so we know which country you live in.', 'payout_profile_required');
  }
  if (prof.sanctions_status === 'review' || prof.sanctions_status === 'blocked') {
    throw new AppError(409, 'This award cannot be switched while your account is under review.', 'sanctions_review');
  }
  const cfg = parseJson<Record<string, unknown>>(award.config_json, {});
  const country = String(prof.country || '').trim().toUpperCase();
  const countryIsOpen = country ? payoutCountryOpen(s, country, prof.currency) : false;
  if (country && (NO_PAYOUT_COUNTRIES as readonly string[]).includes(country)) {
    throw new AppError(409, 'This award cannot be converted for your country.', 'sanctions_review');
  }

  if (countryIsOpen && !cfg.allow_voluntary_fallback) {
    throw new AppError(409, 'Cash payouts are open in your country; complete your cash claim instead.', 'payout_country_open');
  }

  // Non-cash equivalent package (no commercial sales voucher when country is closed per §8.3 #5)
  const configuredItems = Array.isArray(cfg.fallback_package)
    ? (cfg.fallback_package as FallbackItem[])
    : [
        { kind: 'license_lifetime', config: {} },
        { kind: 'spotlight', config: { duration_days: 14 } },
        { kind: 'storage_boost', config: { storage_mb: 500 } },
        { kind: 'assistant_boost', config: { daily_messages: 100, duration_days: 180 } },
      ];
  // Strip commercial promos if country is closed for royalty payouts
  const plan = configuredItems.filter((item) => countryIsOpen || (item.kind !== 'commission_promo' && item.kind !== 'subsidy_pool'));

  // CAS transition first so concurrent fallback + cash claim can NEVER double-fulfill. The package to give goes into the
  // same write with fallback_done = false (review 2026-12-19 C6): if giving it fails part way, a retry by the winner or
  // the awards tick (resumeFallbackPackages) gives what is missing; every item is idempotent per award.
  const cas = await env.DB.prepare(
    "UPDATE jam_awards SET status = 'fallback_fulfilled', claimed_at = COALESCE(claimed_at, ?1), fulfilled_at = ?1, evidence_json = ?3, check_reason = NULL, pay_ready_at = NULL, updated_at = ?1 WHERE id = ?2 AND status IN ('awaiting_claim', 'checking') AND NOT EXISTS (SELECT 1 FROM jam_prize_payments WHERE award_id = ?2 AND status IN ('paying', 'paid'))",
  )
    .bind(
      at,
      award.id,
      JSON.stringify({
        ...parseJson<Record<string, unknown>>(award.evidence_json, {}),
        rules_accepted_at: at,
        age_18_confirmed: true,
        fallback_country: country,
        fallback_plan: plan,
        fallback_done: false,
      }),
    )
    .run();
  if (!cas.meta.changes) {
    const fresh = await env.DB.prepare('SELECT * FROM jam_awards WHERE id = ?').bind(award.id).first<JamAwardRow>();
    if (fresh?.status === 'fallback_fulfilled') return giveFallbackPackage(env, fresh, at);
    throw new AppError(409, 'This award was already processed.', 'award_conflict');
  }
  const fresh = await env.DB.prepare('SELECT * FROM jam_awards WHERE id = ?').bind(award.id).first<JamAwardRow>();
  return giveFallbackPackage(env, fresh!, at);
}

type FallbackItem = { kind: string; config?: Record<string, unknown> };

/**
 * Gives the package recorded on a `fallback_fulfilled` cash award (`evidence_json.fallback_plan`), item by item, then
 * marks it done and tells the winner. Safe to run again: each item is keyed to the award, so a rerun only adds what a
 * failed run did not (review 2026-12-19 C6). An award no longer `fallback_fulfilled` (revoked meanwhile) gets nothing.
 */
async function giveFallbackPackage(env: Env, award: JamAwardRow, at: number): Promise<{ status: 'fallback_fulfilled'; granted: Record<string, unknown>[] }> {
  const ev = parseJson<Record<string, unknown>>(award.evidence_json, {});
  if (ev.fallback_done !== false || !Array.isArray(ev.fallback_plan)) {
    return { status: 'fallback_fulfilled', granted: (ev.fallback_items as Record<string, unknown>[]) || [] };
  }
  const granted: Record<string, unknown>[] = [];
  for (const item of ev.fallback_plan as FallbackItem[]) {
    const still = await env.DB.prepare('SELECT status FROM jam_awards WHERE id = ?').bind(award.id).first<{ status: AwardStatus }>();
    if (still?.status !== 'fallback_fulfilled') return { status: 'fallback_fulfilled', granted };
    if (item.kind === 'license_lifetime' || item.kind === 'license_term') {
      const r = await grantPrizeLicense(env, {
        userId: award.user_id,
        plan: item.kind === 'license_lifetime' ? 'lifetime' : 'term',
        durationDays: Number(item.config?.duration_days ?? 365),
        awardId: award.id,
        now: at,
      });
      granted.push({ kind: item.kind, result: r.status });
    } else {
      const detail = await applyFallbackReward(env, award, item.kind, item.config || {}, at);
      granted.push(detail);
    }
  }

  const done = await env.DB.prepare(
    "UPDATE jam_awards SET evidence_json = ?1, updated_at = ?2 WHERE id = ?3 AND status = 'fallback_fulfilled' AND evidence_json = ?4",
  )
    .bind(JSON.stringify({ ...ev, fallback_done: true, fallback_items: granted }), at, award.id, award.evidence_json)
    .run();
  if (!done.meta.changes) return { status: 'fallback_fulfilled', granted };

  const jam = await env.DB.prepare('SELECT * FROM jams WHERE id = ?').bind(award.jam_id).first<JamRow>();
  if (jam) {
    const game = award.project_id
      ? await env.DB.prepare('SELECT id, slug, title FROM projects WHERE id = ?').bind(award.project_id).first<{ id: string; slug: string; title: string }>()
      : null;
    await notifyJamAwardEvent(env, {
      event: 'jam_award_won',
      jam,
      userId: award.user_id,
      awardId: award.id,
      kind: 'cash_gbp',
      label: 'Official Event Reward Package',
      rank: award.rank,
      amountPence: award.amount_pence,
      game,
      fallback: true,
      at,
    }).catch(() => 0);
  }

  return { status: 'fallback_fulfilled', granted };
}

/** Finishes cash-to-package switches that stopped part way (review 2026-12-19 C6); run by the awards tick. */
async function resumeFallbackPackages(env: Env, at: number, max = 20): Promise<number> {
  const rows = (
    await env.DB.prepare(
      "SELECT * FROM jam_awards WHERE kind = 'cash_gbp' AND status = 'fallback_fulfilled' AND json_extract(evidence_json, '$.fallback_done') = 0 ORDER BY updated_at ASC LIMIT ?",
    )
      .bind(max)
      .all<JamAwardRow>()
  ).results;
  let n = 0;
  for (const award of rows) {
    try {
      await giveFallbackPackage(env, award, at);
      n++;
    } catch (e) {
      console.error(JSON.stringify({ event: 'jam_fallback_resume_error', award: award.id, error: String((e as Error)?.message || e).slice(0, 200) }));
    }
  }
  return n;
}

// ---- 9. Serial Cron Workers ('jam_judge' and 'jam_awards') ----------------------------------------------------------

/**
 * Serial cron worker under `withLease(env, 'jam_judge', 5*60000, ...)`:
 *   1. Locks submitted entries (`locked_version`, `locked_members_json`) & cleans unused passes once `ends_at` passes
 *   2. Transitions jams past `voting_ends_at` through `open` -> `auditing` -> `jury_review` / `frozen`
 */
export async function runJamJudgeTick(
  env: Env,
  at = now(),
): Promise<{ locked?: 1; entriesLocked: number; passesRevoked: number; audited: number; toJury: number; autoFrozen: number }> {
  const out = await withLease(env, JAM_JUDGE_LEASE, LEASE_TTL_MS, async (lease: Lease) => {
    let entriesLocked = 0;
    let passesRevoked = 0;
    let audited = 0;
    let toJury = 0;
    let autoFrozen = 0;

    // 1) Snapshot locked_version & locked_members_json for active jams past ends_at
    const closedEntryJams = (
      await env.DB.prepare(
        `SELECT DISTINCT j.id, j.allow_free_entry
         FROM jams j
         WHERE j.status = 'active' AND j.kind = 'jam' AND j.ends_at <= ?1
           AND (
             EXISTS (SELECT 1 FROM jam_entries e WHERE e.jam_id = j.id AND e.locked_version IS NULL AND e.disqualified_at IS NULL)
             OR (j.allow_free_entry = 1 AND EXISTS (SELECT 1 FROM jam_publish_passes p WHERE p.jam_id = j.id AND p.status IN ('issued', 'bound')))
           )
         LIMIT 20`,
      )
        .bind(at)
        .all<{ id: string; allow_free_entry: number }>()
    ).results;

    for (const j of closedEntryJams) {
      if (!(await renew(env, lease))) break;
      try {
        // Merges the team at submission with the team at the close (review 2026-12-19 C7): a member who joined after
        // submitting is locked too, so leaving the team later does not let them vote for the entry.
        const r = await lockEntriesAtClose(env.DB, j.id, at);
        entriesLocked += r.locked;

        if (j.allow_free_entry) {
          const pr = await revokeUnusedPassesForJam(env, j.id, at);
          passesRevoked += pr.expiredUnbound + pr.revokedBound;
        }
      } catch (e) {
        // One failing event never holds up the others (review 2026-12-19 C3).
        console.error(JSON.stringify({ event: 'jam_judge_tick_error', jam: j.id, step: 'lock', error: String((e as Error)?.message || e).slice(0, 200) }));
      }
    }

    // 2) Progress jams past voting_ends_at
    const dueJams = (
      await env.DB.prepare(
        `SELECT * FROM jams
         WHERE status = 'active' AND kind = 'jam' AND voting_ends_at IS NOT NULL AND voting_ends_at <= ?1
           AND results_status IN ('open', 'auditing')
         ORDER BY voting_ends_at ASC
         LIMIT 20`,
      )
        .bind(at)
        .all<JamRow>()
    ).results;

    for (const j of dueJams) {
      if (!(await renew(env, lease))) break;
      try {
        const hasCash = !!(
          await env.DB.prepare("SELECT 1 FROM jam_prizes WHERE jam_id = ? AND kind = 'cash_gbp' LIMIT 1").bind(j.id).first()
        );
        if (j.results_status === 'open') {
          if (!j.featured && j.audit_hours === 0 && j.judging_mode === 'community' && !hasCash) {
            await freezeJamResults(env, j.id, { actorId: 'system', now: at });
            autoFrozen++;
          } else {
            await env.DB.prepare("UPDATE jams SET results_status = 'auditing' WHERE id = ? AND results_status = 'open'").bind(j.id).run();
            audited++;
          }
          continue;
        }

        // results_status === 'auditing'
        const auditEnd = (j.voting_ends_at ?? j.ends_at) + Math.max(0, j.audit_hours) * HOUR_MS;
        if (at < auditEnd) continue;

        const audit = await auditJamCommunityVotes(env, j.id, at);
        if (hasCash || j.judging_mode === 'jury' || j.judging_mode === 'hybrid' || audit.has_redline_flags) {
          await env.DB.prepare("UPDATE jams SET results_status = 'jury_review' WHERE id = ? AND results_status = 'auditing'").bind(j.id).run();
          toJury++;
        } else {
          await freezeJamResults(env, j.id, { actorId: 'system', now: at });
          autoFrozen++;
        }
      } catch (e) {
        console.error(JSON.stringify({ event: 'jam_judge_tick_error', jam: j.id, step: 'results', error: String((e as Error)?.message || e).slice(0, 200) }));
      }
    }

    return { entriesLocked, passesRevoked, audited, toJury, autoFrozen };
  });

  if (!out) return { locked: 1, entriesLocked: 0, passesRevoked: 0, audited: 0, toJury: 0, autoFrozen: 0 };
  return out;
}

/**
 * Serial cron worker under `withLease(env, 'jam_awards', 5*60000, ...)`.
 *
 * Only rows with work to do are selected: `held` rows (waiting for an admin) and `awaiting_claim` rows whose claim window
 * is still open are filtered out in SQL, so they can never fill the batch. A row that is examined but left as it was (a
 * promo deferred by a flag, a `checking` row still waiting on a check, a row whose processing failed) has its
 * `updated_at` moved forward, so the next tick starts with the rows behind it and every row keeps its turn.
 * The query keeps the partial index's own predicate (`status IN (...)`) so SQLite can use `jam_awards_work`.
 */
export async function runJamAwardsTick(
  env: Env,
  at = now(),
  max = 50,
): Promise<{
  locked?: 1;
  processed: number;
  fulfilled: number;
  fallback: number;
  expired: number;
  deferred: number;
  promosExpired: number;
}> {
  const out = await withLease(env, JAM_AWARDS_LEASE, LEASE_TTL_MS, async (lease: Lease) => {
    let processed = 0;
    let fulfilled = 0;
    let fallback = 0;
    let expired = 0;
    let deferred = 0;
    let promosExpired = 0;

    // A row examined but left in the same state goes to the back of the queue (CAS on the state read).
    const requeue = (award: JamAwardRow) =>
      env.DB.prepare('UPDATE jam_awards SET updated_at = MAX(?1, updated_at + 1) WHERE id = ?2 AND status = ?3 AND updated_at = ?4')
        .bind(at, award.id, award.status, award.updated_at)
        .run()
        .catch(() => null);

    try {
      // Uses partial index `jam_awards_work(status, updated_at) WHERE status IN ('pending', 'awaiting_claim', 'checking', 'held')`
      const rows = (
        await env.DB.prepare(
          `SELECT * FROM jam_awards
           WHERE status IN ('pending', 'awaiting_claim', 'checking', 'held')
             AND status IN ('pending', 'awaiting_claim', 'checking')
             AND (status != 'awaiting_claim' OR claim_due_at <= ?1)
           ORDER BY updated_at ASC
           LIMIT ?2`,
        )
          .bind(at, Math.max(1, Math.min(200, max)))
          .all<JamAwardRow>()
      ).results;

      for (const award of rows) {
        if (!(await renew(env, lease))) break;
        processed++;
        try {
          if (award.status === 'pending') {
            const res = await fulfillPendingAward(env, award, at);
            if (res.status === 'fulfilled') fulfilled++;
            else if (res.status === 'fallback_fulfilled') fallback++;
            else if (res.status === 'deferred') {
              deferred++;
              await requeue(award);
            }
          } else if (award.status === 'awaiting_claim') {
            const u = await env.DB.prepare(
              "UPDATE jam_awards SET status = 'expired', updated_at = ?1 WHERE id = ?2 AND status = 'awaiting_claim' AND claim_due_at <= ?1",
            )
              .bind(at, award.id)
              .run();
            if (u.meta.changes) {
              expired++;
              if (award.kind === 'cash_gbp') await tellUnclaimed(env, award);
            }
          } else if (award.status === 'checking') {
            const res = await processCheckingCashAward(env, award.id, at);
            if (res.status === 'checking') await requeue(award);
          }
        } catch (e) {
          // One bad award never stops the rest (review 2026-12-19 C3): log it and move it to the back of the queue.
          console.error(JSON.stringify({ event: 'jam_award_tick_error', award: award.id, kind: award.kind, error: String((e as Error)?.message || e).slice(0, 200) }));
          await requeue(award);
        }
      }
      // Winners who still have something to do before their time runs out, and claims that ran past it.
      await remindCashWinners(env, at).catch((e) => console.error('prize reminders', String(e)));
      // Packages whose switch stopped part way (review 2026-12-19 C6).
      fallback += await resumeFallbackPackages(env, at);
    } finally {
      // Spotlight, voucher and hold expiry runs every tick, whatever happened above.
      const promoTick = await expireProjectPromosTick(env, at);
      promosExpired = promoTick.expiredPromos + promoTick.expiredVouchers;
    }
    return { processed, fulfilled, fallback, expired, deferred, promosExpired };
  });

  if (!out) return { locked: 1, processed: 0, fulfilled: 0, fallback: 0, expired: 0, deferred: 0, promosExpired: 0 };
  return out;
}

// ---- 9b. Cash prizes: reminders, late claims and the next ranked entry ------------------------------------------------

const adminPrizes = (env: Env) => ({ href: `${resolveSiteOrigins({ ...env, PUBLIC_ORIGIN: originOf(env) }, new URL(originOf(env))).admin}/money?view=prizes`, label: 'Open Admin, Prizes to pay' });

/** A cash prize nobody claimed in time: the admins decide whether it goes to the next ranked entry. */
async function tellUnclaimed(env: Env, award: JamAwardRow): Promise<void> {
  const jam = await env.DB.prepare('SELECT title FROM jams WHERE id = ?').bind(award.jam_id).first<{ title: string }>();
  const next = (await runnersUp(env, award.id).catch(() => []))[0];
  await notifyAdmins(env, {
    category: 'money', kind: 'jam_prize_unclaimed', subject: 'a cash prize was not claimed in time',
    lines: [
      `The ${gbp(award.amount_pence)} prize${award.rank ? ` for place ${award.rank}` : ''} in ${jam?.title || award.jam_id} was not claimed and has lapsed.`,
      next ? `Next in the ranking: ${next.title} (place ${next.rank}). You can pass the prize on, or give its winner more time.` : 'No other ranked entry can take it. You can give its winner more time.',
    ],
    link: adminPrizes(env), dedupeKey: `jam_prize_unclaimed:${award.id}:${award.claim_due_at}`,
  }).catch(() => 0);
}

/**
 * Reminds cash winners who still have a step of their own to take, 7 and 2 days before their time runs out (once each
 * per due date), and tells the admins once about a claimed prize whose winner is past it: such a claim never lapses by
 * itself, because the winner has started and may be waiting for something.
 */
export async function remindCashWinners(env: Env, at = now(), max = 100): Promise<number> {
  const rows = (
    await env.DB.prepare(
      `SELECT a.* FROM jam_awards a JOIN jams j ON j.id = a.jam_id
       WHERE a.kind = 'cash_gbp' AND a.status IN ('awaiting_claim', 'checking') AND j.results_status = 'frozen'
         AND a.claim_due_at IS NOT NULL AND a.claim_due_at <= ?1
       ORDER BY a.claim_due_at ASC LIMIT ?2`,
    )
      .bind(at + CLAIM_REMINDER_DAYS[0] * DAY_MS, max)
      .all<JamAwardRow>()
  ).results;
  let sent = 0;
  for (const a of rows) {
    const theirs = a.status === 'awaiting_claim' || (!!a.check_reason && WINNER_STEPS.includes(a.check_reason));
    if (!theirs) continue;
    const due = a.claim_due_at!, jam = await env.DB.prepare('SELECT * FROM jams WHERE id = ?').bind(a.jam_id).first<JamRow>();
    if (!jam) continue;
    if (due <= at) {
      if (a.status === 'checking') {
        await notifyAdmins(env, {
          category: 'money', kind: 'jam_prize_late', subject: 'a prize winner has not finished in time',
          lines: [`The winner of ${gbp(a.amount_pence)} in ${jam.title} claimed the prize but has not finished their side (${a.check_reason}). Their time ran out on ${new Date(due).toISOString().slice(0, 10)}.`, 'Give them more time, or end the claim.'],
          link: adminPrizes(env), dedupeKey: `jam_prize_late:${a.id}:${due}`,
        }).catch(() => 0);
      }
      continue;
    }
    const stage = due - at <= CLAIM_REMINDER_DAYS[1] * DAY_MS ? CLAIM_REMINDER_DAYS[1] : CLAIM_REMINDER_DAYS[0];
    const game = a.project_id ? await env.DB.prepare('SELECT id, slug, title FROM projects WHERE id = ?').bind(a.project_id).first<{ id: string; slug: string; title: string }>() : null;
    await notifyJamAwardEvent(env, {
      event: 'jam_prize_claim_ready', jam, userId: a.user_id, awardId: a.id, kind: a.kind, label: await prizeLabel(env, a.prize_id), rank: a.rank, amountPence: a.amount_pence, claimDueAt: due, game,
      reminder: { stage: `${stage}:${due}`, started: a.status === 'checking' }, at,
    }).then(() => sent++, () => 0);
  }
  return sent;
}

/** Gives a cash winner more time: a lapsed, unclaimed prize becomes claimable again. */
export async function extendCashClaim(env: Env, awardId: string, days: number, at = now()): Promise<{ status: AwardStatus; claim_due_at: number }> {
  if (!Number.isInteger(days) || days < 1 || days > 60) throw bad('Choose 1 to 60 more days.');
  await refuseIfPassedOn(env, awardId);
  const due = at + days * DAY_MS;
  const u = await env.DB.prepare(
    `UPDATE jam_awards SET status = CASE WHEN status = 'expired' THEN (CASE WHEN claimed_at IS NULL THEN 'awaiting_claim' ELSE 'checking' END) ELSE status END, claim_due_at = ?1, updated_at = ?2
     WHERE id = ?3 AND kind = 'cash_gbp' AND status IN ('awaiting_claim', 'checking', 'expired') AND NOT EXISTS (SELECT 1 FROM jam_awards n WHERE n.passed_from = ?3)`,
  )
    .bind(due, at, awardId)
    .run();
  if (!u.meta.changes) throw new AppError(409, 'This prize has no claim to extend.', 'award_not_claimable');
  const a = await env.DB.prepare('SELECT status FROM jam_awards WHERE id = ?').bind(awardId).first<{ status: AwardStatus }>();
  return { status: a!.status, claim_due_at: due };
}

/** Ends a cash claim whose time has run out and whose winner has not finished their side. */
export async function endCashClaim(env: Env, awardId: string, at = now()): Promise<{ status: AwardStatus }> {
  const u = await env.DB.prepare(
    `UPDATE jam_awards SET status = 'expired', pay_ready_at = NULL, updated_at = ?1
     WHERE id = ?2 AND kind = 'cash_gbp' AND status IN ('awaiting_claim', 'checking') AND claim_due_at <= ?1 AND pay_ready_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM jam_prize_payments WHERE award_id = ?2 AND status IN ('paying', 'paid'))`,
  )
    .bind(at, awardId)
    .run();
  if (!u.meta.changes) throw new AppError(409, 'This claim cannot be ended: its time has not run out, or the prize is ready or being paid.', 'award_not_claimable');
  return { status: 'expired' };
}

async function refuseIfPassedOn(env: Env, awardId: string): Promise<void> {
  if (await env.DB.prepare('SELECT 1 FROM jam_awards WHERE passed_from = ?').bind(awardId).first())
    throw new AppError(409, 'This prize has gone to the next ranked entry.', 'prize_passed_on');
}

export interface RunnerUp { project_id: string; user_id: string; title: string; rank: number }
/**
 * The entries that can take over a cash prize its winner lost or did not claim, best placed first: ranked below it in
 * the same track, still standing, judged as a cash winner must be, and holding no cash prize of this event. To move
 * everyone up a place instead, an admin revokes the lower prize first and passes that one on after.
 */
export async function runnersUp(env: Env, awardId: string): Promise<RunnerUp[]> {
  const a = await env.DB.prepare('SELECT a.*, p.track FROM jam_awards a JOIN jam_prizes p ON p.id = a.prize_id WHERE a.id = ?').bind(awardId).first<JamAwardRow & { track: string }>();
  if (!a || a.kind !== 'cash_gbp' || a.rank == null) return [];
  const jam = await env.DB.prepare('SELECT * FROM jams WHERE id = ?').bind(a.jam_id).first<JamRow>();
  if (!jam || jam.status === 'cancelled' || jam.results_status !== 'frozen') return [];
  const track = a.track || 'overall';
  const [snap, judges, scores, rankings] = await Promise.all([
    env.DB.prepare(
      `SELECT s.project_id, s.owner_id, s.rank, s.track_ranks_json, p.title FROM jam_results_snapshot s
       JOIN projects p ON p.id = s.project_id JOIN users u ON u.id = s.owner_id
       JOIN jam_entries e ON e.jam_id = s.jam_id AND e.project_id = s.project_id
       WHERE s.jam_id = ?1 AND p.status != 'removed' AND p.owner_id = s.owner_id AND COALESCE(p.takedown_category, 'minor') = 'minor' AND u.status = 'active' AND e.disqualified_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM jam_awards x WHERE x.jam_id = s.jam_id AND x.project_id = s.project_id AND x.kind = 'cash_gbp' AND (x.prize_id = ?2 OR x.status NOT IN ('expired', 'revoked')))`,
    ).bind(a.jam_id, a.prize_id).all<{ project_id: string; owner_id: string; rank: number | null; track_ranks_json: string; title: string }>(),
    env.DB.prepare('SELECT user_id, is_independent FROM jam_judges WHERE jam_id = ?').bind(a.jam_id).all<{ user_id: string; is_independent: number }>(),
    env.DB.prepare('SELECT project_id, judge_id, criterion FROM jam_jury_scores WHERE jam_id = ?').bind(a.jam_id).all<{ project_id: string; judge_id: string; criterion: string }>(),
    env.DB.prepare('SELECT project_id, judge_id FROM jam_jury_rankings WHERE jam_id = ?').bind(a.jam_id).all<{ project_id: string; judge_id: string }>(),
  ]);
  const full = juryCoverage(judges.results, scores.results, rankings.results, parseJson<string[]>(jam.criteria, []));
  return snap.results
    .map((s) => ({ project_id: s.project_id, user_id: s.owner_id, title: s.title, rank: Number(track === 'overall' ? s.rank : parseJson<Record<string, number>>(s.track_ranks_json, {})[track]) || 0 }))
    .filter((c) => c.rank > a.rank! && (full.get(c.project_id)?.judges || 0) >= CASH_MIN_FULL_JUDGES && (full.get(c.project_id)?.independent || 0) >= 1)
    .sort((x, y) => x.rank - y.rank);
}

/** Passes a lapsed or revoked cash prize to the next ranked entry (or the named one of runnersUp). Once per prize. */
export async function passPrizeOn(env: Env, awardId: string, projectId: string | null, at = now()): Promise<{ award_id: string; project_id: string; user_id: string }> {
  const a = await env.DB.prepare('SELECT * FROM jam_awards WHERE id = ?').bind(awardId).first<JamAwardRow>();
  if (!a || a.kind !== 'cash_gbp') throw notFound('Prize not found.');
  if (a.status !== 'expired' && a.status !== 'revoked') throw new AppError(409, 'Only a prize that lapsed or was revoked can go to another entry.', 'award_not_passable');
  if (await livePayment(env, a.id)) throw new AppError(409, 'Money was sent for this prize. Record its return first.', 'prize_payment_exists');
  await refuseIfPassedOn(env, a.id);
  const s = await getSettings(env, true);
  if (!(await cashPrizesOpen(env, s))) throw forbidden('Cash prizes are currently disabled.');
  const list = await runnersUp(env, a.id), to = projectId ? list.find((c) => c.project_id === projectId) : list[0];
  if (!to) throw new AppError(409, 'No other ranked entry can take this prize.', 'no_runner_up');
  const id = 'jaw_' + rid(14), due = at + claimWindowMs(s);
  const r = await env.DB.prepare(
    `INSERT OR IGNORE INTO jam_awards (id, jam_id, prize_id, project_id, user_id, recipient_role, rank, kind, amount_pence, hold_free_pence, config_json, status, claim_due_at, passed_from, created_at, updated_at)
     SELECT ?1, a.jam_id, a.prize_id, ?2, ?3, 'creator', ?4, a.kind, a.amount_pence, 0, a.config_json, 'awaiting_claim', ?5, a.id, ?6, ?6 FROM jam_awards a
     WHERE a.id = ?7 AND a.status IN ('expired', 'revoked') AND NOT EXISTS (SELECT 1 FROM jam_prize_payments y WHERE y.award_id = a.id AND y.status IN ('paying', 'paid'))`,
  )
    .bind(id, to.project_id, to.user_id, to.rank, due, at, a.id)
    .run();
  if (!r.meta.changes) throw new AppError(409, 'This prize has gone to the next ranked entry.', 'prize_passed_on');
  const jam = await env.DB.prepare('SELECT * FROM jams WHERE id = ?').bind(a.jam_id).first<JamRow>();
  const game = await env.DB.prepare('SELECT id, slug, title FROM projects WHERE id = ?').bind(to.project_id).first<{ id: string; slug: string; title: string }>();
  await notifyJamAwardEvent(env, { event: 'jam_prize_claim_ready', jam: jam!, userId: to.user_id, awardId: id, kind: 'cash_gbp', label: await prizeLabel(env, a.prize_id), rank: to.rank, amountPence: a.amount_pence, claimDueAt: due, game, at }).catch(() => 0);
  return { award_id: id, project_id: to.project_id, user_id: to.user_id };
}

// ---- 10. Player PlayClock Explorer / Connoisseur Badges (13+ Eligible) ----------------------------------------------

/**
 * Evaluates and awards official player badges driven by authoritative PlayClock verified play time (13+ eligible,
 * no creator license required).
 *   - Explorer mode (festivals): count distinct jam entries played >= min_seconds_per_game (default 180s)
 *   - Connoisseur / Critic mode (jams): count distinct jam entries voted on AND played >= min_seconds_per_game (default 120s)
 */
export async function evaluatePlayerPlayClockBadges(
  env: Env,
  jamId: string,
  userId: string,
  at = now(),
): Promise<{ awarded: string[]; qualifyingGames: number; qualifyingVotes: number }> {
  const user = await env.DB.prepare("SELECT id FROM users WHERE id = ? AND status = 'active'").bind(userId).first();
  if (!user) return { awarded: [], qualifyingGames: 0, qualifyingVotes: 0 };

  const jam = await env.DB.prepare('SELECT * FROM jams WHERE id = ?').bind(jamId).first<JamRow>();
  if (!jam || jam.status !== 'active' || !jam.featured) return { awarded: [], qualifyingGames: 0, qualifyingVotes: 0 };

  const prizes = (
    await env.DB.prepare("SELECT * FROM jam_prizes WHERE jam_id = ? AND recipient_role = 'player' AND kind = 'badge' ORDER BY rank_from ASC")
      .bind(jamId)
      .all<JamPrizeRow>()
  ).results;
  if (!prizes.length) return { awarded: [], qualifyingGames: 0, qualifyingVotes: 0 };

  const entryIds = (
    await env.DB.prepare('SELECT project_id FROM jam_entries WHERE jam_id = ? AND disqualified_at IS NULL')
      .bind(jamId)
      .all<{ project_id: string }>()
  ).results.map((r) => r.project_id);
  if (!entryIds.length) return { awarded: [], qualifyingGames: 0, qualifyingVotes: 0 };

  const playRows = await queryInChunks<{ project_id: string; started_at: number; seen_at: number | null; gap_ms: number }>(
    env.DB,
    entryIds,
    (ph, chunk) => ({
      sql: `SELECT project_id, started_at, seen_at, gap_ms FROM plays WHERE user_id = ? AND env = 'live' AND project_id IN (${ph})`,
      args: [userId, ...chunk],
    }),
  );
  const byProj = new Map<string, { started_at: number; seen_at: number | null; gap_ms: number }[]>();
  for (const r of playRows) {
    const arr = byProj.get(r.project_id) || [];
    arr.push(r);
    byProj.set(r.project_id, arr);
  }
  const verifiedByProj = new Map<string, number>();
  for (const [pid, rows] of byProj) verifiedByProj.set(pid, verifiedSeconds(rows));

  const votedProjIds = new Set(
    (
      await env.DB.prepare('SELECT DISTINCT project_id FROM jam_votes WHERE jam_id = ? AND voter_id = ?')
        .bind(jamId, userId)
        .all<{ project_id: string }>()
    ).results.map((r) => r.project_id),
  );

  const awarded: string[] = [];
  let maxQualifyingGames = 0;
  let maxQualifyingVotes = 0;

  for (const prize of prizes) {
    const cfg = parseJson<Record<string, unknown>>(prize.config_json, {});
    const mode = String(cfg.mode || (jam.kind === 'festival' ? 'explorer' : 'connoisseur'));
    const minSec = Math.max(1, Math.round(Number(cfg.min_seconds_per_game ?? (mode === 'explorer' ? 180 : 120))));
    const minCount = Math.max(1, Math.round(Number(cfg.min_games ?? cfg.min_votes ?? 3)));

    let count = 0;
    if (mode === 'connoisseur') {
      for (const pid of votedProjIds) {
        if ((verifiedByProj.get(pid) || 0) >= minSec) count++;
      }
      if (count > maxQualifyingVotes) maxQualifyingVotes = count;
    } else {
      for (const sec of verifiedByProj.values()) {
        if (sec >= minSec) count++;
      }
      if (count > maxQualifyingGames) maxQualifyingGames = count;
    }

    if (count >= minCount) {
      const id = 'jaw_' + rid(14);
      const r = await env.DB.prepare(
        `INSERT OR IGNORE INTO jam_awards
           (id, jam_id, prize_id, project_id, user_id, recipient_role, rank, kind, amount_pence, hold_free_pence,
            config_json, status, fulfilled_at, evidence_json, created_at, updated_at)
         VALUES (?, ?, ?, NULL, ?, 'player', NULL, 'badge', 0, 0, ?, 'fulfilled', ?, ?, ?, ?)`,
      )
        .bind(id, jamId, prize.id, userId, prize.config_json, at, JSON.stringify({ mode, min_sec: minSec, count }), at, at)
        .run();
      if (r.meta.changes) {
        awarded.push(id);
        await notifyJamAwardEvent(env, {
          event: 'jam_award_won',
          jam,
          userId,
          awardId: id,
          kind: 'badge',
          label: labelSummary(prize.label_i18n),
          rank: null,
          amountPence: 0,
          game: null,
          at,
        }).catch(() => 0);
      }
    }
  }

  return { awarded, qualifyingGames: maxQualifyingGames, qualifyingVotes: maxQualifyingVotes };
}

// ---- 11. Takedown Hooks: Hold, Guarded Clawback, and Reinstatement (§7.5) -------------------------------------------

/** A cash prize that was stopped (held or revoked) while its payment was on the way or already sent: an admin is told,
 *  because the site cannot take money back. */
async function tellIfPaid(env: Env, awardId: string): Promise<number> {
  const p = await livePayment(env, awardId);
  if (!p) return 0;
  const a = await env.DB.prepare('SELECT * FROM jam_awards WHERE id = ?').bind(awardId).first<JamAwardRow>();
  if (a) await alertPaidStopped(env, a, money(p.net_amount, p.currency));
  return p.status === 'paid' ? p.net_amount : 0;
}

/**
 * Takedown hook (investigation / pending review phase):
 *   - Revokes unfulfilled (`pending`, `awaiting_claim`, `checking`) awards immediately (zero money outflow).
 *   - Marks paid `cash_gbp` awards `held` and tells the admins: the money has left, so nothing in the creator's balance is
 *     touched for it.
 */
export async function holdProjectJamAwards(
  env: Env,
  projectId: string,
  at = now(),
): Promise<{ revokedPending: number; heldCash: number }> {
  const awards = (
    await env.DB.prepare(
      "SELECT * FROM jam_awards WHERE project_id = ? AND status IN ('pending', 'awaiting_claim', 'checking', 'fulfilled')",
    )
      .bind(projectId)
      .all<JamAwardRow>()
  ).results;

  let revokedPending = 0;
  let heldCash = 0;

  for (const award of awards) {
    if (award.status === 'pending' || award.status === 'awaiting_claim' || award.status === 'checking') {
      const r = await env.DB.prepare(
        "UPDATE jam_awards SET status = 'revoked', revoked_at = ?1, revoked_reason = 'takedown_hold', updated_at = ?1 WHERE id = ?2 AND status IN ('pending', 'awaiting_claim', 'checking')",
      )
        .bind(at, award.id)
        .run();
      if (r.meta.changes) {
        revokedPending++;
        if (award.kind === 'cash_gbp') await tellIfPaid(env, award.id);
      }
      continue;
    }

    if (award.status === 'fulfilled' && award.kind === 'cash_gbp') {
      const u = await env.DB.prepare("UPDATE jam_awards SET status = 'held', updated_at = ?1 WHERE id = ?2 AND status = 'fulfilled'").bind(at, award.id).run();
      if (u.meta.changes) {
        heldCash++;
        await tellIfPaid(env, award.id);
      }
    }
  }

  return { revokedPending, heldCash };
}

/**
 * Confirmed violation takedown clawback hook (Report §7.5):
 *   - Revokes all pending / awaiting_claim / checking awards.
 *   - Revokes all fulfilled non-cash promos, user_perks, spotlight featuring (respecting previous_featured), and prize
 *     licenses (via revokePrizeLicense, preserving paid licenses).
 *   - A cash prize that was already paid is revoked on record only and the admins are told to ask for it back: it was never
 *     in the creator's balance, so nothing is taken from their earnings.
 */
async function revokeOneAward(
  env: Env,
  award: JamAwardRow,
  cleanReason: string,
  at: number,
): Promise<{ revoked: boolean; paidOut: number; revokedLicense: boolean }> {
  // 1) Unfulfilled awards -> revoke immediately with zero money outflow
  if (award.status === 'pending' || award.status === 'awaiting_claim' || award.status === 'checking') {
    const r = await env.DB.prepare(
      "UPDATE jam_awards SET status = 'revoked', revoked_at = ?1, revoked_reason = ?2, hold_free_pence = 0, updated_at = ?1 WHERE id = ?3 AND status IN ('pending', 'awaiting_claim', 'checking')",
    )
      .bind(at, cleanReason, award.id)
      .run();
    return { revoked: !!r.meta.changes, paidOut: r.meta.changes && award.kind === 'cash_gbp' ? await tellIfPaid(env, award.id) : 0, revokedLicense: false };
  }

  // 2) Fulfilled or held cash_gbp award (NOT fallback_fulfilled): the payment record stays, for asking the money back
  if (award.kind === 'cash_gbp' && (award.status === 'fulfilled' || award.status === 'held')) {
    const r = await env.DB.prepare(
      "UPDATE jam_awards SET status = 'revoked', revoked_at = ?1, revoked_reason = ?2, updated_at = ?1 WHERE id = ?3 AND status IN ('fulfilled', 'held')",
    )
      .bind(at, cleanReason, award.id)
      .run();
    return { revoked: !!r.meta.changes, paidOut: r.meta.changes ? await tellIfPaid(env, award.id) : 0, revokedLicense: false };
  }

  // 3) Fulfilled/held non-cash or fallback_fulfilled awards -> revoke ONLY this award's promos, perks, and prize license
  const spotlights = (
    await env.DB.prepare(
      "SELECT id, project_id, previous_featured FROM project_promos WHERE award_id = ? AND kind = 'spotlight' AND revoked_at IS NULL",
    )
      .bind(award.id)
      .all<{ id: string; project_id: string; previous_featured: number }>()
  ).results;

  const [, , cas] = await env.DB.batch([
    env.DB.prepare("UPDATE project_promos SET status = 'revoked', revoked_at = ?1 WHERE award_id = ?2 AND revoked_at IS NULL").bind(at, award.id),
    env.DB.prepare('UPDATE user_perks SET revoked_at = ?1 WHERE award_id = ?2 AND revoked_at IS NULL').bind(at, award.id),
    env.DB.prepare(
      "UPDATE jam_awards SET status = 'revoked', revoked_at = ?1, revoked_reason = ?2, hold_free_pence = 0, updated_at = ?1 WHERE id = ?3 AND status IN ('fulfilled', 'fallback_fulfilled', 'held')",
    ).bind(at, cleanReason, award.id),
  ]);

  for (const sp of spotlights) {
    if (sp.previous_featured === 0) {
      await restoreFeaturedIfNoActiveSpotlight(env, sp.project_id, at);
    }
  }

  // Revoke any prize license granted by this specific award (direct or via fallback package)
  const revLic = await revokePrizeLicense(env, { userId: award.user_id, awardId: award.id, now: at });
  return { revoked: !!cas.meta.changes, paidOut: 0, revokedLicense: revLic.revoked };
}

export async function clawbackProjectJamAwards(
  env: Env,
  projectId: string,
  reason: string,
  at = now(),
): Promise<{ revokedCount: number; paidOut: number; revokedLicenses: number }> {
  const awards = (
    await env.DB.prepare(
      "SELECT * FROM jam_awards WHERE project_id = ? AND status IN ('pending', 'awaiting_claim', 'checking', 'held', 'fulfilled', 'fallback_fulfilled')",
    )
      .bind(projectId)
      .all<JamAwardRow>()
  ).results;

  const cleanReason = String(reason || 'violation_takedown').slice(0, 300);
  let revokedCount = 0;
  let paidOut = 0;
  let revokedLicenses = 0;

  for (const award of awards) {
    const r = await revokeOneAward(env, award, cleanReason, at);
    if (r.revoked) revokedCount++;
    paidOut += r.paidOut;
    if (r.revokedLicense) revokedLicenses++;
  }

  return { revokedCount, paidOut, revokedLicenses };
}

/**
 * Admin single-award hold: strictly scoped to one `awardId` (never mutates sibling awards on the same project,
 * and never revokes pending/awaiting_claim/checking awards — transitions them cleanly to 'held').
 */
export async function holdSingleJamAward(
  env: Env,
  awardId: string,
  _reason = '',
  at = now(),
): Promise<{ held: boolean; status: AwardStatus }> {
  const award = await env.DB.prepare('SELECT * FROM jam_awards WHERE id = ?').bind(awardId).first<JamAwardRow>();
  if (!award) throw notFound('Award not found.');
  if (!['pending', 'awaiting_claim', 'checking', 'fulfilled'].includes(award.status)) {
    return { held: false, status: award.status };
  }

  if (award.status === 'fulfilled' && award.kind === 'cash_gbp') {
    const u = await env.DB.prepare("UPDATE jam_awards SET status = 'held', updated_at = ?1 WHERE id = ?2 AND status = 'fulfilled'").bind(at, award.id).run();
    if (u.meta.changes) await tellIfPaid(env, award.id);
    return { held: !!u.meta.changes, status: u.meta.changes ? 'held' : award.status };
  }

  if (award.status === 'fulfilled') {
    // A fulfilled non-cash award: what it granted (promos, spotlight featuring, perks, a prize license) is suspended
    // while it is held, and reinstateJamAward puts back exactly what was suspended here.
    const promos = (
      await env.DB.prepare('SELECT id, status FROM project_promos WHERE award_id = ? AND revoked_at IS NULL')
        .bind(award.id)
        .all<{ id: string; status: string }>()
    ).results;
    const spotlights = (
      await env.DB.prepare(
        "SELECT project_id, previous_featured FROM project_promos WHERE award_id = ? AND kind = 'spotlight' AND revoked_at IS NULL",
      )
        .bind(award.id)
        .all<{ project_id: string; previous_featured: number }>()
    ).results;
    const ev = parseJson<Record<string, unknown>>(award.evidence_json, {});
    const suspended = { at, promos };
    const [u] = await env.DB.batch([
      env.DB.prepare(
        "UPDATE jam_awards SET status = 'held', evidence_json = ?1, updated_at = ?2 WHERE id = ?3 AND status = 'fulfilled'",
      ).bind(JSON.stringify({ ...ev, hold_suspended: suspended }), at, award.id),
      env.DB.prepare(
        "UPDATE project_promos SET status = 'revoked', revoked_at = ?1 WHERE award_id = ?2 AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM jam_awards WHERE id = ?2 AND status = 'held' AND updated_at = ?1)",
      ).bind(at, award.id),
      env.DB.prepare(
        "UPDATE user_perks SET revoked_at = ?1 WHERE award_id = ?2 AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM jam_awards WHERE id = ?2 AND status = 'held' AND updated_at = ?1)",
      ).bind(at, award.id),
    ]);
    if (!u.meta.changes) return { held: false, status: award.status };
    for (const sp of spotlights) {
      if (sp.previous_featured === 0) await restoreFeaturedIfNoActiveSpotlight(env, sp.project_id, at);
    }
    await revokePrizeLicense(env, { userId: award.user_id, awardId: award.id, now: at });
    return { held: true, status: 'held' };
  }

  const r = await env.DB.prepare(
    "UPDATE jam_awards SET status = 'held', updated_at = ?1 WHERE id = ?2 AND status IN ('pending', 'awaiting_claim', 'checking')",
  )
    .bind(at, award.id)
    .run();
  if (r.meta.changes && award.kind === 'cash_gbp') await tellIfPaid(env, award.id);
  return { held: !!r.meta.changes, status: r.meta.changes ? 'held' : award.status };
}

/**
 * Admin single-award revocation/clawback: strictly scoped to one `awardId` (never mutates sibling awards on the same project).
 */
export async function revokeSingleJamAward(
  env: Env,
  awardId: string,
  reason: string,
  at = now(),
): Promise<{ revokedCount: number; paidOut: number; revokedLicenses: number }> {
  const award = await env.DB.prepare('SELECT * FROM jam_awards WHERE id = ?').bind(awardId).first<JamAwardRow>();
  if (!award) throw notFound('Award not found.');
  if (!['pending', 'awaiting_claim', 'checking', 'held', 'fulfilled', 'fallback_fulfilled'].includes(award.status)) {
    return { revokedCount: 0, paidOut: 0, revokedLicenses: 0 };
  }
  const cleanReason = String(reason || 'admin_revoked').trim().slice(0, 300) || 'admin_revoked';
  const r = await revokeOneAward(env, award, cleanReason, at);
  return {
    revokedCount: r.revoked ? 1 : 0,
    paidOut: r.paidOut,
    revokedLicenses: r.revokedLicense ? 1 : 0,
  };
}

/**
 * Reinstates an erroneously held or revoked award (Report §7.5 #3):
 *   - A cash prize that was paid (and not returned) -> 'fulfilled': it can never be paid a second time
 *   - One being paid, or claimed before it was held -> 'checking'
 *   - Any other cash prize -> 'awaiting_claim' with a fresh claim window
 *   - A prize already passed to the next ranked entry stays with that entry
 *   - Held/revoked non-cash award -> restores to 'fulfilled' (if already fulfilled when held) or 'pending'
 */
export async function reinstateJamAward(
  env: Env,
  awardId: string,
  at = now(),
): Promise<{ reinstated: boolean; status: AwardStatus }> {
  const award = await env.DB.prepare('SELECT * FROM jam_awards WHERE id = ?').bind(awardId).first<JamAwardRow>();
  if (!award) throw notFound('Award not found.');
  if (award.status !== 'held' && award.status !== 'revoked') {
    throw new AppError(409, `Award is in status '${award.status}' and does not need reinstatement.`, 'not_revoked');
  }

  if (award.kind === 'cash_gbp') {
    await refuseIfPassedOn(env, award.id);
    const live = await livePayment(env, award.id);
    const target: AwardStatus = live?.status === 'paid' ? 'fulfilled' : live || (award.status === 'held' && award.claimed_at) ? 'checking' : 'awaiting_claim';
    const due = target === 'awaiting_claim' ? Math.max(award.claim_due_at ?? 0, at + claimWindowMs(await getSettings(env))) : award.claim_due_at;
    const u = await env.DB.prepare(
      `UPDATE jam_awards SET status = ?1, claim_due_at = ?2, revoked_at = NULL, revoked_reason = NULL, check_reason = NULL, pay_ready_at = NULL, updated_at = ?3
       WHERE id = ?4 AND status = ?5 AND NOT EXISTS (SELECT 1 FROM jam_awards n WHERE n.passed_from = ?4)`,
    )
      .bind(target, due, at, award.id, award.status)
      .run();
    return { reinstated: !!u.meta.changes, status: u.meta.changes ? target : award.status };
  }

  if (award.status === 'held') {
    const targetStatus: AwardStatus = award.fulfilled_at ? 'fulfilled' : 'pending';
    const ev = parseJson<Record<string, unknown>>(award.evidence_json, {});
    const suspended = ev.hold_suspended as { at?: number; promos?: { id: string; status: string }[] } | undefined;
    const { hold_suspended: _drop, ...rest } = ev;
    const u = await env.DB.prepare(
      "UPDATE jam_awards SET status = ?1, evidence_json = ?2, updated_at = ?3 WHERE id = ?4 AND status = 'held'",
    )
      .bind(targetStatus, JSON.stringify(rest), at, award.id)
      .run();
    if (u.meta.changes && targetStatus === 'fulfilled' && suspended && typeof suspended.at === 'number') {
      // Put back exactly what the hold suspended (rows marked with the hold's own time); a slot taken meanwhile by
      // another commercial promo on the same game is left as it is (UPDATE OR IGNORE).
      const heldAt = suspended.at;
      const stmts = (suspended.promos || []).map((p) =>
        env.DB.prepare('UPDATE OR IGNORE project_promos SET status = ?1, revoked_at = NULL WHERE id = ?2 AND award_id = ?3 AND revoked_at = ?4').bind(
          p.status,
          p.id,
          award.id,
          heldAt,
        ),
      );
      stmts.push(env.DB.prepare('UPDATE OR IGNORE user_perks SET revoked_at = NULL WHERE award_id = ?1 AND revoked_at = ?2').bind(award.id, heldAt));
      await env.DB.batch(stmts);
      await env.DB.prepare(
        `UPDATE projects SET featured = 1
         WHERE status = 'live' AND shelf = 'main' AND id IN (
           SELECT project_id FROM project_promos
           WHERE award_id = ?1 AND kind = 'spotlight' AND status = 'active' AND revoked_at IS NULL AND starts_at <= ?2 AND ends_at > ?2
         )`,
      )
        .bind(award.id, at)
        .run();
      await restorePrizeLicense(env, { userId: award.user_id, awardId: award.id, now: at });
    }
    return { reinstated: !!u.meta.changes, status: targetStatus };
  }

  // Non-cash revoked award -> restore to 'pending' so runJamAwardsTick re-grants cleanly
  const u = await env.DB.prepare(
    "UPDATE jam_awards SET status = 'pending', revoked_at = NULL, revoked_reason = NULL, fulfilled_at = NULL, updated_at = ?1 WHERE id = ?2 AND status = 'revoked'",
  )
    .bind(at, award.id)
    .run();
  return { reinstated: !!u.meta.changes, status: 'pending' };
}

/**
 * A takedown was wrong and is undone (src/takedown.ts undoTakedown): every award of the game that it revoked or held
 * comes back as reinstateJamAward does it. Those are the ones marked with the takedown's own time, and the ones the
 * awards job revoked since because the game was taken down. A prize passed on to the next entry meanwhile stays there.
 * Returns how many came back.
 */
export async function reinstateTakedownAwards(env: Env, projectId: string, takedownAt: number, at = now()): Promise<number> {
  const rows = (
    await env.DB.prepare(
      `SELECT id FROM jam_awards WHERE project_id = ?1 AND (
         (status = 'revoked' AND (revoked_at = ?2 OR (revoked_reason = 'project_takedown' AND revoked_at >= ?2)))
         OR (status = 'held' AND kind = 'cash_gbp' AND updated_at = ?2))
         AND NOT EXISTS (SELECT 1 FROM jam_awards n WHERE n.passed_from = jam_awards.id)`,
    )
      .bind(projectId, takedownAt)
      .all<{ id: string }>()
  ).results;
  let n = 0;
  for (const a of rows) if ((await reinstateJamAward(env, a.id, at)).reinstated) n++;
  return n;
}

// ---- 12. Three-Channel Notification Fan-Out (Zero Vendor Names!) ----------------------------------------------------

interface AwardNoticeInput {
  event: 'jam_award_won' | 'jam_prize_claim_ready' | 'jam_prize_paid';
  jam: JamRow;
  userId: string;
  awardId: string;
  kind: PrizeKind;
  label: string;
  rank: number | null;
  amountPence: number;
  claimDueAt?: number | null;
  /** a second or third notice about the same prize: which one (part of its dedupe key), and whether the claim was started */
  reminder?: { stage: string; started: boolean };
  /** jam_prize_paid: what was sent */
  payment?: { id: string; net: string; withheld: string | null; sent: string; ref: string; day: string };
  game?: { id: string; slug: string; title: string } | null;
  redeemKey?: string | null;
  keyGameTitle?: string | null;
  fallback?: boolean;
  at: number;
}

async function insertBellDeduped(
  env: Env,
  userId: string,
  kind: string,
  actorId: string,
  data: Record<string, unknown>,
  dedupeKey: string,
  at: number,
): Promise<boolean> {
  const payload = JSON.stringify({ ...data, dedupe_key: dedupeKey });
  const r = await env.DB.prepare(
    `INSERT INTO notifications (user_id, kind, actor_id, data, created_at)
     SELECT ?1, ?2, ?3, ?4, ?5
     WHERE NOT EXISTS (
       SELECT 1 FROM notifications WHERE user_id = ?1 AND kind = ?2 AND json_extract(data, '$.dedupe_key') = ?6
     )`,
  )
    .bind(userId, kind, actorId, payload, at, dedupeKey)
    .run();
  return !!r.meta.changes;
}

const PUSH_OUTBOX_CHUNK = 100;
const PUSH_OUTBOX_AUDIENCE_MAX = 20_000;

/** Enqueues push fan-out directly into push_outbox (<= 100 user IDs/row, matching src/social.ts without importing cloudflare:workers). */
async function enqueueJamPushOutbox(
  env: Env,
  opts: { kind: string; projectId: string; payload: Record<string, unknown>; userIds: readonly string[]; nowMs?: number },
): Promise<number> {
  if (!env.DB) return 0;
  const unique = [...new Set(opts.userIds.filter((id) => typeof id === 'string' && id.length > 0))].slice(0, PUSH_OUTBOX_AUDIENCE_MAX);
  if (!unique.length) return 0;
  const t = opts.nowMs ?? now();
  const payloadJson = JSON.stringify(opts.payload);
  const stmts: D1PreparedStatement[] = [];
  for (let i = 0; i < unique.length; i += PUSH_OUTBOX_CHUNK) {
    const chunk = unique.slice(i, i + PUSH_OUTBOX_CHUNK);
    stmts.push(
      env.DB.prepare(
        "INSERT INTO push_outbox (id, kind, project_id, payload_json, user_ids_json, status, attempts, next_at, created_at) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?)",
      ).bind('po_' + rid(16), opts.kind, opts.projectId, payloadJson, JSON.stringify(chunk), t, t),
    );
  }
  await batchInChunks(env.DB, stmts, D1_BATCH_CHUNK);
  return stmts.length;
}

/** Three-channel fan-out when results freeze: in-app bell + push_outbox + priority-1 email_outbox (zero vendor names). */
export async function notifyJamResultsFrozen(env: Env, jam: JamRow, userIds: readonly string[], at = now()): Promise<number> {
  const unique = [...new Set(userIds.filter(Boolean))];
  if (!unique.length) return 0;

  const brand = (await getSettings(env).catch(() => null))?.brand_name || 'HearthCade';
  const playOrigin = originOf(env);
  const jamUrl = `${playOrigin}/jams/${encodeURIComponent(jam.slug)}`;
  const actorId = jam.host_id || 'platform';

  const users = await queryInChunks<{ id: string; email: string | null; name: string | null }>(env.DB, unique, (ph, chunk) => ({
    sql: `SELECT id, email, name FROM users WHERE status = 'active' AND id IN (${ph})`,
    args: chunk,
  }));

  let told = 0;
  const pushRecipients: string[] = [];

  for (const u of users) {
    const dedupe = `jam_frozen:${jam.id}:${u.id}`;
    await insertBellDeduped(
      env,
      u.id,
      'jam_results_frozen',
      actorId,
      { jam: jam.slug, jam_id: jam.id, jam_title: jam.title },
      dedupe,
      at,
    );
    pushRecipients.push(u.id);
    if (u.email && !u.email.endsWith('.invalid')) {
      const subject = `${brand}: Final results are out for ${jam.title}`;
      const lines = [
        `The verified final results for ${jam.title} are now published.`,
        `Open the event page to view the full standings and any awards earned.`,
      ];
      const text = [`Hi ${u.name || ''},`, ...lines, `View results: ${jamUrl}`, `— ${brand}`].join('\n\n');
      const html = `<p>Hi ${escHtml(u.name || '')},</p>${lines.map((l) => `<p>${escHtml(l)}</p>`).join('')}<p><a href="${escHtml(jamUrl)}">View results</a></p><p>— ${escHtml(brand)}</p>`;
      await enqueueMail(env, {
        kind: 'jam_results_frozen',
        to: u.email,
        subject,
        text,
        html,
        priority: 1,
        dedupeKey: dedupe,
      });
    }
    told++;
  }

  if (pushRecipients.length) {
    await enqueueJamPushOutbox(env, {
      kind: 'jam_results_frozen',
      projectId: jam.id,
      payload: {
        kind: 'jam_results_frozen',
        jam: { id: jam.id, slug: jam.slug, title: jam.title },
        jam_slug: jam.slug,
        jam_title: jam.title,
        url: `/jams/${encodeURIComponent(jam.slug)}`,
      },
      userIds: pushRecipients,
      nowMs: at,
    });
  }

  return told;
}

/** Three-channel fan-out for an individual award won or ready to claim (strictly zero vendor names). */
export async function notifyJamAwardEvent(env: Env, input: AwardNoticeInput): Promise<void> {
  const brand = (await getSettings(env).catch(() => null))?.brand_name || 'HearthCade';
  const playOrigin = originOf(env);
  const creatorOrigin = creatorOriginOf(env);
  const actorId = input.jam.host_id || 'platform';
  const dedupe = `jam_award:${input.awardId}:${input.event}${input.reminder ? `:${input.reminder.stage}` : ''}${input.payment ? `:${input.payment.id}` : ''}`;

  const u = await env.DB.prepare("SELECT id, email, name FROM users WHERE id = ? AND status = 'active'")
    .bind(input.userId)
    .first<{ id: string; email: string | null; name: string | null }>();
  if (!u) return;

  const isClaim = input.event === 'jam_prize_claim_ready';
  const targetUrl = isClaim || input.kind === 'cash_gbp'
    ? `${creatorOrigin}/console/earnings`
    : `${playOrigin}/jams/${encodeURIComponent(input.jam.slug)}`;
  const relUrl = isClaim || input.kind === 'cash_gbp'
    ? '/console/earnings'
    : `/jams/${encodeURIComponent(input.jam.slug)}`;

  await insertBellDeduped(
    env,
    u.id,
    input.event,
    actorId,
    {
      jam: input.jam.slug,
      jam_id: input.jam.id,
      jam_title: input.jam.title,
      award_id: input.awardId,
      award_kind: input.kind,
      label: input.label,
      rank: input.rank,
      amount_pence: input.amountPence,
      ...(input.game ? { project: input.game.id, game_slug: input.game.slug, game_title: input.game.title } : {}),
    },
    dedupe,
    input.at,
  );

  await enqueueJamPushOutbox(env, {
    kind: input.event,
    projectId: input.game?.id || input.jam.id,
    payload: {
      kind: input.event,
      jam: { id: input.jam.id, slug: input.jam.slug, title: input.jam.title },
      jam_slug: input.jam.slug,
      jam_title: input.jam.title,
      ...(input.game ? { game: { id: input.game.id, slug: input.game.slug, title: input.game.title } } : {}),
      award: { id: input.awardId, kind: input.kind, rank: input.rank, amount_pence: input.amountPence, label: input.label },
      award_id: input.awardId,
      rank: input.rank,
      amount_pence: input.amountPence,
      label: input.label,
      url: relUrl,
    },
    userIds: [u.id],
    nowMs: input.at,
  });

  if (u.email && !u.email.endsWith('.invalid')) {
    const rankStr = input.rank != null ? ` (Rank #${input.rank})` : '';
    const gameStr = input.game ? ` for ${input.game.title}` : '';
    let subject: string;
    let lines: string[];
    let ctaLabel: string;

    if (isClaim) {
      const dueStr = input.claimDueAt ? new Date(input.claimDueAt).toISOString().slice(0, 10) : 'the date on your Earnings page';
      if (input.reminder) {
        subject = `${brand}: Your ${gbp(input.amountPence)} prize from ${input.jam.title} is waiting for you`;
        lines = [
          input.reminder.started
            ? `You have started claiming your ${gbp(input.amountPence)} prize${gameStr}. Something is still needed from you before we can send it.`
            : `Your ${gbp(input.amountPence)} prize${gameStr} has not been claimed yet.`,
          `You can finish on your Earnings page until ${dueStr} (UTC). After that the prize may go to the next ranked entry.`,
        ];
      } else {
        subject = `${brand}: Claim your ${gbp(input.amountPence)} official award from ${input.jam.title}`;
        lines = [
          `Congratulations! Your entry${gameStr} earned ${input.label}${rankStr} in ${input.jam.title}.`,
          `To receive ${gbp(input.amountPence)}, claim it on your Earnings page and complete the identity check, tax form and payout account there by ${dueStr} (UTC). You must be 18 or older and live in a country we can pay.`,
          'We send the prize straight to your own account. It is separate from your earnings, so there is nothing to withdraw, and you never need a creator license for it.',
          'If we cannot pay your country yet, you can choose a non-cash reward package on the same page.',
        ];
      }
      ctaLabel = 'Open your Earnings page';
    } else if (input.redeemKey) {
      subject = `${brand}: You won a game key in ${input.jam.title}`;
      lines = [
        `Congratulations! You earned ${input.label} in ${input.jam.title}.`,
        `Your single-use redeem key${input.keyGameTitle ? ` for ${input.keyGameTitle}` : ''}: ${input.redeemKey}`,
        `Sign in and open ${playOrigin}/redeem to add the game to your library at no cost.`,
      ];
      ctaLabel = 'View event page';
    } else if (input.fallback) {
      subject = `${brand}: Your reward package from ${input.jam.title} is ready`;
      lines = [
        `Congratulations! Your equivalent platform reward package${gameStr} from ${input.jam.title} has been applied to your account.`,
      ];
      ctaLabel = 'View details';
    } else if (input.payment) {
      subject = `${brand}: We sent your ${gbp(input.amountPence)} prize from ${input.jam.title}`;
      lines = [
        `We sent your prize${gameStr} from ${input.jam.title} to your own account on ${input.payment.day}: ${input.payment.sent}.`,
        ...(input.payment.withheld ? [`Your prize was ${gbp(input.amountPence)}. We kept back ${input.payment.withheld} for tax, as the law requires, which leaves ${input.payment.net}.`] : []),
        `Transaction: ${input.payment.ref}. Banks can take a few working days to show it. You can open a record of the payment on your Earnings page.`,
      ];
      ctaLabel = 'Open your Earnings page';
    } else {
      subject = `${brand}: You earned ${input.label} in ${input.jam.title}`;
      lines = [
        `Congratulations! Your entry${gameStr} received ${input.label}${rankStr} in ${input.jam.title}.`,
        'Your award has been applied automatically to your account.',
      ];
      ctaLabel = 'View event page';
    }

    const text = [`Hi ${u.name || ''},`, ...lines, `${ctaLabel}: ${targetUrl}`, `— ${brand}`].join('\n\n');
    const html = `<p>Hi ${escHtml(u.name || '')},</p>${lines.map((l) => `<p>${escHtml(l)}</p>`).join('')}<p><a href="${escHtml(targetUrl)}">${escHtml(ctaLabel)}</a></p><p>— ${escHtml(brand)}</p>`;

    await enqueueMail(env, {
      kind: input.event,
      to: u.email,
      subject,
      text,
      html,
      priority: 1,
      dedupeKey: dedupe,
    });
  }
}
