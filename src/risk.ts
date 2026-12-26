// Creator risk model v1.0 (docs/risk-model.md; design: HearthCade_Creator_Risk_Model_v1.0.md). Evidence tiers and
// corroboration, not a score. Each signal has a strength (weak, strong, conclusive) and a family: behaviour families say
// something bad happened on the creator's listing (FRAUD, SHAPE, ABUSE, MOVE), attribution families say the creator is
// behind it (LINK, ACCOUNT), and CONTENT stands apart. A level follows from which kinds of evidence agree (levelFor):
// automatic restriction needs both kinds, because behaviour alone is exactly what a victim of someone else's fraud shows.
//
// What a level does: the creator's money is on their own selling account, so nothing is ever held here. At L3 their new
// sales stop until a person has looked (src/earnings.ts sellerBlock); below that a case is only a task for the admins.
//
// The decision is made by pure functions (signalsFor, levelFor, riskIndex, trustTier) over facts loaded by loadFacts.
// evaluateCreator stores signal episodes with the sales they name, and keeps the creator's case. Evaluations run one
// creator at a time from a queue (risk_jobs), drained by the scheduled job under a lease: the engine calls no provider, it
// reads what the webhooks and the charge reader stored.
import type { Env } from './env';
import type { Settings } from './settings';
import { now } from './util';
import { AppError } from './env';
import type { Item } from './earnings';
import { SANCTIONED, prohibitedPlace } from './regions';
import { withLease } from './locks';
import { moneyAlertMail, riskCreatorMail } from './mail';
import { triageRiskCasesAndAppeals } from './ai-triage';

export function triageRiskQueue(env: Env, limit = 10) {
  return triageRiskCasesAndAppeals(env, limit);
}

export type Family = 'FRAUD' | 'SHAPE' | 'ABUSE' | 'MOVE' | 'LINK' | 'ACCOUNT' | 'CONTENT';
export type Strength = 'weak' | 'strong' | 'conclusive';
export type Mode = 'off' | 'shadow' | 'flag';
export interface SaleRef { item: Item; id: string }
export interface Signal { code: SignalCode; family: Family; strength: Strength; redline: boolean; sales: SaleRef[]; keys: string[]; evidence: Record<string, unknown> }

export const BEHAVIOUR: Family[] = ['FRAUD', 'SHAPE', 'ABUSE', 'MOVE'];
export const ATTRIBUTION: Family[] = ['LINK', 'ACCOUNT'];

/** Every signal the engine computes, with its family and strength (content_concealment is a reviewer's finding only). */
export const SIGNALS = {
  fraud_cluster: { family: 'FRAUD', strength: 'strong' },
  fraud_watch: { family: 'FRAUD', strength: 'weak' },
  repeat_cluster: { family: 'FRAUD', strength: 'strong' },
  radar_share: { family: 'FRAUD', strength: 'weak' },
  decline_storm: { family: 'SHAPE', strength: 'weak' },
  ghost_share: { family: 'SHAPE', strength: 'strong' },
  payer_concentration: { family: 'SHAPE', strength: 'weak' },
  subsidy_extraction: { family: 'ABUSE', strength: 'strong' },
  refund_cycling: { family: 'ABUSE', strength: 'weak' },
  linked_strong: { family: 'LINK', strength: 'strong' },
  linked_weak_cluster: { family: 'LINK', strength: 'weak' },
  own_payment_fraud: { family: 'ACCOUNT', strength: 'strong' },
  closed_relink_soft: { family: 'ACCOUNT', strength: 'strong' },
  linked_fraud: { family: 'LINK', strength: 'conclusive' },
  value_transfer: { family: 'MOVE', strength: 'strong', redline: true },
  mutual_purchases: { family: 'MOVE', strength: 'weak', redline: true },
  sanctioned_access: { family: 'ACCOUNT', strength: 'strong', redline: true },
  content_redline_live: { family: 'CONTENT', strength: 'strong', redline: true },
  content_redline_attempts: { family: 'CONTENT', strength: 'strong', redline: true },
  offplatform_payment: { family: 'CONTENT', strength: 'strong', redline: true },
} as const satisfies Record<string, { family: Family; strength: Strength; redline?: boolean }>;
export type SignalCode = keyof typeof SIGNALS;

/** Content check categories that are red lines (explicit sexual content, minors and other never-allowed content, real
 *  money: gambling, prizes, payments outside the checkout). A wrongly declared mature game is not one. */
export const REDLINE_CATEGORIES = new Set(['explicit', 'minors', 'dangerous', 'scam', 'deceptive', 'hate', 'money']);

const DAY = 86400000;
const RANK: Record<Strength, number> = { weak: 1, strong: 2, conclusive: 3 };

// ----- facts -------------------------------------------------------------------------------------------------------

export interface SaleFact {
  item: Item; id: string; project: string; recipient: string; payer: string; price: number; at: number;
  card: string | null; net: string | null; ua?: string | null; fraud: boolean; radar: string | null; refunded: boolean;
  disputed?: boolean; gifted?: boolean; counted?: number;
  flags: string[]; subsidy: number; payerAgeH: number | null; playS: number; payerOther: boolean; payerCreator: boolean;
}
export interface Facts {
  creator: string; at: number;
  /** the creator's paid sales of the last 180 days (refunded and disputed ones included) */
  sales: SaleFact[];
  /** card fingerprints the creator's own account has paid with */
  ownCards: string[];
  /** failed card payments on the creator's listings in the last 24 hours */
  failures: { payer: string; at: number }[];
  /** own purchases of the creator that drew a fraud report (180 days) */
  ownPaymentFraud: string[];
  /** creators closed for fraud whose account paid with one of the creator's cards */
  closedRelinkSoft: string[];
  /** what the creator paid each other creator for their items in 30 days, in US cents */
  paidTo: Record<string, number>;
  /** the country of their selling account, or the one they declared when they bought their license */
  country: string | null;
  sanctionedSignins: number;
  content: { id: number; project: string; kind: string; category: string; at: number }[];
  /** platform-wide share of ghost buyers among game sales decided this week (percent); null when unknown */
  platformGhostPercent: number | null;
  lifetime: { firstSale: number | null; sales: number; payers: number; fraud: number; ready: boolean; everRestricted: boolean };
  /** earlier episodes: their code, status, when decided, and the keys they covered */
  prior: { code: string; status: string; decidedAt: number | null; lastSeen: number; keys: string[] }[];
}
export interface Allow { payer: Set<string>; card: Set<string>; network: Set<string>; creator: Set<string>; game: Set<string>; signal: Set<string> }
export const emptyAllow = (): Allow => ({ payer: new Set(), card: new Set(), network: new Set(), creator: new Set(), game: new Set(), signal: new Set() });

export type RiskSettings = Pick<Settings, Extract<keyof Settings, `risk_${string}`>>;

// ----- pure decision -----------------------------------------------------------------------------------------------

const pct = (n: number, d: number) => (d > 0 ? (n * 100) / d : 0);
const refs = (list: SaleFact[]): SaleRef[] => [...new Map(list.map((s) => [s.id, { item: s.item, id: s.id }])).values()];
const ids = (list: SaleFact[]) => [...new Set(list.map((s) => s.id))].sort();
const distinct = <T>(list: (T | null | undefined)[]) => new Set(list.filter((x) => x != null && x !== '')).size;
function sig(code: SignalCode, sales: SaleFact[], evidence: Record<string, unknown>, keys?: string[]): Signal {
  const d = SIGNALS[code] as { family: Family; strength: Strength; redline?: boolean };
  return { code, family: d.family, strength: d.strength, redline: !!d.redline, sales: refs(sales), keys: keys ?? ids(sales), evidence };
}

/** Whether a sale's payer is strongly linked to the creator: they paid with a card the creator's account has paid with.
 *  Allow-listed payers and cards never link. */
export function strongLink(f: Facts, s: SaleFact, a: Allow): boolean {
  if (s.payer === f.creator || a.payer.has(s.payer)) return false;
  return !!s.card && f.ownCards.includes(s.card) && !a.card.has(s.card);
}

/** Weak links: a network the creator signed in from (90 days), a shared private email domain, or a network shared by
 *  three or more of the creator's payers. */
export function weakLink(f: Facts, s: SaleFact, a: Allow, crowded: Set<string>): boolean {
  if (s.payer === f.creator || a.payer.has(s.payer)) return false;
  if (s.net && a.network.has(s.net)) return false;
  return s.flags.includes('same_network') || s.flags.includes('same_domain') || (!!s.net && crowded.has(s.net));
}

/** A ghost buyer (game sales only, decided once the sale is > 7 days old): a brand-new, non-gift, non-refunded/disputed
 *  account that never played the game (counted = 0), and has no play or purchase anywhere else. */
export function isGhost(f: Facts, s: SaleFact, st: RiskSettings): boolean {
  return s.item === 'game' && !s.gifted && s.recipient === s.payer && !s.refunded && !s.disputed && !(s.counted && s.counted > 0)
    && s.at < f.at - 7 * DAY && s.at <= f.at - st.risk_ghost_play_days * DAY
    && s.payerAgeH != null && s.payerAgeH < st.risk_ghost_account_age_hours && s.playS <= 0 && !s.payerOther;
}

/** Networks with >= 3 distinct payers in 90 days AND either >= 3 distinct payers within a 7-day window or a shared UA/card fingerprint. */
function crowdedNets(sales: SaleFact[], at: number): Set<string> {
  const byNet = new Map<string, SaleFact[]>();
  for (const s of sales) if (s.at > at - 90 * DAY && s.net) {
    const l = byNet.get(s.net);
    if (l) l.push(s); else byNet.set(s.net, [s]);
  }
  const out = new Set<string>();
  for (const [net, list] of byNet) {
    if (new Set(list.map((x) => x.payer)).size < 3) continue;
    // condition 1: >= 3 distinct payers within any 7-day window
    const sorted = [...list].sort((a, b) => a.at - b.at);
    const counts = new Map<string, number>();
    let burst = false;
    for (let i = 0, j = 0; j < sorted.length; j++) {
      counts.set(sorted[j].payer, (counts.get(sorted[j].payer) || 0) + 1);
      while (sorted[j].at - sorted[i].at > 7 * DAY) {
        const p = sorted[i++].payer;
        const c = (counts.get(p) || 0) - 1;
        if (c <= 0) counts.delete(p); else counts.set(p, c);
      }
      if (counts.size >= 3) { burst = true; break; }
    }
    if (burst) { out.add(net); continue; }
    // condition 2: shared UA or card fingerprint across distinct payers on this network
    const byUa = new Map<string, Set<string>>(), byCard = new Map<string, Set<string>>();
    for (const s of list) {
      if (s.ua) byUa.set(s.ua, (byUa.get(s.ua) || new Set()).add(s.payer));
      if (s.card) byCard.set(s.card, (byCard.get(s.card) || new Set()).add(s.payer));
    }
    if ([...byUa.values()].some((p) => p.size >= 2) || [...byCard.values()].some((p) => p.size >= 2)) out.add(net);
  }
  return out;
}

/** The signals the facts show. Pure: same facts, settings and allow-list, same signals. */
export function signalsFor(f: Facts, st: RiskSettings, a: Allow = emptyAllow()): Signal[] {
  const out: Signal[] = [], t = f.at;
  const within = (days: number) => f.sales.filter((s) => s.at > t - days * DAY);
  const crowded = crowdedNets(f.sales, t);
  const strong = (s: SaleFact) => strongLink(f, s, a), weak = (s: SaleFact) => weakLink(f, s, a, crowded);
  const nonCrowdedWeak = (s: SaleFact) =>
    s.payer !== f.creator && !a.payer.has(s.payer) && !(s.net && a.network.has(s.net))
    && (s.flags.includes('same_network') || s.flags.includes('same_domain'));

  // FRAUD: fraud-confirmed sales (early fraud warning, fraudulent dispute, admin refund marked fraudulent), counted by
  // different cards and payers so one hostile buyer or one stolen card is never a cluster
  const win = within(st.risk_fraud_cluster_days), frauds = win.filter((s) => s.fraud);
  const fCards = distinct(frauds.map((s) => s.card)), fPayers = distinct(frauds.map((s) => s.payer)), share = pct(frauds.length, win.length);
  if (fCards >= st.risk_fraud_cluster_cards && fPayers >= st.risk_fraud_cluster_payers && share >= st.risk_fraud_cluster_percent) {
    const payers = new Set(frauds.map((s) => s.payer)), cards = new Set(frauds.map((s) => s.card).filter(Boolean));
    const implicated = f.sales.filter((s) => s.fraud && win.includes(s) || payers.has(s.payer) || (s.card && cards.has(s.card)));
    const ev = { fraud_sales: frauds.length, cards: fCards, payers: fPayers, sales: win.length, percent: Math.round(share * 10) / 10 };
    out.push(sig('fraud_cluster', implicated, ev, ids(frauds)));
    const earlier = f.prior.find((p) => p.code === 'fraud_cluster' && (p.status === 'cleared' || p.status === 'expired' || p.status === 'confirmed') && (p.decidedAt ?? p.lastSeen) > t - 180 * DAY && !ids(frauds).every((k) => p.keys.includes(k)));
    if (earlier) out.push(sig('repeat_cluster', implicated, { ...ev, earlier_decided: earlier.decidedAt ?? earlier.lastSeen }, ids(frauds)));
  } else if (fCards >= st.risk_fraud_watch_cards && share >= st.risk_fraud_watch_percent) {
    out.push(sig('fraud_watch', frauds, { fraud_sales: frauds.length, cards: fCards, sales: win.length, percent: Math.round(share * 10) / 10 }));
  }

  // FRAUD: a high share of sales the payment provider rated risky or whose buyer was testing cards (skipped when there is
  // neither a rating nor such a buyer at all)
  const m30 = within(30), rated = m30.filter((s) => s.radar && s.radar !== 'not_assessed' && s.radar !== 'unknown');
  const risky = m30.filter((s) => s.radar === 'elevated' || s.radar === 'highest' || s.radar === 'review' || s.flags.includes('card_testing'));
  if ((rated.length || risky.length) && m30.length >= st.risk_radar_share_min_sales && pct(risky.length, m30.length) >= st.risk_radar_share_percent)
    out.push(sig('radar_share', risky, { risky: risky.length, sales: m30.length }));

  // SHAPE: a burst of failed card payments on the creator's listings (card testing; the creator is normally the victim)
  const day = within(1);
  if (f.failures.length >= st.risk_decline_storm_failures && f.failures.length >= st.risk_decline_storm_ratio * day.length) {
    const payers = new Set(f.failures.map((x) => x.payer));
    out.push(sig('decline_storm', day.filter((s) => payers.has(s.payer)), { failures: f.failures.length, successes: day.length }, [String(Math.floor(t / DAY))]));
  }

  // SHAPE: most game sales from ghost buyers, while play tracking is healthy platform-wide
  const decided = m30.filter((s) => s.item === 'game' && !s.gifted && s.recipient === s.payer && !s.refunded && !s.disputed && s.at < t - 7 * DAY && s.at <= t - st.risk_ghost_play_days * DAY), ghosts = decided.filter((s) => isGhost(f, s, st));
  if (decided.length >= st.risk_ghost_min_sales && pct(ghosts.length, decided.length) >= st.risk_ghost_percent && f.platformGhostPercent != null && f.platformGhostPercent < st.risk_ghost_platform_guard_percent)
    out.push(sig('ghost_share', ghosts, { ghosts: ghosts.length, sales: decided.length, platform_percent: f.platformGhostPercent }));

  // SHAPE: one payer behind most of a week (by count or by value)
  const week = within(7);
  if (st.risk_one_buyer_percent > 0 && week.length >= Math.max(2, st.risk_one_buyer_min_sales)) {
    const total = week.reduce((n, s) => n + s.price, 0), groups = new Map<string, SaleFact[]>();
    for (const s of week) groups.set(s.payer, [...(groups.get(s.payer) || []), s]);
    const top = [...groups].filter(([p]) => !a.payer.has(p)).find(([, l]) => pct(l.length, week.length) >= st.risk_one_buyer_percent || pct(l.reduce((n, s) => n + s.price, 0), total) >= st.risk_one_buyer_percent);
    if (top) out.push(sig('payer_concentration', top[1], { sales: week.length, payer_sales: top[1].length }));
  }

  // ABUSE: platform-funded discounts used by buyers linked to the creator (excluding crowded-only) or ghost buyers. A buyer
  // who has not played 5 minutes yet, or who bought the discounted game as a gift, counts only when also linked to the
  // creator; neither counts alone (sanchai 2026-12-19: PR-1B's rule restored; review 2026-12-19 E2).
  const subsidised = m30.filter((s) => s.subsidy > 0 && (strong(s) || nonCrowdedWeak(s) || isGhost(f, s, st))), subsidy = subsidised.reduce((n, s) => n + s.subsidy, 0);
  if (subsidised.length && (subsidised.length >= st.risk_subsidy_min_sales || subsidy >= st.risk_subsidy_min_cents))
    out.push(sig('subsidy_extraction', subsidised, { sales: subsidised.length, subsidy_cents: subsidy }));

  // ABUSE: refunds by linked payers, or one payer buying and refunding again and again
  const refunds = m30.filter((s) => s.refunded), linkedRefunds = refunds.filter((s) => strong(s) || weak(s));
  const cyc = new Map<string, SaleFact[]>();
  for (const s of refunds) if (!a.payer.has(s.payer)) cyc.set(s.payer, [...(cyc.get(s.payer) || []), s]);
  const cycler = [...cyc.values()].find((l) => l.length >= st.risk_refund_cycle_count);
  if (linkedRefunds.length >= st.risk_refund_cycle_count || cycler)
    out.push(sig('refund_cycling', linkedRefunds.length >= st.risk_refund_cycle_count ? linkedRefunds : cycler!, { linked_refunds: linkedRefunds.length, one_payer: cycler?.length || 0 }));

  // LINK
  const strongSales = m30.filter(strong), strongValue = strongSales.reduce((n, s) => n + s.price, 0);
  if (strongSales.length && (strongSales.length >= st.risk_linked_strong_sales || strongValue >= st.risk_linked_strong_cents))
    out.push(sig('linked_strong', strongSales, { sales: strongSales.length, cents: strongValue }));
  const weakSales = m30.filter((s) => !strong(s) && weak(s));
  if (weakSales.length >= st.risk_linked_weak_sales && pct(weakSales.length, m30.length) >= st.risk_linked_weak_percent)
    out.push(sig('linked_weak_cluster', weakSales, { sales: weakSales.length, of: m30.length }));
  const linkedFrauds = frauds.filter(strong);
  if (linkedFrauds.length >= 2 && distinct(linkedFrauds.map((s) => s.card)) >= 2) {
    const payers = new Set(linkedFrauds.map((s) => s.payer));
    out.push(sig('linked_fraud', f.sales.filter((s) => payers.has(s.payer)), { fraud_sales: linkedFrauds.length }, ids(linkedFrauds)));
  }

  // ACCOUNT
  if (f.ownPaymentFraud.length) out.push(sig('own_payment_fraud', [], { payments: f.ownPaymentFraud.length }, [...f.ownPaymentFraud].sort()));
  if (f.closedRelinkSoft.length) out.push(sig('closed_relink_soft', [], { closed: f.closedRelinkSoft }, [...f.closedRelinkSoft].sort()));

  // MOVE (red line): value moved through high-value game sales to a few payers who never play. Build skills have no
  // game play time, so excluding them avoids falsely flagging legitimate skill sellers.
  const transferPool = m30.filter((s) => !s.refunded && s.item === 'game'), value = transferPool.reduce((n, s) => n + s.price, 0);
  if (value >= st.risk_value_transfer_cents) {
    const per = new Map<string, SaleFact[]>();
    for (const s of transferPool) if (!a.payer.has(s.payer)) per.set(s.payer, [...(per.get(s.payer) || []), s]);
    // the fewest top payers (at most risk_value_transfer_payers) who together reach the share
    const sum = (l: SaleFact[]) => l.reduce((n, s) => n + s.price, 0), top: SaleFact[][] = [];
    for (const l of [...per.values()].sort((x, y) => sum(y) - sum(x)).slice(0, Math.max(1, st.risk_value_transfer_payers))) {
      top.push(l);
      if (pct(sum(top.flat()), value) >= st.risk_value_transfer_percent) break;
    }
    const topSales = top.flat(), topValue = sum(topSales), play = topSales.reduce((n, s) => n + s.playS, 0);
    const graceS = Math.min(300, st.risk_value_transfer_play_minutes * 60);
    if (pct(topValue, value) >= st.risk_value_transfer_percent && play < graceS)
      out.push(sig('value_transfer', topSales, { cents: topValue, of: value, payers: top.length, play_seconds: play }));
  }
  // MOVE: two creators buying each other's items
  const received = new Map<string, SaleFact[]>();
  for (const s of m30) if (s.payerCreator && !a.creator.has(s.payer)) received.set(s.payer, [...(received.get(s.payer) || []), s]);
  const mutual = [...received].filter(([c, l]) => l.reduce((n, s) => n + s.price, 0) >= st.risk_mutual_purchase_cents && (f.paidTo[c] || 0) >= st.risk_mutual_purchase_cents);
  if (mutual.length) out.push(sig('mutual_purchases', mutual.flatMap(([, l]) => l), { creators: mutual.map(([c]) => c) }));
  // ACCOUNT (red line): sign-ins from sanctioned places by someone who did not say they live in one
  if (f.sanctionedSignins >= st.risk_sanctioned_signins && !(f.country && SANCTIONED.includes(f.country)))
    out.push(sig('sanctioned_access', [], { signins: f.sanctionedSignins, declared: f.country }, [String(Math.floor(t / (30 * DAY)))]));

  // CONTENT (red line): only what the content check, re-verification and player reports found
  const content = f.content.filter((e) => REDLINE_CATEGORIES.has(e.category) && !a.game.has(e.project));
  const live = content.filter((e) => e.kind === 'live_refused' || e.kind === 'reports_hidden');
  if (live.length) {
    const games = new Set(live.map((e) => e.project));
    out.push(sig('content_redline_live', f.sales.filter((s) => games.has(s.project) && !s.refunded), { games: [...games], categories: [...new Set(live.map((e) => e.category))] }, live.map((e) => `c${e.id}`)));
  }
  const attempts = content.filter((e) => e.kind === 'refused' && e.at > t - 30 * DAY);
  if (attempts.length >= st.risk_content_attempts) out.push(sig('content_redline_attempts', [], { refusals: attempts.length, games: [...new Set(attempts.map((e) => e.project))] }, attempts.map((e) => `c${e.id}`)));
  const off = f.content.filter((e) => e.kind === 'offplatform' && !a.game.has(e.project));
  if (off.length) {
    const games = new Set(off.map((e) => e.project));
    out.push(sig('offplatform_payment', f.sales.filter((s) => games.has(s.project) && !s.refunded), { games: [...games] }, off.map((e) => `c${e.id}`)));
  }
  return out.filter((s) => !a.signal.has(s.code));
}

export type Tier = 'new' | 'established';
export function trustTier(f: Facts, st: RiskSettings): Tier {
  const l = f.lifetime;
  return l.firstSale != null && l.firstSale <= f.at - st.risk_established_days * DAY && l.sales >= st.risk_established_sales && l.payers >= st.risk_established_payers
    && l.ready && pct(l.fraud, l.sales) < st.risk_established_fraud_percent && !l.everRestricted ? 'established' : 'new';
}

/** The level the signals put the creator at (0 clear, 1 watch, 2 review, 3 restricted). L4 is only ever the owner's. */
export function levelFor(signals: Pick<Signal, 'family' | 'strength'>[], tier: Tier = 'new'): 0 | 1 | 2 | 3 {
  if (!signals.length) return 0;
  if (signals.some((s) => s.strength === 'conclusive')) return 3;
  const strongOf = (fams: Family[]) => signals.some((s) => s.strength !== 'weak' && fams.includes(s.family));
  if (strongOf(BEHAVIOUR) && strongOf(ATTRIBUTION)) return 3;
  if (signals.some((s) => s.strength === 'strong')) return 2;
  // only weak signals: two different families make a review, never for an established creator (rule 7.2.4)
  return new Set(signals.map((s) => s.family)).size >= 2 && tier !== 'established' ? 2 : 1;
}

/** 0 to 100, for ordering the admin queue and trends only: no rule reads it. */
export function riskIndex(signals: Pick<Signal, 'family' | 'strength'>[]): number {
  const best = new Map<Family, number>();
  for (const s of signals) best.set(s.family, Math.max(best.get(s.family) || 0, s.strength === 'conclusive' ? 100 : s.strength === 'strong' ? 35 : 10));
  return Math.min(100, [...best.values()].reduce((n, x) => n + x, 0));
}

/** A signal whose strong evidence never expires by time: conclusive ones and strong red lines. */
export const neverExpires = (s: Pick<Signal, 'strength' | 'redline'>) => s.strength === 'conclusive' || (s.redline && s.strength !== 'weak');

export function modeOf(st: RiskSettings, code: string): Mode {
  if (!st.risk_model_enabled) return 'off';
  return ((st as Record<string, unknown>)[`risk_mode_${code}`] as Mode) || 'shadow';
}

// ----- facts from the database -------------------------------------------------------------------------------------

const PAYER = 'COALESCE(o.user_id, GIFT, x.user_id)';
const sel = (table: string, gift: string, where: string) => `SELECT '${table === 'purchases' ? 'game' : 'skill'}' AS item, x.id, x.project_id, x.user_id AS recipient, ${PAYER.replace('GIFT', gift)} AS payer,
    x.price_cents, x.status, x.created_at, x.card_fp, x.efw_ref, x.dispute_reason, x.fraud_refund, x.radar_level, x.risk_flags, x.refunded_cents,
    o.buyer_ip_hash, COALESCE(o.platform_subsidy_cents, 0) AS subsidy, x.buyer_account_age_h, x.owner_id,
    ${table === 'purchases' ? 'CASE WHEN x.gifted_by IS NOT NULL THEN 1 ELSE 0 END' : '0'} AS gifted,
    CASE WHEN x.status = 'dispute_lost' OR x.dispute_open_at IS NOT NULL OR x.dispute_ref IS NOT NULL THEN 1 ELSE 0 END AS disputed
  FROM ${table} x LEFT JOIN orders o ON o.id = x.order_id WHERE ${where}`;
const salesSql = (where: string) => `${sel('purchases', 'x.gifted_by', `${where} AND x.duplicate = 0`)} UNION ALL ${sel('skill_purchases', 'NULL', where)}`;
type Row = { item: Item; id: string; project_id: string; recipient: string; payer: string; price_cents: number; status: string; created_at: number; card_fp: string | null; efw_ref: string | null; dispute_reason: string | null; fraud_refund: number; radar_level: string | null; risk_flags: string | null; refunded_cents: number | null; buyer_ip_hash: string | null; subsidy: number; buyer_account_age_h: number | null; owner_id: string; gifted?: number; disputed?: number };
export const isFraud = (r: Pick<Row, 'efw_ref' | 'dispute_reason' | 'fraud_refund'>) => !!r.efw_ref || r.dispute_reason === 'fraudulent' || !!r.fraud_refund;
const flagsOf = (v: string | null): string[] => { try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a.map(String) : []; } catch { return []; } };

export async function loadFacts(env: Env, creatorId: string, at = now()): Promise<Facts> {
  const DB = env.DB, since = at - 180 * DAY;
  const [salesR, cardsR, failR, ownR, seller, signR, contentR, lifeR, priorR, caseR, paidR] = await Promise.all([
    DB.prepare(`${salesSql("x.owner_id = ?1 AND x.created_at > ?2 AND x.price_cents > 0 AND x.currency = 'usd'")}`).bind(creatorId, since).all<Row>(),
    DB.prepare('SELECT card_fp FROM account_cards WHERE user_id = ?').bind(creatorId).all<{ card_fp: string }>(),
    DB.prepare('SELECT f.buyer_id, f.created_at FROM payment_failures f JOIN orders o ON o.id = f.order_id WHERE o.owner_id = ? AND f.created_at > ? AND f.created_at <= ?').bind(creatorId, at - DAY, at).all<{ buyer_id: string; created_at: number }>(),
    DB.prepare(`SELECT id, efw_ref, dispute_reason, fraud_refund FROM (${salesSql('x.created_at > ?2')}) WHERE payer = ?1
      UNION ALL SELECT id, NULL AS efw_ref, 'fraudulent' AS dispute_reason, 0 AS fraud_refund FROM payments WHERE user_id = ?1 AND kind = 'creator_fee' AND created_at > ?2 AND status = 'disputed'`).bind(creatorId, since).all<Row>(),
    DB.prepare('SELECT u.stripe_charges_enabled AS ready, COALESCE(u.stripe_country, (SELECT d.country FROM license_declarations d WHERE d.user_id = u.id ORDER BY d.created_at DESC LIMIT 1)) AS country FROM users u WHERE u.id = ?').bind(creatorId).first<{ ready: number; country: string | null }>(),
    DB.prepare('SELECT country, region, at FROM account_signins WHERE user_id = ? AND at > ?').bind(creatorId, at - 90 * DAY).all<{ country: string | null; region: string | null; at: number }>(),
    DB.prepare('SELECT id, project_id, kind, category, at FROM risk_content_events WHERE creator_id = ? AND at > ?').bind(creatorId, since).all<{ id: number; project_id: string; kind: string; category: string; at: number }>(),
    DB.prepare(`SELECT MIN(created_at) AS first, COUNT(*) AS n, COUNT(DISTINCT payer) AS payers, SUM(CASE WHEN efw_ref IS NOT NULL OR dispute_reason = 'fraudulent' OR fraud_refund = 1 THEN 1 ELSE 0 END) AS fraud FROM (${salesSql("x.owner_id = ?1 AND x.price_cents > 0 AND x.currency = 'usd'")})`).bind(creatorId).first<{ first: number | null; n: number; payers: number; fraud: number | null }>(),
    DB.prepare('SELECT code, status, decided_at, last_seen, evidence FROM risk_signals WHERE creator_id = ?').bind(creatorId).all<{ code: string; status: string; decided_at: number | null; last_seen: number; evidence: string | null }>(),
    DB.prepare('SELECT ever_restricted FROM risk_cases WHERE creator_id = ?').bind(creatorId).first<{ ever_restricted: number }>(),
    DB.prepare(`SELECT owner_id, SUM(price_cents) AS n FROM (${salesSql("x.created_at > ?2 AND x.currency = 'usd'")}) WHERE payer = ?1 AND owner_id != ?1 GROUP BY owner_id`).bind(creatorId, at - 30 * DAY).all<{ owner_id: string; n: number }>(),
  ]);
  const rows = salesR.results, ownCards = cardsR.results.map((r) => r.card_fp);

  // play by the payer and the recipient on each item sold in the last 30 days (value transfer and ghost buyers)
  const recent = rows.filter((r) => r.created_at > at - 30 * DAY);
  const users = [...new Set(recent.flatMap((r) => [r.payer, r.recipient]))], projects = [...new Set(recent.map((r) => r.project_id))];
  const play = new Map<string, number>(), countedMap = new Map<string, number>();
  // both lists in slices, so one query never binds more than D1's 100 parameters (review v1 P1-22: 50 players and every
  // game bound together passed 100 with 51 games)
  for (let i = 0; i < users.length; i += 50) for (let j = 0; j < projects.length; j += 50) {
    const u = users.slice(i, i + 50), g = projects.slice(j, j + 50);
    const r = await DB.prepare(`SELECT user_id, project_id, SUM(MAX(0, COALESCE(seen_at, started_at) - started_at)) / 1000 AS s, MAX(counted) AS counted FROM plays WHERE env = 'live' AND user_id IN (${u.map(() => '?').join(',')}) AND project_id IN (${g.map(() => '?').join(',')}) GROUP BY user_id, project_id`)
      .bind(...u, ...g).all<{ user_id: string; project_id: string; s: number; counted: number | null }>();
    for (const x of r.results) {
      play.set(`${x.user_id}|${x.project_id}`, Math.round(x.s || 0));
      if (x.counted) countedMap.set(`${x.user_id}|${x.project_id}`, x.counted);
    }
  }
  // which payers are creators and dynamic account creation time (batched, no hardcoded < 48h blindspot)
  const payers = [...new Set(rows.map((r) => r.payer))], creators = new Set<string>(), userCreatedAt = new Map<string, number>();
  for (let i = 0; i < payers.length; i += 90) {
    const p = payers.slice(i, i + 90);
    const r = await DB.prepare(`SELECT id, creator, created_at FROM users WHERE id IN (${p.map(() => '?').join(',')})`).bind(...p).all<{ id: string; creator: number; created_at: number }>();
    for (const x of r.results) {
      if (x.creator) creators.add(x.id);
      if (x.created_at != null) userCreatedAt.set(x.id, x.created_at);
    }
  }
  // payers in recent 30d: do they play or buy anywhere else? (batched in slices of 90, no sequential per-buyer queries)
  const recentPayers = [...new Set(recent.map((r) => r.payer))], other = new Set<string>();
  const uaByPayerNet = new Map<string, string>(), uaByPayer = new Map<string, string>();
  for (let i = 0; i < recentPayers.length; i += 90) {
    const p = recentPayers.slice(i, i + 90), q = p.map(() => '?').join(',');
    const [op, ob, os, uaR] = await Promise.all([
      DB.prepare(`SELECT DISTINCT user_id FROM plays WHERE env = 'live' AND user_id IN (${q}) AND project_id NOT IN (SELECT id FROM projects WHERE owner_id = ?) AND (counted = 1 OR seen_at > started_at)`).bind(...p, creatorId).all<{ user_id: string }>(),
      DB.prepare(`SELECT DISTINCT user_id FROM purchases WHERE user_id IN (${q}) AND owner_id != ? AND status = 'paid'`).bind(...p, creatorId).all<{ user_id: string }>(),
      DB.prepare(`SELECT DISTINCT user_id FROM skill_purchases WHERE user_id IN (${q}) AND owner_id != ? AND status = 'paid'`).bind(...p, creatorId).all<{ user_id: string }>(),
      DB.prepare(`SELECT user_id, ip_hash, ua_hash FROM account_signins WHERE user_id IN (${q}) AND at > ? AND ua_hash IS NOT NULL ORDER BY at DESC`).bind(...p, at - 90 * DAY).all<{ user_id: string; ip_hash: string | null; ua_hash: string | null }>(),
    ]);
    for (const x of [...op.results, ...ob.results, ...os.results]) other.add(x.user_id);
    for (const x of uaR.results) if (x.ua_hash) {
      if (x.ip_hash && !uaByPayerNet.has(`${x.user_id}|${x.ip_hash}`)) uaByPayerNet.set(`${x.user_id}|${x.ip_hash}`, x.ua_hash);
      if (!uaByPayer.has(x.user_id)) uaByPayer.set(x.user_id, x.ua_hash);
    }
  }

  // closed creators who paid with one of this creator's cards
  const closedSoft = new Set<string>();
  for (const c of ownCards) {
    const b = await DB.prepare("SELECT creator_id FROM risk_bans WHERE kind = 'card' AND value = ? AND creator_id != ?").bind(c, creatorId).first<{ creator_id: string }>();
    if (b) closedSoft.add(b.creator_id);
  }
  const sanctioned = signR.results.filter((s) => s.at > at - 30 * DAY && s.country && (SANCTIONED.includes(s.country) || prohibitedPlace(s.country, s.region || ''))).length;

  return {
    creator: creatorId, at,
    sales: rows.map((r) => {
      const uc = userCreatedAt.get(r.payer);
      const ageH = r.buyer_account_age_h != null ? r.buyer_account_age_h : (uc != null ? Math.max(0, Math.floor((r.created_at - uc) / 3600000)) : null);
      const ua = (r.buyer_ip_hash ? uaByPayerNet.get(`${r.payer}|${r.buyer_ip_hash}`) : null) || uaByPayer.get(r.payer) || null;
      return {
        item: r.item, id: r.id, project: r.project_id, recipient: r.recipient, payer: r.payer, price: r.price_cents, at: r.created_at,
        card: r.card_fp, net: r.buyer_ip_hash, ua, fraud: isFraud(r), radar: r.radar_level, refunded: r.status === 'refunded' || (r.refunded_cents || 0) > 0,
        disputed: !!r.disputed, gifted: !!r.gifted, counted: countedMap.get(`${r.payer}|${r.project_id}`) || 0,
        flags: flagsOf(r.risk_flags), subsidy: r.subsidy || 0, payerAgeH: ageH,
        playS: (play.get(`${r.payer}|${r.project_id}`) || 0) + (r.recipient !== r.payer ? play.get(`${r.recipient}|${r.project_id}`) || 0 : 0),
        payerOther: other.has(r.payer), payerCreator: creators.has(r.payer),
      };
    }),
    ownCards,
    failures: failR.results.map((r) => ({ payer: r.buyer_id, at: r.created_at })),
    ownPaymentFraud: ownR.results.filter(isFraud).map((r) => r.id),
    closedRelinkSoft: [...closedSoft],
    paidTo: Object.fromEntries(paidR.results.map((r) => [r.owner_id, r.n])),
    country: seller?.country ?? null,
    sanctionedSignins: sanctioned,
    content: contentR.results.map((r) => ({ id: r.id, project: r.project_id, kind: r.kind, category: r.category, at: r.at })),
    platformGhostPercent: await platformGhost(env),
    lifetime: { firstSale: lifeR?.first ?? null, sales: lifeR?.n || 0, payers: lifeR?.payers || 0, fraud: lifeR?.fraud || 0, ready: !!seller?.ready, everRestricted: !!caseR?.ever_restricted },
    prior: priorR.results.map((p) => { let k: string[] = []; try { k = JSON.parse(p.evidence || '{}').keys || []; } catch { /* none */ } return { code: p.code, status: p.status, decidedAt: p.decided_at, lastSeen: p.last_seen, keys: k }; }),
  };
}

export async function loadAllow(env: Env, creatorId: string): Promise<Allow> {
  const a = emptyAllow();
  for (const r of (await env.DB.prepare('SELECT kind, value FROM risk_allow WHERE creator_id = ?').bind(creatorId).all<{ kind: keyof Allow; value: string }>()).results) a[r.kind]?.add(r.value);
  return a;
}

/** The platform-wide share of ghost buyers among game sales 7 to 14 days old (percent), kept by the daily pass. */
async function platformGhost(env: Env): Promise<number | null> {
  const r = await env.DB.prepare("SELECT value FROM settings WHERE key = '_risk_platform_ghost'").first<{ value: string }>();
  if (!r) return null;
  try { const v = JSON.parse(r.value); return typeof v === 'number' ? v : null; } catch { return null; }
}

// ----- evaluation --------------------------------------------------------------------------------------------------

interface Stored { id: string; code: string; status: string; shadow: number; episode: number; strength: Strength; family: Family; redline: number; expires_at: number | null; evidence: string | null }
const keysOf = (r: Pick<Stored, 'evidence'>): string[] => { try { return JSON.parse(r.evidence || '{}').keys || []; } catch { return []; } };

/** Evaluates one creator: stores signal episodes and the sales they name, and updates the case. Running it twice on the
 *  same facts changes nothing. Returns the case's level. */
export async function evaluateCreator(env: Env, st: RiskSettings, creatorId: string, cause = 'event', at = now()): Promise<{ level: number; shadowLevel: number; signals: Signal[] }> {
  if (!st.risk_model_enabled) return { level: 0, shadowLevel: 0, signals: [] };
  const [facts, allow] = await Promise.all([loadFacts(env, creatorId, at), loadAllow(env, creatorId)]);
  const found = signalsFor(facts, st, allow).filter((s) => modeOf(st, s.code) !== 'off');
  const stored = (await env.DB.prepare('SELECT id, code, status, shadow, episode, strength, family, redline, expires_at, evidence FROM risk_signals WHERE creator_id = ? ORDER BY episode').bind(creatorId).all<Stored>()).results;
  const events: [string, Record<string, unknown>][] = [];
  const weakDays = Math.max(1, st.risk_weak_expiry_days), strongDays = Math.max(1, st.risk_strong_expiry_days);

  for (const s of found) {
    const mode = modeOf(st, s.code), shadow = mode === 'shadow' ? 1 : 0;
    const mine = stored.filter((r) => r.code === s.code), open = mine.find((r) => r.status === 'active' || r.status === 'confirmed');
    // a decided episode covering the same evidence keeps it decided: the same innocent fact never fires again
    if (!open && mine.some((r) => (r.status === 'cleared') && s.keys.every((k) => keysOf(r).includes(k)))) continue;
    const expires = neverExpires(s) ? null : at + (s.strength === 'weak' ? weakDays : strongDays) * DAY;
    let id = open?.id;
    if (open) {
      const keys = [...new Set([...keysOf(open), ...s.keys])];
      await env.DB.prepare('UPDATE risk_signals SET last_seen = ?, expires_at = CASE WHEN status = \'confirmed\' THEN NULL ELSE ? END, evidence = ?, shadow = ? WHERE id = ?')
        .bind(at, expires, JSON.stringify({ ...s.evidence, keys }), shadow, open.id).run();
    } else {
      // the id follows from (creator, code, episode), so two evaluations racing on the same next episode write the same
      // row and their sale links always point at a signal that exists
      const episode = (mine.at(-1)?.episode || 0) + 1;
      id = await signalId(creatorId, s.code, episode);
      await env.DB.prepare('INSERT OR IGNORE INTO risk_signals (id, creator_id, code, family, strength, status, shadow, redline, episode, first_seen, last_seen, expires_at, evidence) VALUES (?, ?, ?, ?, ?, \'active\', ?, ?, ?, ?, ?, ?, ?)')
        .bind(id, creatorId, s.code, s.family, s.strength, shadow, s.redline ? 1 : 0, episode, at, at, expires, JSON.stringify({ ...s.evidence, keys: s.keys })).run();
      events.push(['signal', { code: s.code, strength: s.strength, shadow: !!shadow, cause }]);
    }
    if (s.sales.length) await batchLinkSignalSales(env, id!, s.sales);
  }

  // expiry: a signal whose conditions stopped holding expires after its period; red lines and conclusive ones never do
  await env.DB.prepare("UPDATE risk_signals SET status = 'expired' WHERE creator_id = ? AND status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?").bind(creatorId, at).run();
  return { ...(await updateCase(env, creatorId, facts, st, at, events)), signals: found };
}

const RISK_BATCH_CHUNK = 1000;

async function batchLinkSignalSales(env: Env, signalId: string, sales: SaleRef[]): Promise<void> {
  const seen = new Set<string>(), uniq: SaleRef[] = [];
  for (const r of sales) {
    const k = `${r.item}\u0000${r.id}`;
    if (!seen.has(k)) { seen.add(k); uniq.push(r); }
  }
  for (let i = 0; i < uniq.length; i += RISK_BATCH_CHUNK) {
    const payload = JSON.stringify(uniq.slice(i, i + RISK_BATCH_CHUNK));
    await env.DB.prepare(
      `INSERT OR IGNORE INTO risk_signal_sales (signal_id, item, sale_id)
       SELECT ?1, CAST(json_extract(value, '$.item') AS TEXT), CAST(json_extract(value, '$.id') AS TEXT)
       FROM json_each(?2)`,
    ).bind(signalId, payload).run();
  }
}

async function signalId(creator: string, code: string, episode: number): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${creator}|${code}|${episode}`)));
  return 'rs_' + [...d.slice(0, 10)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** SQL: a paid sale whose buyer was testing cards, which no person has looked at yet: it is refunded as fraud, or dismissed
 *  (flag "reviewed"), from the case (src/risk-admin.ts). Stolen cards end as chargebacks on the creator's account. */
export const TO_REVIEW = `(status = 'paid' AND risk_flags LIKE '%"card_testing"%' AND risk_flags NOT LIKE '%"reviewed"%')`;

/** Recomputes the creator's case from the stored active signals. */
export async function updateCase(env: Env, creatorId: string, facts: Facts | null, st: RiskSettings, at = now(), events: [string, Record<string, unknown>][] = []): Promise<{ level: number; shadowLevel: number }> {
  const live = (await env.DB.prepare("SELECT code, family, strength, shadow, redline FROM risk_signals WHERE creator_id = ? AND status IN ('active', 'confirmed')").bind(creatorId).all<{ code: string; family: Family; strength: Strength; shadow: number; redline: number }>()).results;
  const prev = await env.DB.prepare('SELECT level, manual_level, finding_level, review_due_at FROM risk_cases WHERE creator_id = ?').bind(creatorId).first<{ level: number; manual_level: number | null; finding_level: number | null; review_due_at: number | null }>();
  const tier = facts ? trustTier(facts, st) : 'new';
  const counted = live.filter((s) => !s.shadow);
  const level = Math.max(levelFor(counted, tier), prev?.manual_level ?? 0, prev?.finding_level ?? 0), shadowLevel = Math.max(levelFor(live, tier), level);
  const index = riskIndex(counted), redline = counted.some((s) => s.redline && s.strength !== 'weak');
  // The review time is the shortest that applies: the level's, and a red line's when there is one (review v1 P1-20: an L3
  // case with a red line got 72 hours, not the red line's 24).
  const sla = Math.min(level >= 3 ? st.risk_review_sla_hours_l3 : st.risk_review_sla_hours_l2, redline ? st.risk_review_sla_hours_redline : Infinity);
  // Sales to review on a case below L2 need a person too, by the L2 review time.
  const flagged = level < 2 && !!(await env.DB.prepare(`SELECT 1 FROM purchases WHERE owner_id = ?1 AND ${TO_REVIEW} UNION ALL SELECT 1 FROM skill_purchases WHERE owner_id = ?1 AND ${TO_REVIEW} LIMIT 1`).bind(creatorId).first());
  // A case keeps its deadline while it stays open; anything new that calls for a shorter review (a step up, a red line,
  // sales to review) brings it forward, never back (re-verification F17, review v1 P1-20).
  const fresh = at + businessHours(at, sla);
  const open = level >= 2 || flagged;
  const before = prev?.review_due_at ?? null;
  const due = open ? (before ? Math.min(before, fresh) : fresh) : null;
  if (!prev && !live.length && !flagged) return { level: 0, shadowLevel: 0 };
  await env.DB.prepare(`INSERT INTO risk_cases (creator_id, level, level_since, shadow_level, risk_index, trust_tier, review_due_at, restricted_at, ever_restricted, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?3)
      ON CONFLICT(creator_id) DO UPDATE SET level_since = CASE WHEN level = excluded.level THEN level_since ELSE excluded.level_since END, level = excluded.level, shadow_level = excluded.shadow_level,
        risk_index = excluded.risk_index, trust_tier = excluded.trust_tier, review_due_at = excluded.review_due_at,
        restricted_at = CASE WHEN excluded.level >= 3 THEN COALESCE(restricted_at, excluded.restricted_at) ELSE NULL END,
        ever_restricted = MAX(ever_restricted, excluded.ever_restricted), updated_at = excluded.updated_at`)
    .bind(creatorId, level, at, shadowLevel, index, tier, due, level >= 3 ? at : null, level >= 3 ? 1 : 0).run();
  if ((prev?.level ?? 0) !== level) events.push(['level', { from: prev?.level ?? 0, to: level }]);
  // the admins are emailed whenever a case newly needs a person (L2 or L3, or a step up to L3)
  if (level >= 2 && level > (prev?.level ?? 0)) {
    const codes = live.filter((s) => !s.shadow).map((s) => s.code);
    await moneyAlertMail(env, `risk case at L${level}${redline ? ' (red line)' : ''}`, [`Creator ${creatorId} is now at L${level} (${level >= 3 ? 'restricted' : 'review'}).`, `Active signals: ${codes.join(', ') || 'none'}.`, `Review by ${due ? new Date(due).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'soon'}. ${level >= 3 ? 'Their new sales are stopped until someone decides.' : 'They keep selling meanwhile.'}`]).catch((e) => console.error('risk case mail failed', (e as Error).message));
  }
  // the creator hears about a pause (L3) and its end, never about anything below it
  const was = prev?.level ?? 0;
  if (was < 3 && level >= 3) await riskCreatorMail(env, creatorId, 'paused', { reason: pauseReason(counted.map((s) => s.code)), until: due }).catch(() => false);
  if (was >= 3 && level < 3) await riskCreatorMail(env, creatorId, 'cleared').catch(() => false);
  if (events.length === 1) {
    await logRisk(env, creatorId, 'system', events[0][0], events[0][1], at);
  } else if (events.length > 1) {
    const CHUNK = 500;
    for (let i = 0; i < events.length; i += CHUNK) {
      const payload = JSON.stringify(events.slice(i, i + CHUNK).map(([type, detail]) => ({ type, detail: JSON.stringify(detail).slice(0, 4000) })));
      await env.DB.prepare(
        `INSERT INTO risk_events (creator_id, at, actor, type, detail)
         SELECT ?1, ?2, 'system', CAST(json_extract(value, '$.type') AS TEXT), CAST(json_extract(value, '$.detail') AS TEXT)
         FROM json_each(?3)`,
      ).bind(creatorId, at, payload).run();
    }
  }
  return { level, shadowLevel };
}

/**
 * Hides an account's games for a stronger reason (a suspension, sanctions), over a weaker hiding (reports, an admin) when
 * there is one. The weaker reason and its time are kept, so lifting the stronger one brings back exactly what was there
 * before: a game hidden earlier on its own stays hidden (review 2026-12-20 F5).
 */
export function hideOwnerGamesStmt(db: D1Database, ownerId: string, reason: 'owner_suspended' | 'risk_sanctions', at: number, over: readonly string[]): D1PreparedStatement {
  return db.prepare(`UPDATE projects SET hidden_prev_reason = CASE WHEN hidden_at IS NULL THEN NULL ELSE hidden_reason END, hidden_prev_at = hidden_at,
      hidden_at = COALESCE(hidden_at, ?1), hidden_reason = ?2
    WHERE owner_id = ?3 AND (hidden_at IS NULL OR hidden_reason IN (SELECT value FROM json_each(?4))) AND status != 'removed'`).bind(at, reason, ownerId, JSON.stringify(over));
}
/** Lifts a hiding made by hideOwnerGamesStmt: each game goes back to how it was hidden before, or is shown again. */
export function unhideOwnerGamesStmt(db: D1Database, ownerId: string, reason: 'owner_suspended' | 'risk_sanctions'): D1PreparedStatement {
  return db.prepare(`UPDATE projects SET hidden_at = hidden_prev_at, hidden_reason = hidden_prev_reason, hidden_prev_at = NULL, hidden_prev_reason = NULL
    WHERE owner_id = ? AND hidden_reason = ?`).bind(ownerId, reason);
}

/** Hidden reasons that also stop new sales of a game; the others (reports, an admin) only take it out of the store's lists. */
export const STOP_SALE_REASONS = ['risk_sanctions', 'risk_offplatform', 'owner_suspended'] as const;

/**
 * Whether a game may not be sold now, also through a direct link (audit R04): its hiding stops the sale, or its creator
 * has an L4 finding (sanctions, minors), for whom no payment in any form is made, so nothing of theirs is sold either.
 */
export function saleStopped(hiddenReason: string | null | undefined, findingLevel: number | null | undefined): boolean {
  return (STOP_SALE_REASONS as readonly string[]).includes(hiddenReason || '') || (findingLevel ?? 0) >= 4;
}

/** The reason category a paused creator is told (design §9): never which check fired. */
export function pauseReason(codes: string[]): 'unauthorised' | 'connected' | 'review' {
  if (codes.some((c) => SIGNALS[c as SignalCode]?.family === 'LINK')) return 'connected';
  if (codes.some((c) => SIGNALS[c as SignalCode]?.family === 'FRAUD')) return 'unauthorised';
  return 'review';
}

type CaseLevels = { level: number | null; manual_level: number | null; finding_level: number | null };
/**
 * A creator's level as it counts now. The model's own level counts only while the model is on: switched off, nobody works
 * it out again, so an old one must not go on stopping sales. A reviewer's pause and a confirmed finding always count.
 */
export const effectiveLevel = (st: Pick<Settings, 'risk_model_enabled'>, c: CaseLevels | null | undefined): number =>
  Math.max(st.risk_model_enabled ? c?.level ?? 0 : 0, c?.manual_level ?? 0, c?.finding_level ?? 0);

/** What the creator sees about their own case (design §9): new sales paused, the reason category, and their open appeal. */
export async function creatorRiskStatus(env: Env, st: Pick<Settings, 'risk_model_enabled'>, creatorId: string) {
  const c = await env.DB.prepare('SELECT level, manual_level, finding_level, review_due_at FROM risk_cases WHERE creator_id = ?').bind(creatorId).first<CaseLevels & { review_due_at: number | null }>();
  const paused = effectiveLevel(st, c) >= 3;
  const codes = paused ? (await env.DB.prepare("SELECT code FROM risk_signals WHERE creator_id = ? AND status IN ('active', 'confirmed') AND shadow = 0").bind(creatorId).all<{ code: string }>()).results.map((r) => r.code) : [];
  const appeal = await env.DB.prepare("SELECT id, created_at FROM risk_appeals WHERE creator_id = ? AND status = 'open' ORDER BY created_at DESC LIMIT 1").bind(creatorId).first<{ id: string; created_at: number }>();
  return { paused, reason: paused ? pauseReason(codes) : null, until: paused ? c?.review_due_at ?? null : null, appeal: appeal ? { id: appeal.id, at: appeal.created_at } : null };
}

/** A creator's request for a review (design §9): acknowledged at once, answered within the appeal target, admins emailed. */
export async function fileAppeal(env: Env, st: RiskSettings, creatorId: string, statement: string, at = now()): Promise<{ id: string; due: number }> {
  const kase = await env.DB.prepare('SELECT level, manual_level, finding_level FROM risk_cases WHERE creator_id = ?').bind(creatorId).first<CaseLevels>();
  if (effectiveLevel(st, kase) < 3) throw new AppError(409, 'Your account has no open restriction to appeal.', 'appeal_not_needed');
  const text = String(statement || '').trim().slice(0, 4000);
  if (text.length < 10) throw new AppError(400, 'Tell us a little more (at least 10 characters).', 'bad_request');
  if (await env.DB.prepare("SELECT 1 FROM risk_appeals WHERE creator_id = ? AND status = 'open'").bind(creatorId).first()) throw new AppError(409, 'Your earlier request is still open. We will answer it first.', 'conflict');
  const id = `ap_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`, due = at + businessHours(at, st.risk_review_sla_hours_appeal);
  await env.DB.prepare('INSERT INTO risk_appeals (id, creator_id, case_ref, statement, status, created_at) VALUES (?, ?, ?, ?, \'open\', ?)').bind(id, creatorId, creatorId, text, at).run();
  await logRisk(env, creatorId, creatorId, 'appeal', { id, due }, at);
  await moneyAlertMail(env, 'a creator asked for a review', [`Creator ${creatorId} asked for a review of their risk case (${id}).`, `Answer by ${new Date(due).toISOString().slice(0, 16).replace('T', ' ')} UTC.`, `Their statement: ${text.slice(0, 1500)}`]).catch(() => 0);
  await riskCreatorMail(env, creatorId, 'appeal').catch(() => false);
  return { id, due };
}

/** SQL: a risk_events 'finding' row (alias e) whose finding was not withdrawn. */
export const FINDING_STANDS = (e: string) => `COALESCE(json_extract(${e}.detail, '$.ref'), '') NOT IN (SELECT id FROM risk_findings WHERE withdrawn_at IS NOT NULL)`;

/** Withdraws a confirmed finding that was wrong: it no longer sets a level or counts as an earlier one. Its takedown is
 *  undone by src/takedown.ts withdrawWrongFinding. Run again, it changes nothing. */
export async function withdrawFinding(env: Env, by: string, creatorId: string, ref: string, note: string, at = now()): Promise<{ finding: string; level: number | null }> {
  const f = await env.DB.prepare('SELECT finding FROM risk_findings WHERE id = ? AND creator_id = ?').bind(ref, creatorId).first<{ finding: string }>();
  if (!f) throw new AppError(404, 'No such finding on this case.', 'not_found');
  await env.DB.prepare('UPDATE risk_findings SET withdrawn_at = ?, withdrawn_by = ?, withdrawn_note = ? WHERE id = ? AND withdrawn_at IS NULL').bind(at, by, note.slice(0, 500), ref).run();
  // the finding level comes from the findings that stand
  const lv = await env.DB.prepare(`SELECT MAX(CAST(json_extract(e.detail, '$.level') AS INTEGER)) AS level FROM risk_events e
      WHERE e.creator_id = ? AND e.type = 'finding' AND json_extract(e.detail, '$.level') IS NOT NULL AND ${FINDING_STANDS('e')}`).bind(creatorId).first<{ level: number | null }>();
  await env.DB.prepare('UPDATE risk_cases SET finding_level = ?, updated_at = ? WHERE creator_id = ?').bind(lv?.level ?? null, at, creatorId).run();
  return { finding: f.finding, level: lv?.level ?? null };
}

export async function logRisk(env: Env, creatorId: string, actor: string, type: string, detail: Record<string, unknown>, at = now()): Promise<void> {
  await env.DB.prepare('INSERT INTO risk_events (creator_id, at, actor, type, detail) VALUES (?, ?, ?, ?, ?)').bind(creatorId, at, actor, type, JSON.stringify(detail).slice(0, 4000)).run();
}

/** Milliseconds from `from` until `hours` business hours (Monday to Friday, UTC) have passed. */
export function businessHours(from: number, hours: number): number {
  let t = from, left = Math.max(0, hours) * 3600000;
  while (left > 0) {
    const d = new Date(t).getUTCDay(), endOfDay = Date.UTC(new Date(t).getUTCFullYear(), new Date(t).getUTCMonth(), new Date(t).getUTCDate() + 1);
    if (d === 0 || d === 6) { t = endOfDay; continue; }
    const step = Math.min(left, endOfDay - t);
    t += step; left -= step;
  }
  return t - from;
}

// ----- the queue ---------------------------------------------------------------------------------------------------

/** Puts a creator in line for an evaluation (one row per creator; a creator already waiting keeps their place). */
export async function enqueueRisk(env: Env, creatorId: string | null | undefined, cause: string): Promise<void> {
  if (!creatorId) return;
  await env.DB.prepare('INSERT INTO risk_jobs (creator_id, cause, queued_at) VALUES (?, ?, ?) ON CONFLICT(creator_id) DO UPDATE SET queued_at = MIN(queued_at, excluded.queued_at)').bind(creatorId, cause.slice(0, 80), now()).run().catch((e) => console.error('risk enqueue failed', creatorId, (e as Error).message));
}

/** Drains the queue one creator at a time under a lease (the scheduled job). A job stays queued until its evaluation
 *  finished (review v1 P1-22: it was deleted first, so an evaluation that failed was never done): it is put back
 *  RISK_RETRY_MS while it runs, removed when it succeeds, and an event during it brings it forward again so it runs once
 *  more. */
const RISK_RETRY_MS = 15 * 60000;
export async function runRiskQueue(env: Env, st: RiskSettings, max = 40): Promise<number> {
  if (!st.risk_model_enabled) return 0;
  return (await withLease(env, 'risk-evaluate', 5 * 60000, async () => {
    let n = 0;
    for (; n < max; n++) {
      const t = now();
      const j = await env.DB.prepare('SELECT creator_id, cause, queued_at FROM risk_jobs WHERE queued_at <= ? ORDER BY queued_at LIMIT 1').bind(t).first<{ creator_id: string; cause: string; queued_at: number }>();
      if (!j) break;
      const later = t + RISK_RETRY_MS;
      await env.DB.prepare('UPDATE risk_jobs SET queued_at = ? WHERE creator_id = ? AND queued_at = ?').bind(later, j.creator_id, j.queued_at).run();
      const ok = await evaluateCreator(env, st, j.creator_id, j.cause).then(() => true, (e) => { console.error('risk evaluation failed; tried again later', j.creator_id, (e as Error).message); return false; });
      if (ok) await env.DB.prepare('DELETE FROM risk_jobs WHERE creator_id = ? AND queued_at = ?').bind(j.creator_id, later).run();
    }
    return n;
  })) ?? 0;
}

/** Daily: the platform ghost share, then every creator with sales reaching the ghost-buyer decision or with signals that
 *  may expire is queued. Sign-ins older than 180 days are removed. */
export async function dailyRisk(env: Env, st: RiskSettings, at = now()): Promise<void> {
  if (!st.risk_model_enabled) return;
  const d = Math.max(1, st.risk_ghost_play_days);
  const g = await env.DB.prepare(`SELECT COUNT(*) AS n, SUM(CASE WHEN x.buyer_account_age_h < ?3 AND NOT EXISTS (SELECT 1 FROM plays p WHERE p.project_id = x.project_id AND p.user_id = x.user_id AND p.env = 'live' AND (p.counted = 1 OR p.seen_at > p.started_at)) THEN 1 ELSE 0 END) AS ghosts
      FROM purchases x WHERE x.status = 'paid' AND x.price_cents > 0 AND x.gifted_by IS NULL AND x.dispute_open_at IS NULL AND x.currency = 'usd' AND x.created_at > ?1 AND x.created_at <= ?2`).bind(at - 2 * d * DAY, at - d * DAY, st.risk_ghost_account_age_hours).first<{ n: number; ghosts: number | null }>();
  await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('_risk_platform_ghost', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .bind(JSON.stringify(g && g.n >= 20 ? Math.round(pct(g.ghosts || 0, g.n) * 10) / 10 : null), at).run();
  await env.DB.prepare(`INSERT INTO risk_jobs (creator_id, cause, queued_at)
      SELECT DISTINCT c, 'daily', ?3 FROM (
        SELECT owner_id AS c FROM purchases WHERE created_at > ?1 AND created_at <= ?2
        UNION SELECT creator_id AS c FROM risk_signals WHERE status = 'active'
      ) WHERE c IS NOT NULL
      ON CONFLICT(creator_id) DO UPDATE SET queued_at = MIN(queued_at, excluded.queued_at)`).bind(at - (d + 1) * DAY, at - (d - 1) * DAY, at).run();
  // cases past their review deadline: the admins are emailed every day until someone decides
  const overdue = (await env.DB.prepare('SELECT creator_id, level, review_due_at FROM risk_cases WHERE review_due_at IS NOT NULL AND review_due_at < ? ORDER BY review_due_at LIMIT 50').bind(at).all<{ creator_id: string; level: number; review_due_at: number }>()).results;
  if (overdue.length) await moneyAlertMail(env, `${overdue.length} risk case${overdue.length > 1 ? 's are' : ' is'} past the review deadline`, [...overdue.map((c) => `Creator ${c.creator_id}: L${c.level}, due ${new Date(c.review_due_at).toISOString().slice(0, 16).replace('T', ' ')} UTC.`), 'Paused sales stay paused until a decision.']).catch((e) => console.error('risk overdue mail failed', (e as Error).message));
  await env.DB.prepare('DELETE FROM account_signins WHERE at < ?').bind(at - 180 * DAY).run();
  await platformGuard(env, st, at).catch((e) => console.error('platform guard failed', (e as Error).message));
}

export interface GuardWindow { payments: number; reported: number; ratio: number; failed: number; failedShare: number }
/** Count-based ratios over card sales made in [from, to): early fraud warnings plus disputes (one per sale), and failed payments. */
async function guardWindow(env: Env, from: number, to: number): Promise<GuardWindow> {
  const one = (table: string) => env.DB.prepare(`SELECT COUNT(*) AS n, SUM(CASE WHEN efw_ref IS NOT NULL OR dispute_ref IS NOT NULL THEN 1 ELSE 0 END) AS bad FROM ${table} WHERE provider = 'stripe' AND price_cents > 0 AND created_at >= ? AND created_at < ?`).bind(from, to).first<{ n: number; bad: number | null }>();
  const [g, k, f] = await Promise.all([one('purchases'), one('skill_purchases'), env.DB.prepare('SELECT COUNT(*) AS n FROM payment_failures WHERE created_at >= ? AND created_at < ?').bind(from, to).first<{ n: number }>()]);
  const payments = (g?.n || 0) + (k?.n || 0), reported = (g?.bad || 0) + (k?.bad || 0), failed = f?.n || 0;
  return { payments, reported, ratio: payments ? Math.round((reported / payments) * 10000) / 100 : 0, failed, failedShare: payments + failed ? Math.round((failed / (payments + failed)) * 10000) / 100 : 0 };
}

/**
 * The platform guard (design §8.5): the VAMP-shaped count ratio of fraud reports plus disputes to card payments over the
 * last 30 days and this month, and the share of failed card payments. Kept for the metrics page; the owner is emailed
 * once a day while it is at the warning or alert level, with the creators contributing most. No action on any creator.
 */
export async function platformGuard(env: Env, st: RiskSettings, at = now()): Promise<{ last30: GuardWindow; month: GuardWindow; level: 'ok' | 'warn' | 'alert' }> {
  const d = new Date(at), monthStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const [last30, month] = await Promise.all([guardWindow(env, at - 30 * DAY, at + 1), guardWindow(env, monthStart, at + 1)]);
  const worst = Math.max(last30.ratio, month.ratio);
  const level = st.risk_platform_ratio_alert_percent > 0 && worst >= st.risk_platform_ratio_alert_percent ? 'alert' : st.risk_platform_ratio_warn_percent > 0 && worst >= st.risk_platform_ratio_warn_percent ? 'warn' : 'ok';
  await env.DB.prepare("INSERT INTO settings (key, value, updated_at) VALUES ('_risk_platform_guard', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .bind(JSON.stringify({ at, last30, month, level }), at).run();
  if (level !== 'ok' && last30.payments >= 20) {
    const top = (await env.DB.prepare(`SELECT owner_id, COUNT(*) AS n FROM (SELECT owner_id FROM purchases WHERE (efw_ref IS NOT NULL OR dispute_ref IS NOT NULL) AND created_at >= ?1
        UNION ALL SELECT owner_id FROM skill_purchases WHERE (efw_ref IS NOT NULL OR dispute_ref IS NOT NULL) AND created_at >= ?1) GROUP BY owner_id ORDER BY n DESC LIMIT 5`).bind(at - 30 * DAY).all<{ owner_id: string; n: number }>()).results;
    await moneyAlertMail(env, `platform guard: fraud reports and disputes at ${worst}% (${level})`, [
      `Last 30 days: ${last30.reported} of ${last30.payments} card payments had an early fraud warning or a dispute (${last30.ratio}%). This month: ${month.reported} of ${month.payments} (${month.ratio}%).`,
      `Failed card payments: ${last30.failedShare}% over the last 30 days.`,
      `Warning at ${st.risk_platform_ratio_warn_percent}%, alert at ${st.risk_platform_ratio_alert_percent}% (Stripe lists 0.75% as excessive for disputes; Visa's VAMP counts fraud reports and disputes together).`,
      `Creators contributing most: ${top.map((t) => `${t.owner_id} (${t.n})`).join(', ') || 'none'}. Review their cases; nothing was done automatically.`,
    ]).catch(() => 0);
  }
  return { last30, month, level };
}

// ----- facts captured as events happen -----------------------------------------------------------------------------

/** Adds a fact to a sale's flags (kept as a JSON list). */
export async function flagSale(env: Env, item: Item, id: string, flag: string): Promise<void> {
  const table = item === 'skill' ? 'skill_purchases' : 'purchases';
  const r = await env.DB.prepare(`SELECT risk_flags FROM ${table} WHERE id = ?`).bind(id).first<{ risk_flags: string | null }>();
  const f = flagsOf(r?.risk_flags ?? null);
  if (!f.includes(flag)) await env.DB.prepare(`UPDATE ${table} SET risk_flags = ? WHERE id = ?`).bind(JSON.stringify([...f, flag]), id).run();
}

/** A card an account paid with (fingerprint only). */
export async function recordAccountCard(env: Env, userId: string | null | undefined, card: string | null | undefined, source: 'purchase' | 'license'): Promise<void> {
  if (!userId || !card) return;
  await env.DB.prepare('INSERT OR IGNORE INTO account_cards (user_id, card_fp, source, first_seen) VALUES (?, ?, ?, ?)').bind(userId, card.slice(0, 64), source, now()).run();
}

/** A sign-in: where it came from (country and region from the edge, keyed hashes of the network and browser). */
export async function uaHashOf(ua: string | null | undefined): Promise<string | null> {
  const s = String(ua ?? '').trim();
  return s ? Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))).slice(0, 8).map((b) => b.toString(16).padStart(2, '0')).join('') : null;
}
export async function recordSignin(env: Env, userId: string, place: { country: string; region: string } | null, ipHash: string | null, ua: string): Promise<void> {
  const uaHash = await uaHashOf(ua);
  await env.DB.prepare('INSERT INTO account_signins (user_id, at, country, region, ip_hash, ua_hash) VALUES (?, ?, ?, ?, ?, ?)').bind(userId, now(), place?.country || null, place?.region || null, ipHash, uaHash).run();
}

/** What the content check, re-verification or player reports found about a game, for the CONTENT signals. `live_refused` is
 *  about content players can see; content refused before it was saved is `refused`. The same content
 *  (`contentKey`) refused again within 30 days is one attempt, not several (review 2026-12-22, finding 1). */
export async function recordContentEvent(env: Env, projectId: string, version: number | null, kind: 'refused' | 'live_refused' | 'reports_hidden' | 'offplatform', category: string | null | undefined, contentKey: string | null = null): Promise<void> {
  if (!category) return;
  const p = await env.DB.prepare('SELECT owner_id FROM projects WHERE id = ?').bind(projectId).first<{ owner_id: string }>();
  if (!p) return;
  const t = now(), r = await env.DB.prepare(`INSERT INTO risk_content_events (creator_id, project_id, version, kind, category, at, content_key) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
      WHERE ?7 IS NULL OR NOT EXISTS (SELECT 1 FROM risk_content_events WHERE project_id = ?2 AND kind = ?4 AND content_key = ?7 AND at > ?8)`).bind(p.owner_id, projectId, version, kind, category, t, contentKey, t - 30 * DAY).run();
  if (!r.meta.changes) return;
  if (REDLINE_CATEGORIES.has(category) || kind === 'offplatform') await enqueueRisk(env, p.owner_id, `content ${kind}`);
}
