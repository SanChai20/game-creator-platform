// Game jams and festivals. A jam has a theme, a window in which creators enter games, then a window in which players
// who played an entry score it on the host's criteria; once results are frozen, the snapshot ranks the entries. A
// festival is a showcase: for a few days its live and coming soon games share a page and, when the platform hosts it, a
// shelf on the store's home page. Plain JS over a D1-shaped database so the rules can be tested without a Worker
// (tests/jams.mjs).
//
// Rules, enforced here and nowhere else:
//   - Licensed creators and admins host. An admin's jam or festival is the platform's (featured = 1) and may carry
//     official rules, free entry passes, judging modes, audit windows and higher minimum play time. A creator hosts at
//     most 3 that have not ended, must confirm the non-monetary pledge, and may never promise cash, gift cards, crypto,
//     paid game keys/redeem codes, physical goods or entry fees.
//   - A jam's theme stays hidden from everyone but its host until the jam starts.
//   - An entry is a live game (a festival also takes a coming soon game), never an adults-only one. All game jam
//     entries (kind = 'jam') must be free games (no creator license is needed to publish free games or enter jams;
//     hosting a jam or festival still requires a creator license or admin); festivals accept both free and paid games.
//     In an official prize event only the project owner may enter or withdraw; in non-prize community jams and
//     festivals, team members with `publish` permission may also enter and withdraw on the owner's behalf. In a jam
//     that says so, only a game created after the jam started. At most 3 entries per creator per event.
//   - Entries can be added and withdrawn only while entries are open. Withdrawing revokes any bound free-entry pass
//     (free games stay live since publishing free games needs no creator license).
//   - Only a trusted player who played the live game for at least `min_play_seconds` may vote on it, never its owner or
//     any current or submission-locked team member, never on a disqualified entry, and only while voting is open.
//   - Results and ranks never leak before `results_status = 'frozen'` (voting end transitions into auditing/jury_review
//     until explicitly frozen into `jam_results_snapshot`).
//   - The event's words (title, theme, description, criteria) pass the community rules before it is published or edited.
//   - An event is global (listed for everyone) or kept to its language's region: listed only for visitors whose interface
//     language is in that region (the Chinese region is 简体 and 繁體 together). Its host, admins and its entrants always
//     see it, and its own page opens for anyone with the link (visibleTo).
import { writingProblem } from './text-rules.js';
import { trustedVoter, VOTER_WAIT } from './voter-trust.js';

import { JAM_TEXT } from './public-text.js';
export const LIMITS = {
  title: 80, theme: 80, description: 2000, ...JAM_TEXT, open_per_host: 3, entries_per_creator: 3, min_votes: 3,
  entry_days_max: 60, voting_days_max: 30, festival_days_max: 30, min_hours: 1,
  audit_hours_max: 336, min_play_seconds_default: 30, official_min_play_seconds_default: 120, min_play_seconds_max: 3600,
  warmup_community: 5, warmup_official: 10, featured_upcoming_days: 14, report_detail_max: 1000,
};
export const DEFAULT_CRITERIA = ['Fun', 'Originality', 'Presentation', 'Theme'];
export const JUDGING_MODES = ['community', 'hybrid', 'jury', 'telemetry'];
export const JAM_REPORT_REASONS = ['monetary_prize', 'entry_fee', 'scam', 'rigged', 'spam', 'harassment', 'hate', 'other'];
const HOUR = 3600_000, DAY = 86400_000, D1_CHUNK = 50;
export const OFFICIAL_VOTER_MIN_AGE_MS = 14 * DAY;
const OFFICIAL_VOTER_OTHER_GAMES_MIN = 2;
const OFFICIAL_VOTER_OTHER_SECONDS_MIN = 300;
const OFFICIAL_VOTER_WAIT = 'Official jam voting requires an account at least 14 days old with a verified email, a past purchase, or at least 5 minutes played across 2 other games.';

/** The platform's interface languages. An event written in another language is 'other' and can only be global. */
export const LANGS = ['en', 'zh', 'zh-TW', 'ja', 'ko', 'es'];
/** The interface languages that make up a language's region: Chinese is one region for 简体 and 繁體. */
export const regionOf = (lang) => (lang === 'zh' || lang === 'zh-TW' ? ['zh', 'zh-TW'] : LANGS.includes(lang) ? [lang] : []);
const CJK = ['zh', 'zh-TW', 'ja', 'ko'];
/** The language a text's script shows (the same rule as a store listing's guess, web/src/languages.ts guessListingLang). */
export function scriptLang(text) {
  const s = String(text || '');
  if (/[가-힯]/.test(s)) return 'ko';
  if (/[぀-ヿ]/.test(s)) return 'ja';
  if (/[一-鿿]/.test(s)) return /[們這說會國與為產開關時應從點擊將對]/.test(s) ? 'zh-TW' : 'zh';
  if (/[áéíóúñ¿¡]/i.test(s) && /\b(el|la|los|las|una?|de|del|y|en|tu|con|para)\b/i.test(s)) return 'es';
  return 'en';
}
/**
 * The language the event is written in: the host's pick, unless the words are plainly in another script (a Chinese text
 * marked English, an English text marked Korean). Kanji-only Japanese stays Japanese.
 */
export function sourceLang(picked, text) {
  const seen = scriptLang(text), fam = (l) => (l === 'zh-TW' ? 'zh' : l);
  const p = LANGS.includes(picked) || picked === 'other' ? picked : null;
  if (!p) return seen;
  if (p === 'ja' && fam(seen) === 'zh') return p;
  if (p === 'other') return CJK.includes(seen) ? seen : p;
  return fam(seen) !== fam(p) && (CJK.includes(seen) || CJK.includes(p)) ? seen : p;
}
/** Whether a visitor sees the event in the lists. who: { lang, id, role, entered: Set of event ids }. */
export function visibleTo(j, who) {
  if (!j.region || !who) return true;
  if (who.role === 'admin' || (who.id && who.id === j.host_id) || who.entered?.has(j.id)) return true;
  return String(j.region).split(',').includes(who.lang);
}

const RULES = {
  title: 'The title cannot be published: it has a link or goes against the community rules.',
  theme: 'The theme cannot be published: it has a link or goes against the community rules.',
  description: 'The description cannot be published: it has a link or goes against the community rules.',
  criteria: 'A criterion cannot be published: it has a link or goes against the community rules.',
  monetary: 'Creator-hosted events must be free to enter and cannot offer or promise cash, gift cards, paid game keys, cryptocurrency, physical goods, or anything of real monetary value.',
};

// Multilingual patterns rejecting monetary prizes, gift cards, crypto, paid game keys/redeem codes, entry fees, and
// real-value giveaways on creator-hosted (featured = 0) events across all 6 platform languages (en, zh, zh-TW, ja, ko, es).
// Benign non-monetary recognition ("Prizes: a shout-out", "奖品：前 100 名获得徽章") passes cleanly.
const MONETARY_PATTERNS = [
  // Currency amounts & cash payouts (all 6 languages)
  /[$£€¥₩]\s*\d/,
  /\d[\d,.]*\s*(?:[$£€¥₩]|(?:usd|gbp|eur|jpy|krw|cny|rmb|cad|aud|hkd|twd|sgd|mxn|brl)\b)/i,
  /\b(?:usd|gbp|eur|jpy|krw|cny|rmb|cad|aud|hkd|twd|sgd|mxn|brl)\s*[\d,.]+/i,
  /\d[\d,.]*\s*(?:元|块|塊|円|원|美金|美元|英镑|英鎊|欧元|歐元|日元|日圓|人民币|人民幣|台币|臺幣|台幣|港币|港幣|韩元|韓元)/,
  /\d[\d,.]*\s*(?:d[oó]lares?|euros?|libras?|pesos?|yenes?|wones?)\b/i,
  /\b(?:cash\s*(?:prize|award|reward|pool|payout|bounty|bonus|jam|giveaway)?s?|money\s*(?:prize|award|reward|pool)|real[\s-]*(?:money|cash|world\s*value|monetary\s*value)|monetary\s*(?:prize|award|reward|value)|prize\s*(?:money|pot|fund)|win\s+(?:cash|money|real\s+money)|paid\s+(?:prize|bounty|award)|paypal|venmo|cash\s*app|zelle|alipay|wechat\s*pay|bank\s*transfer|wire\s*transfer)\b/i,
  /现金(?:奖|獎|红包|紅包|奖励|獎勵|补贴|補貼|池)?|現金(?:獎|紅包|獎勵|補貼|池)?|奖金池|獎金池|发钱|發錢|打钱|打錢|发红包|發紅包|现金红包|現金紅包|转账|轉帳|支付宝|支付寶|微信转账|微信轉帳|等值现金|等值現金/,
  /賞金|現金(?:賞|プレゼント|支給|報酬)|キャッシュ(?:バック|賞品)|ペイペイ|銀行振込|換金/,
  /상금|현금(?:\s*시상|\s*보상|\s*지급|\s*경품)?|계좌\s*이체/,
  /\b(?:premio\s+en\s+(?:efectivo|dinero|met[aá]lico)|dinero\s+(?:real|en\s+efectivo)|recompensa\s+monetaria|transferencia\s+bancaria|valor\s+monetario)\b/i,
  // Gift cards & stored-value vouchers (all 6 languages, including brand gift cards)
  /\b(?:e-?\s*gift\s*cards?|gift\s*cards?|store\s*credit|prepaid\s*cards?|visa\s*(?:gift\s*)?cards?|mastercard\s*(?:gift\s*)?cards?|voucher\s*(?:code|worth|\d)|(?:apple|itunes|steam|amazon|google\s*play|nintendo|eshop|playstation|psn|xbox|roblox|robux|v-?bucks|discord\s*nitro)\s*(?:gift\s*)?(?:cards?|codes?|credit|vouchers?|wallet|balance|currency))\b/i,
  /礼品卡|禮品卡|购物卡|購物卡|代金券|充值卡|點數卡|点数卡|储值卡|儲值卡|礼品券|禮品券|卡密|(?:苹果|蘋果|apple|steam|亚马逊|亞馬遜|amazon|谷歌|google|任天堂|playstation|psn|xbox)\s*(?:礼品卡|禮品卡|卡密|充值卡|点卡|點卡|余额|餘額|兑换卡|兌換卡|礼物|禮物)/i,
  /ギフトカード|ギフト券|プリペイドカード|商品券|アマゾンギフト|アマギフ|アップルギフト|スチーム(?:ギフト|ウォレット)|(?:apple|steam|amazon|google\s*play|itunes|ニンテンドー|プレイステーション)\s*(?:ギフト|カード|プリペイド|ウォレット)/i,
  /기프트\s*카드|기프트\s*콘|기프티콘|상품권|문화상품권|선불\s*카드|(?:애플|스팀|아마존|구글\s*플레이|닌텐도|플레이스테이션|apple|steam|amazon)\s*(?:기프트|카드|상품권|크레딧|지갑)/i,
  /\b(?:tarjetas?\s+de\s+regalo|cheques?\s+regalo|vales?\s+de\s+compra|tarjetas?\s+prepago|saldo\s+de\s+(?:apple|steam|amazon|google\s*play|playstation|xbox|nintendo))\b/i,
  // Cryptocurrency / Web3 / NFT prizes
  /\b(?:crypto(?:currency)?|bitcoin|btc|ethereum|usdt|usdc|tether|solana|dogecoin|stablecoin|airdrop|nft\s*(?:prize|reward|drop|giveaway)|web3\s*(?:prize|reward|token)|wallet\s*address|blockchain\s*(?:prize|reward))\b/i,
  /\b\d+(?:\.\d+)?\s*(?:eth|sol|bnb|xrp|ltc|doge)\b|\b(?:win|prize|reward|pool|send|payout|pay)\s+(?:in\s+)?(?:eth|sol|bnb|xrp|ltc)\b/i,
  /加密货币|加密貨幣|虚拟币|虛擬幣|比特币|比特幣|以太坊|泰达币|泰達幣|暗号資産|仮想通貨|ビットコイン|イーサリアム|암호화폐|가상화폐|비트코인|이더리움|\bcriptomonedas?\b/i,
  // Paid game keys / redeem codes
  /\b(?:steam\s*keys?|game\s*keys?|cd[\s-]*keys?|redeem\s*(?:codes?|keys?)|download\s*codes?|license\s*keys?|paid\s*game\s*(?:keys?|copies|codes?)|free\s*copies\s+of\s+(?:my|our|paid)\s+game)\b|\/redeem\b/i,
  /兑换码|兌換碼|激活码|激活碼|游戏\s*key|遊戲\s*key|付费游戏(?:兑换|兌換|key|码|碼|份|激活)|付費遊戲(?:兌換|key|碼|份|激活)|steam\s*(?:key|激活码|激活碼)/i,
  /引き換えコード|引換コード|ゲームキー|有料ゲーム(?:の)?(?:キー|コード|配布)|steam\s*(?:キー|コード)|シリアルコード|プロダクトコード|リディーム/i,
  /리딤\s*코드|교환\s*코드|게임\s*키|유료\s*게임\s*(?:키|코드|증정)|스팀\s*(?:키|코드)|시디키|cd키/i,
  /\b(?:claves?\s+de\s+(?:juego|steam)|c[oó]digos?\s+de\s+(?:canje|descarga|juego)|llaves?\s+de\s+steam|copias?\s+de\s+pago)\b/i,
  // Entry fees / pay-to-enter / off-platform payment or crowdfunding
  /\b(?:entry\s*fees?|registration\s*fees?|submission\s*fees?|buy[\s-]*in|pay\s+to\s+(?:enter|join|participate|submit)|paid\s+(?:entry|admission|registration|ticket)|ticket\s*price|membership\s*fee|patreon|ko-?fi|kickstarter|gofundme|crowdfund(?:ing)?|donate\s+to\s+(?:enter|join|the\s+prize))\b/i,
  /报名费|報名費|参赛费|參賽費|入场费|入場費|付费参赛|付費參賽|收费报名|收費報名|缴纳费用|繳納費用|众筹|眾籌|打赏|打賞/,
  /参加費|エントリー費|登録料|有料参加|課金参加|クラウドファンディング|投げ銭/,
  /참가비|입장료|등록비|유료\s*참가|크라우드펀딩|후원\s*필수/,
  /\b(?:cuota\s+de\s+inscripci[oó]n|tarifa\s+de\s+(?:entrada|participaci[oó]n)|entrada\s+de\s+pago|pagar\s+para\s+(?:participar|entrar|unirse))\b/i,
  // Physical / hardware prizes of real monetary value
  /\b(?:merch(?:andise)?\s*(?:prize|bundle|pack|giveaway)|physical\s*(?:prize|reward|goods|merch)|shipped\s+(?:prize|worldwide)|hardware\s*prize|iphone|ipad|macbook|airpods|nintendo\s*switch|ps5|playstation\s*5|steam\s*deck|gpu\s*prize|rtx\s*\d{4})\b/i,
  /实物奖(?:励|品)?|實物獎(?:勵|品)?|实体奖品|實體獎品|周边邮寄|周邊郵寄|包邮奖品|包郵獎品/,
  /現物賞品|郵送(?:プレゼント|賞品)|物理(?:賞品|景品)/,
  /실물\s*(?:경품|상품|보상)|배송\s*경품/,
  /\b(?:premios?\s+f[ií]sicos?|env[ií]o\s+de\s+premios?|mercanc[ií]a\s+como\s+premio)\b/i,
];

/** Returns a refusal reason if text on a creator-hosted event promises real monetary value or paid entry, or null. */
export function monetaryPrizeProblem(raw) {
  const s = String(raw || '').normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/g, '');
  if (!s.trim()) return null;
  for (const re of MONETARY_PATTERNS) {
    if (re.test(s)) return RULES.monetary;
  }
  return null;
}

/** The event's words against the community rules, links included; creator-hosted events also forbid real-value prizes. */
export function checkWords(s, opts = {}) {
  const official = !!opts.official;
  if (writingProblem(s.title)) throw new JamError(400, RULES.title, 'content');
  if (s.theme && writingProblem(s.theme)) throw new JamError(400, RULES.theme, 'content');
  if (s.description && writingProblem(s.description)) throw new JamError(400, RULES.description, 'content');
  if ((s.criteria || []).some((c) => writingProblem(c))) throw new JamError(400, RULES.criteria, 'content');
  if (!official) {
    const fields = [s.title, s.theme, s.description, ...(s.criteria || [])].filter(Boolean);
    for (const f of fields) {
      const m = monetaryPrizeProblem(f);
      if (m) throw new JamError(400, m, 'monetary_prize');
    }
  }
}

export class JamError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}
const now = () => Date.now();
const parse = (s, d) => { try { const v = JSON.parse(s); return v ?? d; } catch { return d; } };
const line = (s, max) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const text = (s, max) => String(s ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, max);
const rand = (n) => { const a = 'abcdefghjkmnpqrstuvwxyz23456789', b = crypto.getRandomValues(new Uint8Array(n)); return [...b].map((x) => a[x % a.length]).join(''); };
const slugify = (s) => String(s).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
const chunk = (list, n = D1_CHUNK) => { const out = []; for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n)); return out; };

/** SHA-256 hex helper for internal anti-manipulation signals (ip_hash, ua_hash). Never returns raw input. */
async function sha256Hex(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Deterministic unit float in (0, 1] from string seed (FNV-1a + Mulberry32 step). */
function hash01(seed) {
  let h = 2166136261 >>> 0;
  const s = String(seed || '');
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  h = (h + 0x6D2B79F5) >>> 0;
  let t = Math.imul(h ^ (h >>> 15), 1 | h);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return (((t ^ (t >>> 14)) >>> 0) + 1) / 4294967296;
}

function cleanOfficialRulesUrl(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const s = String(raw).trim();
  if (!s) return null;
  if (s.length > 500) throw new JamError(400, 'official_rules_url is too long.', 'bad_request');
  if (s.startsWith('/') && !s.startsWith('//') && !/[\s<>"'`]/.test(s)) return s;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:') throw new Error('https');
    return u.toString();
  } catch {
    throw new JamError(400, 'official_rules_url must be a relative path or an https:// URL.', 'bad_request');
  }
}

function parseOfficialOptions(raw, kind, official) {
  const askedOfficial = raw.allow_free_entry !== undefined && raw.allow_free_entry !== false && raw.allow_free_entry !== 0
    || (raw.official_rules_url !== undefined && raw.official_rules_url !== null && String(raw.official_rules_url).trim() !== '')
    || (raw.judging_mode !== undefined && raw.judging_mode !== 'community')
    || (raw.audit_hours !== undefined && Number(raw.audit_hours) !== 0)
    || (raw.min_play_seconds !== undefined && Number(raw.min_play_seconds) !== LIMITS.min_play_seconds_default);
  if (!official) {
    if (askedOfficial) throw new JamError(403, 'Only platform-hosted official events can configure official contest rules or judging settings.', 'official_only');
    return { allow_free_entry: 0, judging_mode: 'community', audit_hours: 0, min_play_seconds: LIMITS.min_play_seconds_default, official_rules_url: null };
  }
  const allow_free_entry = raw.allow_free_entry === true || raw.allow_free_entry === 1 ? 1 : 0;
  const judging_mode = raw.judging_mode === undefined || raw.judging_mode === null ? 'community' : String(raw.judging_mode);
  if (!JUDGING_MODES.includes(judging_mode)) throw new JamError(400, `judging_mode must be one of: ${JUDGING_MODES.join(', ')}.`, 'bad_request');
  const audit_hours = raw.audit_hours === undefined || raw.audit_hours === null ? 0 : Math.round(Number(raw.audit_hours));
  if (!Number.isFinite(audit_hours) || audit_hours < 0 || audit_hours > LIMITS.audit_hours_max) {
    throw new JamError(400, `audit_hours must be 0 to ${LIMITS.audit_hours_max}.`, 'bad_request');
  }
  const defaultMinPlay = kind === 'jam' ? LIMITS.official_min_play_seconds_default : LIMITS.min_play_seconds_default;
  const min_play_seconds = raw.min_play_seconds === undefined || raw.min_play_seconds === null ? defaultMinPlay : Math.round(Number(raw.min_play_seconds));
  if (!Number.isFinite(min_play_seconds) || min_play_seconds < 0 || min_play_seconds > LIMITS.min_play_seconds_max) {
    throw new JamError(400, `min_play_seconds must be 0 to ${LIMITS.min_play_seconds_max}.`, 'bad_request');
  }
  const official_rules_url = cleanOfficialRulesUrl(raw.official_rules_url);
  return { allow_free_entry, judging_mode, audit_hours, min_play_seconds, official_rules_url };
}

/** Minimum verified PlayClock seconds required to vote in this jam (default 30 community, 120 official). */
export function minPlaySecondsOf(j) {
  if (j && j.min_play_seconds !== undefined && j.min_play_seconds !== null) {
    return Math.max(0, Math.round(Number(j.min_play_seconds) || 0));
  }
  return j?.featured && j?.kind === 'jam' ? LIMITS.official_min_play_seconds_default : LIMITS.min_play_seconds_default;
}

/**
 * Where an event is now: upcoming, entries, voting, auditing, jury_review, results (jams, strictly gated on
 * results_status === 'frozen'), running/ended (festivals), cancelled.
 */
export function phaseOf(j, t = now()) {
  if (j.status === 'cancelled') return 'cancelled';
  if (t < j.starts_at) return 'upcoming';
  if (j.kind === 'festival') return t < j.ends_at ? 'running' : 'ended';
  if (t < j.ends_at) return 'entries';
  if (t < j.voting_ends_at) return 'voting';
  if (j.results_status === 'frozen') return 'results';
  return j.results_status === 'jury_review' ? 'jury_review' : 'auditing';
}
const entriesOpen = (j, t) => { const ph = phaseOf(j, t); return j.kind === 'festival' ? ph === 'upcoming' || ph === 'running' : ph === 'entries'; };

/**
 * Whether an event is an official prize event (requiring direct project-owner action on the web, never collaborators
 * or MCP). All official jams (featured = 1, kind = 'jam') and any official festival carrying creator value prizes qualify.
 */
export async function isOfficialPrizeEvent(db, j) {
  if (!j || !j.featured) return false;
  if (j.kind === 'jam') return true;
  const row = await db.prepare("SELECT 1 AS x FROM jam_prizes WHERE jam_id = ? AND recipient_role = 'creator' AND kind != 'badge' LIMIT 1").bind(j.id).first();
  return !!row;
}

async function isProjectMember(db, projectId, uid) {
  if (!projectId || !uid) return false;
  return !!(await db.prepare('SELECT 1 AS x FROM project_members WHERE project_id = ? AND user_id = ? LIMIT 1').bind(projectId, uid).first());
}

/** Whether uid is the project owner or a collaborator holding the `publish` permission (admin or perms.publish = true). */
async function canPublishProject(db, p, uid) {
  if (!p || !uid) return false;
  if (p.owner_id === uid) return true;
  const m = await db.prepare('SELECT role, perms FROM project_members WHERE project_id = ? AND user_id = ?').bind(p.id, uid).first();
  if (!m) return false;
  if (m.role === 'admin') return true;
  if (m.role === 'member') return parse(m.perms, {})?.publish === true;
  return false;
}

/** The host's input → a cleaned event, or a JamError. Times are unix ms. opts: { official?: boolean, requirePledge?: boolean }. */
export function cleanSetup(raw = {}, t = now(), opts = {}) {
  const official = !!opts.official;
  if (!official && opts.requirePledge && raw.non_monetary_pledge !== true) {
    throw new JamError(400, 'Confirm that this event is free to enter and offers no cash, gift cards, paid game keys, or items of real monetary value.', 'pledge_required');
  }
  const kind = raw.kind === 'festival' ? 'festival' : 'jam';
  const title = line(raw.title, LIMITS.title);
  if (!title) throw new JamError(400, 'Give it a title.', 'bad_request');
  const starts = Math.round(Number(raw.starts_at)), ends = Math.round(Number(raw.ends_at));
  if (!Number.isFinite(starts) || starts < t - 5 * 60_000) throw new JamError(400, 'starts_at must be now or later.', 'bad_request');
  if (!Number.isFinite(ends) || ends - starts < LIMITS.min_hours * HOUR) throw new JamError(400, 'ends_at must be at least an hour after starts_at.', 'bad_request');
  const officialOpts = parseOfficialOptions(raw, kind, official);
  const out = { kind, title, description: text(raw.description, LIMITS.description) || null, starts_at: starts, ends_at: ends, ...officialOpts };
  const done = (s) => {
    checkWords(s, { official });
    const lang = sourceLang(raw.lang, [s.title, s.theme, s.description, ...(s.criteria || [])].filter(Boolean).join('\n'));
    return { ...s, lang, region: raw.region === 'local' ? regionOf(lang).join(',') : '' };
  };
  if (kind === 'festival') {
    if (ends - starts > LIMITS.festival_days_max * DAY) throw new JamError(400, `A festival lasts at most ${LIMITS.festival_days_max} days.`, 'bad_request');
    return done({ ...out, theme: null, criteria: [], new_only: 0, voting_ends_at: null });
  }
  if (ends - starts > LIMITS.entry_days_max * DAY) throw new JamError(400, `Entries can stay open at most ${LIMITS.entry_days_max} days.`, 'bad_request');
  const voting = Math.round(Number(raw.voting_ends_at ?? ends + 7 * DAY));
  if (!(voting - ends >= LIMITS.min_hours * HOUR) || voting - ends > LIMITS.voting_days_max * DAY) throw new JamError(400, `voting_ends_at must be 1 hour to ${LIMITS.voting_days_max} days after ends_at.`, 'bad_request');
  const theme = line(raw.theme, LIMITS.theme);
  if (!theme) throw new JamError(400, 'A jam needs a theme. It stays hidden until the jam starts.', 'bad_request');
  const list = Array.isArray(raw.criteria) && raw.criteria.length ? raw.criteria : DEFAULT_CRITERIA;
  const criteria = [...new Set(list.map((c) => line(c, LIMITS.criterion)).filter(Boolean))];
  if (!criteria.length || criteria.length > LIMITS.criteria) throw new JamError(400, `Give 1 to ${LIMITS.criteria} criteria.`, 'bad_request');
  return done({ ...out, theme, criteria, new_only: raw.new_only === false ? 0 : 1, voting_ends_at: voting });
}

async function hostOf(db, uid, t) {
  return db.prepare("SELECT id, name, role FROM users WHERE id = ? AND status = 'active' AND (role = 'admin' OR (creator = 1 AND (creator_plan IS NOT 'term' OR COALESCE(creator_until, 0) > ?)))").bind(uid, t).first();
}

/** Hosts a jam or festival. Returns the event row. */
export async function hostJam(db, uid, raw, t = now()) {
  const host = uid ? await hostOf(db, uid, t) : null;
  if (!host) throw new JamError(403, 'Hosting a jam needs a creator license.', 'not_creator');
  const admin = host.role === 'admin';
  const s = cleanSetup(raw, t, { official: admin, requirePledge: !admin });
  if (!admin) {
    const open = (await db.prepare("SELECT COUNT(*) AS n FROM jams WHERE host_id = ? AND status = 'active' AND COALESCE(voting_ends_at, ends_at) > ?").bind(uid, t).first())?.n || 0;
    if (open >= LIMITS.open_per_host) throw new JamError(409, `You can host at most ${LIMITS.open_per_host} events that have not ended.`, 'too_many');
  }
  const row = {
    id: 'jam_' + rand(10), slug: `${slugify(s.title) || 'jam'}-${rand(4)}`, host_id: uid, ...s,
    criteria: JSON.stringify(s.criteria), featured: admin ? 1 : 0, status: 'active', results_status: 'open',
    results_frozen_at: null, results_frozen_by: null, created_at: t,
  };
  await db.prepare(`INSERT INTO jams (
      id, slug, host_id, kind, title, theme, description, criteria, new_only, starts_at, ends_at, voting_ends_at,
      featured, status, created_at, lang, region,
      allow_free_entry, judging_mode, audit_hours, min_play_seconds, official_rules_url, results_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open')`)
    .bind(
      row.id, row.slug, uid, row.kind, row.title, row.theme, row.description, row.criteria, row.new_only, row.starts_at, row.ends_at, row.voting_ends_at,
      row.featured, 'active', t, row.lang, row.region,
      row.allow_free_entry, row.judging_mode, row.audit_hours, row.min_play_seconds, row.official_rules_url,
    ).run();
  return row;
}

/** Updates an event's editable text/settings; enforces non-monetary rules on creator-hosted events (featured = 0). */
export async function updateJam(db, j, user, raw = {}, t = now()) {
  const admin = user?.role === 'admin';
  if (!admin && user?.id !== j.host_id) throw new JamError(403, 'Only the host can edit it.', 'forbidden');
  if (j.status === 'cancelled') throw new JamError(409, 'This event is cancelled.', 'cancelled');
  const ph = phaseOf(j, t);
  if (!admin && (ph === 'results' || ph === 'ended' || ph === 'auditing' || ph === 'jury_review')) {
    throw new JamError(409, 'It can no longer be edited.', 'ended');
  }
  const official = !!j.featured && admin;
  const nextTitle = raw.title !== undefined ? line(raw.title, LIMITS.title) : j.title;
  if (!nextTitle) throw new JamError(400, 'Give it a title.', 'bad_request');
  const nextDesc = raw.description !== undefined ? (text(raw.description, LIMITS.description) || null) : j.description;
  let nextTheme = j.theme;
  if (raw.theme !== undefined && j.kind === 'jam') {
    if (ph !== 'upcoming' && !admin) throw new JamError(409, 'The theme cannot be changed once the jam starts.', 'started');
    nextTheme = line(raw.theme, LIMITS.theme);
    if (!nextTheme) throw new JamError(400, 'A jam needs a theme.', 'bad_request');
  }
  let nextCriteria = parse(j.criteria, []);
  if (raw.criteria !== undefined && j.kind === 'jam') {
    if (ph !== 'upcoming' && ph !== 'entries' && !admin) throw new JamError(409, 'Criteria cannot be changed once voting starts.', 'voting');
    const list = Array.isArray(raw.criteria) ? raw.criteria : [];
    nextCriteria = [...new Set(list.map((c) => line(c, LIMITS.criterion)).filter(Boolean))];
    if (!nextCriteria.length || nextCriteria.length > LIMITS.criteria) throw new JamError(400, `Give 1 to ${LIMITS.criteria} criteria.`, 'bad_request');
  }
  const officialPatch = parseOfficialOptions({
    allow_free_entry: raw.allow_free_entry !== undefined ? raw.allow_free_entry : (official ? j.allow_free_entry : undefined),
    judging_mode: raw.judging_mode !== undefined ? raw.judging_mode : (official ? j.judging_mode : undefined),
    audit_hours: raw.audit_hours !== undefined ? raw.audit_hours : (official ? j.audit_hours : undefined),
    min_play_seconds: raw.min_play_seconds !== undefined ? raw.min_play_seconds : (official ? j.min_play_seconds : undefined),
    official_rules_url: raw.official_rules_url !== undefined ? raw.official_rules_url : (official ? j.official_rules_url : undefined),
  }, j.kind, official);
  checkWords({ title: nextTitle, theme: nextTheme, description: nextDesc, criteria: nextCriteria }, { official: !!j.featured });
  await db.prepare(`UPDATE jams SET title = ?, theme = ?, description = ?, criteria = ?,
      allow_free_entry = ?, judging_mode = ?, audit_hours = ?, min_play_seconds = ?, official_rules_url = ?
      WHERE id = ?`)
    .bind(
      nextTitle, nextTheme, nextDesc, JSON.stringify(nextCriteria),
      official ? officialPatch.allow_free_entry : (j.allow_free_entry || 0),
      official ? officialPatch.judging_mode : (j.judging_mode || 'community'),
      official ? officialPatch.audit_hours : (j.audit_hours || 0),
      official ? officialPatch.min_play_seconds : minPlaySecondsOf(j),
      official ? officialPatch.official_rules_url : (j.official_rules_url || null),
      j.id,
    ).run();
  return bySlug(db, j.slug);
}

export async function bySlug(db, slug) {
  if (!/^[a-z0-9-]{3,60}$/.test(String(slug || ''))) return null;
  return db.prepare('SELECT j.*, u.name AS host_name FROM jams j LEFT JOIN users u ON u.id = j.host_id WHERE j.slug = ?').bind(slug).first();
}

/** Cancels an event: its host before voting closes, or an admin at any time. */
export async function cancelJam(db, j, user, t = now()) {
  const admin = user?.role === 'admin';
  if (!admin && user?.id !== j.host_id) throw new JamError(403, 'Only the host can cancel it.', 'forbidden');
  const ph = phaseOf(j, t);
  if (!admin && (ph === 'results' || ph === 'ended' || ph === 'auditing' || ph === 'jury_review')) throw new JamError(409, 'It has already ended.', 'ended');
  // Once results are frozen and awards stand, cancelling would leave given prizes beside a cancelled event (review
  // 2026-12-19 C8): the awards are revoked one by one first. The check is in the write, so a freeze cannot slip between.
  const r = await db.prepare(`UPDATE jams SET status = 'cancelled' WHERE id = ?1 AND NOT (results_status = 'frozen'
      AND EXISTS (SELECT 1 FROM jam_awards WHERE jam_id = ?1 AND status NOT IN ('revoked', 'expired')))`).bind(j.id).run();
  if (!r.meta?.changes && (await db.prepare("SELECT 1 AS x FROM jams WHERE id = ? AND status != 'cancelled'").bind(j.id).first())) {
    throw new JamError(409, 'Its results are frozen and its awards stand. Revoke the awards before cancelling it.', 'results_frozen');
  }
  return { ok: true };
}

/** What anyone may see of an event: the theme only once it starts (or to its host). */
export function publicView(j, viewer, t = now()) {
  const phase = phaseOf(j, t), host = !!viewer && viewer === j.host_id;
  return {
    id: j.id, slug: j.slug, kind: j.kind, title: j.title, description: j.description,
    theme: phase === 'upcoming' && !host ? null : j.theme, theme_hidden: phase === 'upcoming' && !!j.theme && !host,
    criteria: parse(j.criteria, []), new_only: !!j.new_only, starts_at: j.starts_at, ends_at: j.ends_at, voting_ends_at: j.voting_ends_at,
    featured: !!j.featured, host: { id: j.host_id, name: j.host_name || 'Deleted account' }, phase, is_host: host,
    lang: j.lang || null, region: j.region ? String(j.region).split(',') : [],
    allow_free_entry: !!j.allow_free_entry,
    judging_mode: j.judging_mode || 'community',
    audit_hours: Number(j.audit_hours) || 0,
    min_play_seconds: minPlaySecondsOf(j),
    official_rules_url: j.official_rules_url || null,
    results_status: j.results_status || 'open',
    results_frozen_at: j.results_frozen_at ?? null,
  };
}

/**
 * Events for the jams page: running, auditing/jury_review and upcoming first, then the latest finished. who: the visitor
 * ({ lang, id, role }); a region's events are left out for visitors outside it (visibleTo). Without who, every event is listed.
 */
export async function listJams(db, t = now(), who) {
  let rows = (await db.prepare(`SELECT j.*, u.name AS host_name,
        (SELECT COUNT(*) FROM jam_entries e WHERE e.jam_id = j.id AND e.disqualified_at IS NULL) AS entries
      FROM jams j LEFT JOIN users u ON u.id = j.host_id
      WHERE j.status = 'active' AND COALESCE(j.results_frozen_at, j.voting_ends_at, j.ends_at) > ?1 - 60 * 86400000
      ORDER BY j.featured DESC, j.starts_at ASC LIMIT 100`).bind(t).all()).results;
  if (who) {
    const entered = who.id && rows.some((j) => j.region) ? new Set((await db.prepare('SELECT DISTINCT jam_id FROM jam_entries WHERE user_id = ?').bind(who.id).all()).results.map((r) => r.jam_id)) : undefined;
    rows = rows.filter((j) => visibleTo(j, { ...who, entered }));
  }
  const view = (j) => ({ ...publicView(j, who?.id ?? null, t), entries: j.entries });
  const done = (j) => ['results', 'ended'].includes(phaseOf(j, t));
  return { current: rows.filter((j) => !done(j)).map(view), past: rows.filter(done).sort((a, b) => b.ends_at - a.ends_at).slice(0, 20).map(view) };
}

/** Enters a game into a jam or festival. p: the project row. */
export async function submit(db, j, uid, p, t = now()) {
  if (!uid) throw new JamError(401, 'Sign in first.', 'unauthenticated');
  if (!entriesOpen(j, t)) throw new JamError(409, j.kind === 'festival' ? 'This festival has ended.' : 'Entries are not open.', 'closed');
  if (!p || p.status === 'removed') throw new JamError(404, 'Enter one of your own games.', 'not_found');
  const officialPrize = await isOfficialPrizeEvent(db, j);
  if (p.owner_id !== uid) {
    const member = await isProjectMember(db, p.id, uid);
    if (!member) throw new JamError(404, 'Enter one of your own games.', 'not_found');
    if (officialPrize) throw new JamError(403, 'Only the project owner can enter an official prize event.', 'owner_only');
    if (!(await canPublishProject(db, p, uid))) throw new JamError(403, 'Entering this game needs the publish permission on the project.', 'forbidden');
  }
  if (p.hidden_at) throw new JamError(409, 'This game is hidden from the store.', 'hidden');
  if ((Number(p.age) || 0) >= 18) throw new JamError(409, 'Adults-only games cannot be entered.', 'mature');
  if (j.kind === 'jam' && (Number(p.price_cents) || 0) > 0) {
    throw new JamError(409, 'Game jam entries must be free games.', 'paid');
  }
  const soon = !!p.coming_soon_at && !p.published_at && p.status !== 'live';
  if (!(p.status === 'live' && p.live_version) && !(j.kind === 'festival' && soon)) {
    throw new JamError(409, j.kind === 'festival' ? 'Enter a live game, or one with its coming soon page up.' : 'Publish the game first: voters play the live version.', 'not_live');
  }
  if (j.kind === 'jam' && j.new_only && p.created_at < j.starts_at) {
    throw new JamError(409, 'This jam takes only games made for it: the project has to be created after the jam started.', 'too_old');
  }
  if (await db.prepare('SELECT 1 AS x FROM jam_entries WHERE jam_id = ? AND project_id = ?').bind(j.id, p.id).first()) return { entered: true };
  // Entry cap & ownership record always attribute to the project owner (p.owner_id), even when a collaborator submits.
  const ownerId = p.owner_id;
  const mine = (await db.prepare('SELECT COUNT(*) AS n FROM jam_entries WHERE jam_id = ? AND user_id = ?').bind(j.id, ownerId).first())?.n || 0;
  if (mine >= LIMITS.entries_per_creator) throw new JamError(409, `At most ${LIMITS.entries_per_creator} entries per creator.`, 'too_many');
  const members = (await db.prepare('SELECT user_id FROM project_members WHERE project_id = ?').bind(p.id).all()).results.map((r) => r.user_id);
  const lockedMembers = JSON.stringify([...new Set([ownerId, ...members])].sort());
  // A game jam takes free games only: the entry is written only while the game is still free, so a price change racing
  // this entry cannot leave a paid game in the jam (review 2026-12-20; the price write checks the entries the same way).
  const freeOnly = j.kind === 'jam' ? 1 : 0;
  const ins = await db.prepare(`INSERT INTO jam_entries (jam_id, project_id, user_id, version, submitted_at, locked_members_json)
      SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE ?7 = 0 OR EXISTS (SELECT 1 FROM projects WHERE id = ?2 AND COALESCE(price_cents, 0) = 0) ON CONFLICT DO NOTHING`)
    .bind(j.id, p.id, ownerId, p.live_version || null, t, lockedMembers, freeOnly).run();
  if (freeOnly && !ins?.meta?.changes && !(await db.prepare('SELECT 1 AS x FROM jam_entries WHERE jam_id = ? AND project_id = ?').bind(j.id, p.id).first())) {
    throw new JamError(409, 'Game jam entries must be free games.', 'paid');
  }
  return { entered: true };
}

/**
 * Snapshots current live_version and team members onto every unlocked entry of a jam at submission close (`t >= ends_at`).
 * Idempotent: once `locked_version` is set, re-running will not overwrite it. Merges submit-time and close-time members.
 */
export async function lockEntriesAtClose(db, jOrId, t = now(), opts = {}) {
  const j = typeof jOrId === 'string' ? await db.prepare('SELECT * FROM jams WHERE id = ?').bind(jOrId).first() : jOrId;
  if (!j || j.status === 'cancelled') return { locked: 0 };
  if (!opts.force && t < j.ends_at) return { locked: 0 };
  const rows = (await db.prepare(`SELECT e.project_id, e.user_id, e.version, e.locked_version, e.locked_members_json, p.owner_id, p.live_version
      FROM jam_entries e JOIN projects p ON p.id = e.project_id
      WHERE e.jam_id = ? AND e.disqualified_at IS NULL AND (e.locked_version IS NULL OR e.locked_members_json IS NULL)`).bind(j.id).all()).results;
  if (!rows.length) return { locked: 0 };
  const memberMap = new Map();
  for (const part of chunk(rows.map((r) => r.project_id))) {
    const mRows = (await db.prepare(`SELECT project_id, user_id FROM project_members WHERE project_id IN (${part.map(() => '?').join(',')})`).bind(...part).all()).results;
    for (const m of mRows) {
      if (!memberMap.has(m.project_id)) memberMap.set(m.project_id, []);
      memberMap.get(m.project_id).push(m.user_id);
    }
  }
  const stmts = rows.map((r) => {
    const prev = Array.isArray(parse(r.locked_members_json, null)) ? parse(r.locked_members_json, []) : [];
    const merged = [...new Set([...prev, r.owner_id, r.user_id, ...(memberMap.get(r.project_id) || [])].filter(Boolean))].sort();
    const ver = r.locked_version ?? r.live_version ?? r.version ?? null;
    return db.prepare('UPDATE jam_entries SET locked_version = COALESCE(locked_version, ?1), locked_members_json = ?2 WHERE jam_id = ?3 AND project_id = ?4')
      .bind(ver, JSON.stringify(merged), j.id, r.project_id);
  });
  for (const part of chunk(stmts)) await db.batch(part);
  return { locked: rows.length };
}

/**
 * Withdraws an entry while entries are open. Matches submit() permissions (owner-only for official prize events,
 * owner or publish collaborator for community/non-prize events). Revokes any bound jam_publish_passes row; free games
 * (price_cents === 0) stay live since publishing free games needs no creator license (owner decision 2026-12-17).
 */
export async function withdraw(db, j, uid, pid, t = now()) {
  if (!uid) throw new JamError(401, 'Sign in first.', 'unauthenticated');
  if (!entriesOpen(j, t)) throw new JamError(409, 'Entries can be withdrawn only while they are open.', 'closed');
  const entry = await db.prepare(`SELECT e.user_id AS entrant_id, e.disqualified_at, p.id, p.owner_id, p.status, p.live_version, p.price_cents
      FROM jam_entries e JOIN projects p ON p.id = e.project_id
      WHERE e.jam_id = ? AND e.project_id = ?`).bind(j.id, pid).first();
  if (!entry) throw new JamError(404, 'No such entry of yours.', 'not_found');
  const officialPrize = await isOfficialPrizeEvent(db, j);
  if (entry.owner_id !== uid && entry.entrant_id !== uid) {
    const member = await isProjectMember(db, entry.id, uid);
    if (!member) throw new JamError(404, 'No such entry of yours.', 'not_found');
    if (officialPrize) throw new JamError(403, 'Only the project owner can withdraw from an official prize event.', 'owner_only');
    if (!(await canPublishProject(db, entry, uid))) throw new JamError(403, 'Withdrawing this game needs the publish permission on the project.', 'forbidden');
  }
  // a disqualification lives on the entry row: withdrawing would delete it and entering again would start clean
  // (review 2026-12-20 F4), so a disqualified entry stays as it is until an admin lifts it
  if (entry.disqualified_at != null) throw new JamError(409, 'This entry was disqualified, so it cannot be withdrawn. Contact the platform if you think this is wrong.', 'disqualified');
  const pass = await db.prepare("SELECT id, status FROM jam_publish_passes WHERE jam_id = ? AND project_id = ? AND status IN ('bound', 'consumed') LIMIT 1")
    .bind(j.id, pid).first();
  if (pass) {
    const owner = await db.prepare('SELECT role, creator, creator_plan, creator_until FROM users WHERE id = ?').bind(entry.owner_id).first();
    const hasLicense = !!owner && (owner.role === 'admin' || (owner.creator === 1 && (owner.creator_plan !== 'term' || (Number(owner.creator_until) || 0) > t)));
    if ((Number(entry.price_cents) || 0) > 0 && !hasLicense) {
      const stmts = [
        db.prepare('DELETE FROM jam_entries WHERE jam_id = ? AND project_id = ?').bind(j.id, pid),
        db.prepare("UPDATE projects SET status = 'offline', owners_only = 0, updated_at = ? WHERE id = ? AND status = 'live'").bind(t, pid),
        db.prepare("UPDATE jam_publish_passes SET status = 'revoked', project_id = NULL WHERE id = ? AND status IN ('bound', 'consumed')").bind(pass.id),
      ];
      if (entry.status === 'live') {
        stmts.push(db.prepare("INSERT INTO events (project_id, kind, detail, version, actor, created_at) VALUES (?, 'offline', ?, ?, ?, ?)")
          .bind(pid, 'Withdrawn from official jam without an active creator license: taken offline.', entry.live_version || null, uid, t));
      }
      await db.batch(stmts);
      return { entered: false, unpublished: entry.status === 'live', pass_revoked: pass.id };
    }
    await db.batch([
      db.prepare('DELETE FROM jam_entries WHERE jam_id = ? AND project_id = ?').bind(j.id, pid),
      db.prepare("UPDATE jam_publish_passes SET status = 'revoked', project_id = NULL WHERE id = ? AND status IN ('bound', 'consumed')").bind(pass.id),
    ]);
    return { entered: false, unpublished: false, pass_revoked: pass.id };
  }
  const r = await db.prepare('DELETE FROM jam_entries WHERE jam_id = ? AND project_id = ?').bind(j.id, pid).run();
  if (!r.meta?.changes) throw new JamError(404, 'No such entry of yours.', 'not_found');
  return { entered: false };
}

async function trustedJamVoter(db, j, uid, t) {
  if (!(await trustedVoter(db, uid, t))) return { ok: false, message: VOTER_WAIT };
  if (!j.featured) return { ok: true };
  // Official jams require stronger sybil resistance (Report §6.3): admin, paid buyer, >= 14d verified account,
  // or >= 5 minutes of verified live play across >= 2 games outside this jam.
  const u = await db.prepare(`SELECT u.role, u.created_at, u.email_verified_at,
      EXISTS (SELECT 1 FROM purchases p WHERE p.user_id = u.id AND p.status = 'paid' AND p.price_cents > 0) AS bought
    FROM users u WHERE u.id = ? AND u.status = 'active'`).bind(uid).first();
  if (!u) return { ok: false, message: OFFICIAL_VOTER_WAIT };
  if (u.role === 'admin' || !!u.bought) return { ok: true };
  if (u.email_verified_at && t - u.created_at >= OFFICIAL_VOTER_MIN_AGE_MS) return { ok: true };
  if (u.email_verified_at) {
    const other = await db.prepare(`SELECT COUNT(DISTINCT p.project_id) AS games, COALESCE(SUM(p.seconds), 0) AS secs
        FROM plays p WHERE p.user_id = ?1 AND p.env = 'live' AND p.kind != 'verify' AND p.counted = 1
          AND p.project_id NOT IN (SELECT project_id FROM jam_entries WHERE jam_id = ?2)`).bind(uid, j.id).first();
    if ((Number(other?.games) || 0) >= OFFICIAL_VOTER_OTHER_GAMES_MIN && (Number(other?.secs) || 0) >= OFFICIAL_VOTER_OTHER_SECONDS_MIN) {
      return { ok: true };
    }
  }
  return { ok: false, message: OFFICIAL_VOTER_WAIT };
}

/**
 * js13k 3-stage voting phase:
 *   - 'early' (first 25% of voting): rewards punctual submissions (submitted_at ASC)
 *   - 'mid'   (middle window): random + reciprocal karma blend
 *   - 'final' (last 48h, capped to 25% on short jams): fewest votes first so every good entry clears the floor
 */
export function votingStageOf(j, t = now()) {
  const start = Number(j.ends_at) || 0, end = Number(j.voting_ends_at) || 0, span = end - start;
  if (!(span > 0)) return 'mid';
  if (t < start + span * 0.25) return 'early';
  const finalWindow = span >= 96 * HOUR ? 48 * HOUR : Math.min(48 * HOUR, span * 0.25);
  if (t >= end - finalWindow) return 'final';
  return 'mid';
}

/** Sorts entries during voting using the js13k 3-stage schedule. Pure & deterministic per (jam, viewer). */
export function sortVotingEntries(entries, j, opts = {}) {
  const t = opts.t ?? now();
  const stage = opts.stage || votingStageOf(j, t);
  const viewerKey = String(opts.viewerId || 'anon');
  const karmaByUser = opts.karmaByUser instanceof Map ? opts.karmaByUser : new Map(Object.entries(opts.karmaByUser || {}));
  const list = entries.slice();
  if (stage === 'early') {
    return list.sort((a, b) => (a.submitted_at - b.submitted_at) || String(a.game?.id || a.project_id || '').localeCompare(String(b.game?.id || b.project_id || '')));
  }
  if (stage === 'final') {
    return list.sort((a, b) => {
      const dv = (Number(a.voters) || 0) - (Number(b.voters) || 0);
      if (dv !== 0) return dv;
      const pidA = a.game?.id || a.project_id || '', pidB = b.game?.id || b.project_id || '';
      return hash01(`${j.id}:final:${viewerKey}:${pidB}`) - hash01(`${j.id}:final:${viewerKey}:${pidA}`);
    });
  }
  // 'mid': blend deterministic per-viewer randomness (60%) with reciprocal voting karma (40%)
  const score = (e) => {
    const pid = e.game?.id || e.project_id || '';
    const owner = e.entrant || e.game?.owner_id || '';
    const karma = Math.min(1, (Number(karmaByUser.get(owner)) || 0) / 10);
    return 0.6 * hash01(`${j.id}:mid:${viewerKey}:${pid}`) + 0.4 * karma;
  };
  return list.sort((a, b) => score(b) - score(a));
}

/**
 * Mandatory random low-vote warm-up queue for a voter (5 for community jams, 10 for official jams).
 * Uses deterministic Efraimidis-Spirakis weighted sampling (weight = 1 / (1 + voters)) seeded by (jam, voter) so
 * reloading never lets a voter re-roll the queue to target a friend's entry, while biasing toward low-vote games.
 */
export async function warmUpQueue(db, j, viewerId, t = now(), opts = {}) {
  const defaultTarget = j.featured ? LIMITS.warmup_official : LIMITS.warmup_community;
  const target = Math.max(1, Math.min(LIMITS.warmup_official, Math.round(Number(opts.target ?? defaultTarget))));
  if (!viewerId || j.kind !== 'jam') return { required: 0, completed: 0, remaining: 0, unlocked: true, queue: [] };
  const rows = (await db.prepare(`SELECT e.project_id, e.user_id AS entrant, e.submitted_at, e.locked_members_json,
        p.owner_id, p.slug, p.title, p.cover_key, u.name AS author,
        (SELECT COUNT(DISTINCT v.voter_id) FROM jam_votes v JOIN users vu ON vu.id = v.voter_id AND vu.status = 'active'
         WHERE v.jam_id = e.jam_id AND v.project_id = e.project_id) AS voters
      FROM jam_entries e JOIN projects p ON p.id = e.project_id JOIN users u ON u.id = p.owner_id
      WHERE e.jam_id = ? AND e.disqualified_at IS NULL AND p.status != 'removed' AND p.hidden_at IS NULL
        AND COALESCE(p.age, 0) < 18 AND u.status = 'active'`).bind(j.id).all()).results;
  const memberSet = new Set(
    (await db.prepare('SELECT project_id FROM project_members WHERE user_id = ?').bind(viewerId).all()).results.map((r) => r.project_id),
  );
  const votedSet = new Set(
    (await db.prepare('SELECT DISTINCT project_id FROM jam_votes WHERE jam_id = ? AND voter_id = ?').bind(j.id, viewerId).all()).results.map((r) => r.project_id),
  );
  const eligible = rows.filter((r) => {
    if (r.owner_id === viewerId || r.entrant === viewerId || memberSet.has(r.project_id)) return false;
    const locked = parse(r.locked_members_json, []);
    if (Array.isArray(locked) && locked.includes(viewerId)) return false;
    return true;
  });
  const required = Math.min(target, eligible.length);
  const completed = eligible.filter((r) => votedSet.has(r.project_id)).length;
  const remaining = Math.max(0, required - completed);
  const unlocked = remaining === 0;
  // Deterministic low-vote weighted draw: u^(1 + voters) puts 0-vote entries at highest priority while varying per voter.
  const unvoted = eligible
    .filter((r) => !votedSet.has(r.project_id))
    .map((r) => ({ r, key: Math.pow(hash01(`${j.id}:warmup:${viewerId}:${r.project_id}`), 1 + (Number(r.voters) || 0)) }))
    .sort((a, b) => b.key - a.key)
    .slice(0, remaining)
    .map(({ r }) => ({
      project_id: r.project_id, slug: r.slug, title: r.title, author: r.author,
      cover_key: r.cover_key ?? null, voters: Number(r.voters) || 0, submitted_at: r.submitted_at,
    }));
  return { required, completed: Math.min(completed, required), remaining, unlocked, queue: unvoted };
}

/**
 * A voter's scores for one entry: { criterion: 1..5 } covering every criterion.
 * Optional meta: { ip, ua, ipHash, uaHash, ip_hash, ua_hash, enforceWarmUp } — ip/ua are SHA-256 hashed before storage
 * and never returned publicly.
 */
export async function vote(db, j, uid, pid, scores, t = now(), meta = {}) {
  if (!uid) throw new JamError(401, 'Sign in to vote.', 'unauthenticated');
  if (j.kind !== 'jam' || phaseOf(j, t) !== 'voting') throw new JamError(409, 'Voting is not open.', 'closed');
  const e = await db.prepare(`SELECT e.user_id, e.locked_members_json, p.owner_id, p.status, p.hidden_at, p.age, u.status AS owner_status
      FROM jam_entries e JOIN projects p ON p.id = e.project_id JOIN users u ON u.id = p.owner_id
      WHERE e.jam_id = ? AND e.project_id = ? AND e.disqualified_at IS NULL`).bind(j.id, pid).first();
  if (!e || e.status === 'removed' || e.hidden_at || (Number(e.age) || 0) >= 18 || e.owner_status !== 'active') {
    throw new JamError(404, 'No such entry.', 'not_found');
  }
  const lockedMembers = parse(e.locked_members_json, []);
  const wasLockedMember = Array.isArray(lockedMembers) && lockedMembers.includes(uid);
  const isMember = !!(await db.prepare('SELECT 1 AS x FROM project_members WHERE project_id = ? AND user_id = ? LIMIT 1').bind(pid, uid).first());
  if (e.user_id === uid || e.owner_id === uid || isMember || wasLockedMember) {
    throw new JamError(403, 'You cannot vote on your own entry.', 'own_entry');
  }
  if (meta?.enforceWarmUp) {
    const alreadyVotedThis = !!(await db.prepare('SELECT 1 AS x FROM jam_votes WHERE jam_id = ? AND project_id = ? AND voter_id = ? LIMIT 1').bind(j.id, pid, uid).first());
    if (!alreadyVotedThis) {
      const q = await warmUpQueue(db, j, uid, t);
      if (!q.unlocked && !q.queue.some((item) => item.project_id === pid)) {
        throw new JamError(403, `Complete your ${q.required}-game random warm-up queue before voting on specific entries (${q.completed}/${q.required} done).`, 'warmup_required');
      }
    }
  }
  const minPlay = minPlaySecondsOf(j);
  const playRow = await db.prepare(
    "SELECT COALESCE(SUM(seconds), 0) AS total_seconds, COALESCE(MAX(counted), 0) AS has_counted FROM plays WHERE user_id = ? AND project_id = ? AND env = 'live' AND kind != 'verify'",
  ).bind(uid, pid).first();
  const hasCounted = !!(playRow && Number(playRow.has_counted) === 1);
  const rawSeconds = Math.max(0, Math.round(Number(playRow?.total_seconds) || 0));
  const playSeconds = hasCounted ? (rawSeconds > 0 ? rawSeconds : LIMITS.min_play_seconds_default) : 0;
  if (!hasCounted || playSeconds < minPlay) {
    throw new JamError(
      403,
      minPlay > LIMITS.min_play_seconds_default
        ? `Play the game for at least ${minPlay} seconds before you vote on it.`
        : 'Play the game before you vote on it.',
      'not_played',
    );
  }
  const trust = await trustedJamVoter(db, j, uid, t);
  if (!trust.ok) throw new JamError(403, trust.message, 'new_account');   // audit D8 + official sybil gate
  const criteria = parse(j.criteria, []), out = {};
  for (const c of criteria) {
    const v = Math.round(Number(scores?.[c]));
    if (!(v >= 1 && v <= 5)) throw new JamError(400, `Score every criterion from 1 to 5 (missing: ${c}).`, 'bad_request');
    out[c] = v;
  }
  // The network and browser are kept as the sign-in records keep them (src/auth.ts ipHash, src/risk.ts uaHashOf), so the
  // freeze audit can compare a vote with the entry team's sign-ins (review 2026-12-20 F9). The caller hashes the network
  // with the platform's key; a raw address is never stored, not even as a plain hash.
  const ipHash = (meta?.ip_hash || meta?.ipHash) ? String(meta.ip_hash || meta.ipHash).trim().slice(0, 128) : null;
  const uaHash = (meta?.ua_hash || meta?.uaHash) ? String(meta.ua_hash || meta.uaHash).trim().slice(0, 128) : (await sha256Hex(meta?.ua))?.slice(0, 16) ?? null;
  await db.batch(criteria.map((c) => db.prepare(`INSERT INTO jam_votes (jam_id, project_id, voter_id, criterion, score, at, ip_hash, ua_hash, play_seconds)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (jam_id, project_id, voter_id, criterion)
      DO UPDATE SET score = excluded.score, at = excluded.at,
        ip_hash = COALESCE(excluded.ip_hash, jam_votes.ip_hash),
        ua_hash = COALESCE(excluded.ua_hash, jam_votes.ua_hash),
        play_seconds = MAX(jam_votes.play_seconds, excluded.play_seconds)`)
    .bind(j.id, pid, uid, c, out[c], t, ipHash || null, uaHash || null, playSeconds)));
  return { ok: true, scores: out };
}

/** Public prize list for an event (safe for store/event pages; never exposes internal secrets).
 * @param {any} db @param {string} jamId @param {string | null} [lang] */
export async function prizesOf(db, jamId, lang = null) {
  const rows = (await db.prepare('SELECT * FROM jam_prizes WHERE jam_id = ? ORDER BY track ASC, rank_from ASC, rank_to ASC, created_at ASC').bind(jamId).all()).results;
  return rows.map((r) => {
    const labels = parse(r.label_i18n, {});
    const cfg = parse(r.config_json, {});
    const label = (lang && labels?.[lang]) || labels?.en || Object.values(labels || {}).find((v) => typeof v === 'string' && v) || r.slot_key;
    return {
      id: r.id, jam_id: r.jam_id, slot_key: r.slot_key, track: r.track, recipient_role: r.recipient_role,
      rank_from: r.rank_from, rank_to: r.rank_to, kind: r.kind, label, label_i18n: labels,
      amount_pence: Number(r.amount_pence) || 0, config: cfg,
    };
  });
}

/**
 * Frozen results snapshot for a jam (multi-criteria scores and per-track ranks).
 * Strictly returns null unless `j.results_status === 'frozen'`. Never returns internal audit_flags or flagged_voters.
 */
export async function frozenSnapshotOf(db, j) {
  if (!j || j.results_status !== 'frozen') return null;
  const rows = (await db.prepare(`SELECT s.jam_id, s.project_id, s.owner_id, s.frozen_version, s.raw_voters, s.valid_voters,
        s.community_raw, s.community_bayes, s.jury_score, s.untrimmed_jury_mean, s.final_score,
        s.criteria_scores_json, s.track_ranks_json, s.telemetry_plays, s.telemetry_seconds, s.rank, s.frozen_at,
        p.slug, p.title, u.name AS author
      FROM jam_results_snapshot s
      LEFT JOIN projects p ON p.id = s.project_id
      LEFT JOIN users u ON u.id = s.owner_id
      WHERE s.jam_id = ?
      ORDER BY (s.rank IS NULL) ASC, s.rank ASC, COALESCE(s.final_score, s.community_bayes, 0) DESC, s.valid_voters DESC`).bind(j.id).all()).results;
  return rows.map((r) => ({
    jam_id: r.jam_id, project_id: r.project_id, slug: r.slug || null, title: r.title || null,
    owner_id: r.owner_id, author: r.author || 'Deleted account', frozen_version: r.frozen_version ?? null,
    raw_voters: Number(r.raw_voters) || 0, valid_voters: Number(r.valid_voters) || 0,
    community_raw: r.community_raw ?? null, community_bayes: r.community_bayes ?? null,
    jury_score: r.jury_score ?? null, untrimmed_jury_mean: r.untrimmed_jury_mean ?? null,
    final_score: r.final_score ?? null,
    criteria_scores: parse(r.criteria_scores_json, {}),
    track_ranks: parse(r.track_ranks_json, {}),
    telemetry_plays: Number(r.telemetry_plays) || 0, telemetry_seconds: Number(r.telemetry_seconds) || 0,
    rank: r.rank ?? null, frozen_at: r.frozen_at,
  }));
}

function shapeBadge(r, lang = null) {
  const labels = parse(r.label_i18n, {});
  const cfg = parse(r.award_config || r.prize_config, {});
  const label = (lang && labels?.[lang]) || labels?.en || Object.values(labels || {}).find((v) => typeof v === 'string' && v) || r.slot_key;
  return {
    award_id: r.id, jam_id: r.jam_id, jam_slug: r.jam_slug, jam_title: r.jam_title, jam_kind: r.jam_kind,
    official: !!r.jam_featured, project_id: r.project_id ?? null, user_id: r.user_id,
    recipient_role: r.recipient_role, track: r.track, rank: r.rank ?? null, kind: r.kind,
    badge_key: cfg?.badge_key || r.slot_key, label, label_i18n: labels, fulfilled_at: r.fulfilled_at ?? r.created_at,
  };
}

const BADGE_SELECT = `SELECT a.id, a.jam_id, a.project_id, a.user_id, a.recipient_role, a.rank, a.kind, a.fulfilled_at, a.created_at,
    a.config_json AS award_config, pr.slot_key, pr.track, pr.label_i18n, pr.config_json AS prize_config,
    j.slug AS jam_slug, j.title AS jam_title, j.kind AS jam_kind, j.featured AS jam_featured
  FROM jam_awards a
  JOIN jam_prizes pr ON pr.id = a.prize_id
  JOIN jams j ON j.id = a.jam_id`;

/** Public fulfilled awards/badges for a single jam, keyed by project_id (and player awards when project_id IS NULL).
 * @param {any} db @param {string} jamId @param {string | null} [lang] */
export async function badgesForJam(db, jamId, lang = null) {
  const rows = (await db.prepare(`${BADGE_SELECT}
      WHERE a.jam_id = ? AND a.status IN ('fulfilled', 'fallback_fulfilled') AND j.status != 'cancelled'
      ORDER BY (a.rank IS NULL) ASC, a.rank ASC, a.created_at ASC`).bind(jamId).all()).results;
  return rows.map((r) => shapeBadge(r, lang));
}

/** Public fulfilled awards/badges for one game (/g/:slug).
 * @param {any} db @param {string} projectId @param {string | null} [lang] */
export async function badgesForProject(db, projectId, lang = null) {
  if (!projectId) return [];
  const rows = (await db.prepare(`${BADGE_SELECT}
      WHERE a.project_id = ? AND a.status IN ('fulfilled', 'fallback_fulfilled') AND j.status != 'cancelled'
      ORDER BY j.featured DESC, (a.rank IS NULL) ASC, a.rank ASC, a.created_at DESC`).bind(projectId).all()).results;
  return rows.map((r) => shapeBadge(r, lang));
}

/** Public fulfilled awards/badges for a batch of games (GameTile / shelves), D1-chunked. Returns Map<projectId, Badge[]>.
 * @param {any} db @param {string[]} projectIds @param {string | null} [lang] */
export async function badgesForProjects(db, projectIds, lang = null) {
  const out = new Map();
  const ids = [...new Set((projectIds || []).filter(Boolean))];
  if (!ids.length) return out;
  for (const part of chunk(ids)) {
    const rows = (await db.prepare(`${BADGE_SELECT}
        WHERE a.project_id IN (${part.map(() => '?').join(',')})
          AND a.status IN ('fulfilled', 'fallback_fulfilled') AND j.status != 'cancelled'
        ORDER BY j.featured DESC, (a.rank IS NULL) ASC, a.rank ASC, a.created_at DESC`).bind(...part).all()).results;
    for (const r of rows) {
      if (!out.has(r.project_id)) out.set(r.project_id, []);
      out.get(r.project_id).push(shapeBadge(r, lang));
    }
  }
  return out;
}

/** Public fulfilled awards/badges for a user (creator awards + 13+ player explorer/critic badges for /u/:id and /creator/:id).
 * @param {any} db @param {string} userId @param {string | null} [lang] */
export async function badgesForUser(db, userId, lang = null) {
  if (!userId) return [];
  const rows = (await db.prepare(`${BADGE_SELECT}
      WHERE a.user_id = ? AND a.status IN ('fulfilled', 'fallback_fulfilled') AND j.status != 'cancelled'
      ORDER BY j.featured DESC, a.created_at DESC`).bind(userId).all()).results;
  return rows.map((r) => shapeBadge(r, lang));
}

/**
 * The entries with their games. During voting each carries the viewer's own scores and whether they played long enough;
 * during auditing/jury_review no scores or ranks are ever exposed; once frozen (`results_status = 'frozen'`), reads
 * from `jam_results_snapshot` (multi-criteria scores, track ranks, badges) with a frozen-only fallback.
 */
export async function entriesOf(db, j, viewer, t = now(), opts = {}) {
  const phase = phaseOf(j, t), criteria = parse(j.criteria, []);
  const rows = (await db.prepare(`SELECT p.*, u.name AS author, e.submitted_at, e.user_id AS entrant, e.locked_version,
        (SELECT COUNT(DISTINCT v.voter_id) FROM jam_votes v JOIN users vu ON vu.id = v.voter_id AND vu.status = 'active' WHERE v.jam_id = e.jam_id AND v.project_id = e.project_id) AS voters
      FROM jam_entries e JOIN projects p ON p.id = e.project_id JOIN users u ON u.id = p.owner_id
      WHERE e.jam_id = ? AND e.disqualified_at IS NULL AND p.status != 'removed' AND p.hidden_at IS NULL AND COALESCE(p.age, 0) < 18 AND u.status = 'active'
      ORDER BY e.submitted_at`).bind(j.id).all()).results;
  const mine = viewer && phase === 'voting' ? (await db.prepare('SELECT project_id, criterion, score FROM jam_votes WHERE jam_id = ? AND voter_id = ?').bind(j.id, viewer).all()).results : [];
  const played = new Set();
  if (viewer && phase === 'voting' && rows.length) {
    const minPlay = minPlaySecondsOf(j);
    for (const part of chunk(rows.map((r) => r.id))) {
      const pRows = (await db.prepare(`SELECT project_id, COALESCE(SUM(seconds), 0) AS total_seconds, COALESCE(MAX(counted), 0) AS has_counted
          FROM plays WHERE user_id = ? AND env = 'live' AND kind != 'verify' AND project_id IN (${part.map(() => '?').join(',')})
          GROUP BY project_id`).bind(viewer, ...part).all()).results;
      for (const pr of pRows) {
        const hasCounted = Number(pr.has_counted) === 1;
        const rawSecs = Math.max(0, Math.round(Number(pr.total_seconds) || 0));
        const effSecs = hasCounted ? (rawSecs > 0 ? rawSecs : LIMITS.min_play_seconds_default) : 0;
        if (hasCounted && effSecs >= minPlay) played.add(pr.project_id);
      }
    }
  }
  if (phase === 'results') {
    const snapRows = await frozenSnapshotOf(db, j);
    const jamBadges = await badgesForJam(db, j.id, opts.lang || null);
    const badgeMap = new Map();
    for (const b of jamBadges) {
      if (!b.project_id) continue;
      if (!badgeMap.has(b.project_id)) badgeMap.set(b.project_id, []);
      badgeMap.get(b.project_id).push(b);
    }
    if (snapRows && snapRows.length) {
      const snapMap = new Map(snapRows.map((s) => [s.project_id, s]));
      const list = rows.map((r) => {
        const s = snapMap.get(r.id);
        const overall = s ? (s.final_score ?? s.community_bayes ?? s.community_raw ?? null) : null;
        return {
          game: r, entrant: r.entrant, submitted_at: r.submitted_at,
          voters: s ? s.valid_voters : r.voters,
          mine: !!viewer && r.entrant === viewer,
          frozen_version: s?.frozen_version ?? r.locked_version ?? null,
          scores: s ? s.criteria_scores : {},
          overall: overall !== null ? Math.round(Number(overall) * 100) / 100 : null,
          community_bayes: s?.community_bayes ?? null,
          jury_score: s?.jury_score ?? null,
          final_score: s?.final_score ?? null,
          track_ranks: s ? s.track_ranks : {},
          rank: s ? s.rank : null,
          badges: badgeMap.get(r.id) || [],
        };
      });
      const ranked = list.filter((x) => x.rank != null).sort((a, b) => a.rank - b.rank);
      const rest = list.filter((x) => x.rank == null);
      return [...ranked, ...rest];
    }
    // Frozen fallback when results_status = 'frozen' without jam_results_snapshot rows
    const avgs = new Map();
    const a = (await db.prepare(`SELECT jv.project_id, jv.criterion, AVG(jv.score) AS avg
        FROM jam_votes jv JOIN users vu ON vu.id = jv.voter_id AND vu.status = 'active'
        WHERE jv.jam_id = ? GROUP BY jv.project_id, jv.criterion`).bind(j.id).all()).results;
    for (const r of a) { const m = avgs.get(r.project_id) || {}; m[r.criterion] = Math.round(r.avg * 100) / 100; avgs.set(r.project_id, m); }
    const list = rows.map((r) => {
      const m = avgs.get(r.id) || {}, vals = criteria.map((c) => m[c]).filter((x) => x != null);
      return {
        game: r, entrant: r.entrant, submitted_at: r.submitted_at, voters: r.voters, mine: !!viewer && r.entrant === viewer,
        scores: m, overall: vals.length ? Math.round((vals.reduce((x, y) => x + y, 0) / vals.length) * 100) / 100 : null,
        track_ranks: {}, badges: badgeMap.get(r.id) || [],
      };
    });
    const ranked = list.filter((x) => x.voters >= LIMITS.min_votes && x.overall != null).sort((a, b) => b.overall - a.overall || b.voters - a.voters);
    ranked.forEach((x, i) => { x.rank = i + 1; });
    const rest = list.filter((x) => !ranked.includes(x)).map((x) => ({ ...x, rank: null }));
    return [...ranked, ...rest];
  }
  const list = rows.map((r) => {
    const base = { game: r, entrant: r.entrant, submitted_at: r.submitted_at, voters: r.voters, mine: !!viewer && r.entrant === viewer };
    if (phase === 'voting') {
      const s = Object.fromEntries(mine.filter((m) => m.project_id === r.id).map((m) => [m.criterion, m.score]));
      return { ...base, my_scores: Object.keys(s).length ? s : null, played: played.has(r.id) };
    }
    return base;
  });
  if (phase === 'voting' && ((j.featured && j.kind === 'jam' && opts.sort !== 'submitted') || opts.sort === 'js13k')) {
    const stage = votingStageOf(j, t);
    let karmaByUser = new Map();
    if (stage === 'mid' && list.length) {
      const owners = [...new Set(list.map((e) => e.entrant).filter(Boolean))];
      for (const part of chunk(owners)) {
        const kRows = (await db.prepare(`SELECT voter_id, COUNT(DISTINCT project_id) AS n FROM jam_votes
            WHERE jam_id = ? AND voter_id IN (${part.map(() => '?').join(',')}) GROUP BY voter_id`).bind(j.id, ...part).all()).results;
        for (const kr of kRows) karmaByUser.set(kr.voter_id, Number(kr.n) || 0);
      }
    }
    return sortVotingEntries(list, j, { viewerId: viewer, karmaByUser, t, stage });
  }
  return list;
}

/**
 * The featured official event for the store's home shelf (null when none): includes currently active AND upcoming
 * (within 14 days) official jams & festivals, even when entry_count === 0 so Play home promotes pre-launch and newly
 * opened events. Prefers active events over upcoming ones.
 */
/** @param {any} db @param {number} [t] @param {number} [limit] @param {string | null} [lang] */
export async function featuredNow(db, t = now(), limit = 12, lang = null) {
  const j = await db.prepare(`SELECT j.*, u.name AS host_name,
        (SELECT COUNT(*) FROM jam_entries e JOIN projects p ON p.id = e.project_id JOIN users pu ON pu.id = p.owner_id
         WHERE e.jam_id = j.id AND e.disqualified_at IS NULL AND p.status != 'removed' AND p.hidden_at IS NULL AND COALESCE(p.age, 0) < 18 AND pu.status = 'active') AS entry_count
      FROM jams j LEFT JOIN users u ON u.id = j.host_id
      WHERE j.status = 'active' AND j.featured = 1
        AND j.starts_at <= ?1 + ?3
        AND COALESCE(j.voting_ends_at, j.ends_at) > ?1
        AND (j.region = '' OR instr(',' || j.region || ',', ?2) > 0)
      ORDER BY CASE WHEN j.starts_at <= ?1 THEN 0 ELSE 1 END ASC,
               CASE WHEN j.starts_at <= ?1 THEN -j.starts_at ELSE j.starts_at END ASC
      LIMIT 1`).bind(t, LANGS.includes(lang) ? `,${lang},` : '#', LIMITS.featured_upcoming_days * DAY).first();
  if (!j) return null;
  const games = (await db.prepare(`SELECT p.*, u.name AS author FROM jam_entries e JOIN projects p ON p.id = e.project_id JOIN users u ON u.id = p.owner_id
      WHERE e.jam_id = ? AND e.disqualified_at IS NULL AND p.status != 'removed' AND p.hidden_at IS NULL AND COALESCE(p.age, 0) < 18 AND u.status = 'active'
      ORDER BY p.plays DESC LIMIT ?`).bind(j.id, limit).all()).results;
  const entryCount = Number(j.entry_count) || games.length;
  return { jam: { ...publicView(j, null, t), entries: entryCount }, games, entry_count: entryCount };
}

/**
 * Tells entrants when a jam's voting opens and when its frozen results are out, once each (for the scheduled job).
 * Uses COALESCE(results_frozen_at, voting_ends_at) for the 48h lookback so jams taking >48h in audit/jury never drop
 * results notifications, and strictly gates results on results_status = 'frozen' so auditing/jury_review never re-fire
 * jam_voting or leak early results. Returns the notifications written.
 */
export async function phaseNotices(db, t = now()) {
  const due = (await db.prepare(`SELECT * FROM jams WHERE status = 'active' AND kind = 'jam' AND ends_at <= ?1
      AND COALESCE(results_frozen_at, voting_ends_at) > ?1 - 2 * 86400000
      AND (
        (voting_ends_at > ?1 AND noticed NOT LIKE '%voting%')
        OR (voting_ends_at <= ?1 AND results_status = 'frozen' AND noticed NOT LIKE '%results%')
      ) LIMIT 20`).bind(t).all()).results;
  let n = 0;
  for (const j of due) {
    const phase = phaseOf(j, t);
    if (phase !== 'voting' && phase !== 'results') continue;
    const kind = phase === 'results' ? 'jam_results' : 'jam_voting';
    // the title in every language it was translated into, so each entrant reads it in theirs (jam_title: the original)
    const titles = Object.fromEntries((await db.prepare("SELECT lang, title FROM jam_i18n WHERE jam_id = ? AND status = 'ready' AND title IS NOT NULL").bind(j.id).all()).results.map((r) => [r.lang, r.title]));
    if (LANGS.includes(j.lang)) titles[j.lang] = j.title;
    const r = await db.prepare(`INSERT INTO notifications (user_id, kind, actor_id, data, created_at)
        SELECT e.user_id, ?1, ?2, json_object('project', e.project_id, 'jam', ?3, 'jam_title', ?4, 'jam_titles', json(?7)), ?5
        FROM jam_entries e JOIN users u ON u.id = e.user_id AND u.status = 'active'
        WHERE e.jam_id = ?6 AND e.disqualified_at IS NULL`)
      .bind(kind, j.host_id, j.slug, j.title, t, j.id, JSON.stringify(titles)).run();
    n += r.meta?.changes || 0;
    await db.prepare('UPDATE jams SET noticed = ? WHERE id = ?').bind(phase === 'results' ? 'voting,results' : 'voting', j.id).run();
  }
  return n;
}

/**
 * The viewer's games for the entry picker: the ones that can enter, and the rest with the reason they cannot yet
 * (reason codes: owner_only, hidden, mature, paid, too_old, not_live). Reflects collaboration `publish`
 * permissions for non-prize events, owner-only rules for official prize events, and free-only rules for all jams.
 */
export async function entryOptions(db, j, uid) {
  const officialPrize = await isOfficialPrizeEvent(db, j);
  const freeEntryOnly = j.kind === 'jam';
  const rows = (await db.prepare(`SELECT p.id, p.owner_id, p.slug, p.title, p.status, p.live_version, p.coming_soon_at,
        p.published_at, p.created_at, p.age, p.hidden_at, p.price_cents,
        m.role AS member_role, m.perms AS member_perms
      FROM projects p
      LEFT JOIN project_members m ON m.project_id = p.id AND m.user_id = ?1
      WHERE p.status != 'removed'
        AND (p.owner_id = ?1 OR m.user_id IS NOT NULL)
        AND p.id NOT IN (SELECT project_id FROM jam_entries WHERE jam_id = ?2)
      ORDER BY p.updated_at DESC LIMIT 50`).bind(uid, j.id).all()).results;
  const eligible = [], blocked = [];
  for (const p of rows) {
    const isOwner = p.owner_id === uid;
    const hasPublish = isOwner || p.member_role === 'admin' || (p.member_role === 'member' && parse(p.member_perms, {})?.publish === true);
    if (!isOwner && !hasPublish) continue;
    const reason = (officialPrize && !isOwner) ? 'owner_only'
      : p.hidden_at ? 'hidden'
      : (Number(p.age) || 0) >= 18 ? 'mature'
      : (freeEntryOnly && (Number(p.price_cents) || 0) > 0) ? 'paid'
      : (j.kind === 'jam' && j.new_only && p.created_at < j.starts_at) ? 'too_old'
      : !((p.status === 'live' && p.live_version) || (j.kind === 'festival' && p.coming_soon_at && !p.published_at)) ? 'not_live' : null;
    (reason ? blocked : eligible).push({ id: p.id, slug: p.slug, title: p.title, ...(reason ? { reason } : {}) });
  }
  const mine = (await db.prepare('SELECT COUNT(*) AS n FROM jam_entries WHERE jam_id = ? AND user_id = ?').bind(j.id, uid).first())?.n || 0;
  return { eligible, blocked, entered: Number(mine), max: LIMITS.entries_per_creator, owner_only: officialPrize, free_entry_only: freeEntryOnly };
}
export async function eligibleGames(db, j, uid) { return (await entryOptions(db, j, uid)).eligible.map(({ id, slug, title }) => ({ id, slug, title })); }

/**
 * Files a moderation report about a jam or festival into the existing `social_reports` queue (triaged by admin & AI).
 * Snapshots the event's title/description at report time so editing or deleting later preserves evidence.
 */
export async function reportJam(db, j, reporterId, reason, detail = '', t = now()) {
  if (!reporterId) throw new JamError(401, 'Sign in to report an event.', 'unauthenticated');
  if (!j) throw new JamError(404, 'No such event.', 'not_found');
  if (reporterId === j.host_id) throw new JamError(400, 'You cannot report your own event.', 'self');
  if (!JAM_REPORT_REASONS.includes(reason)) {
    throw new JamError(400, `reason must be one of: ${JAM_REPORT_REASONS.join(', ')}.`, 'bad_request');
  }
  const open = await db.prepare("SELECT id FROM social_reports WHERE reporter_id = ? AND target_id = ? AND status = 'open' AND created_at > ? AND context LIKE ? LIMIT 1")
    .bind(reporterId, j.host_id, t - DAY, `%"jam_id":"${j.id}"%`).first();
  if (open) return { ok: true, id: open.id, already: true };
  const id = 'jrep_' + rand(10);
  const ctx = JSON.stringify({
    kind: 'jam_report', jam_id: j.id, jam_slug: j.slug, jam_title: j.title, jam_kind: j.kind,
    featured: !!j.featured, description: j.description || '',
  });
  await db.prepare('INSERT INTO social_reports (id, reporter_id, target_id, reason, detail, context, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(id, reporterId, j.host_id, reason, text(detail, LIMITS.report_detail_max), ctx, t).run();
  return { ok: true, id };
}

/** Lists moderation reports filed against a specific jam (for admins). */
export async function jamReportsOf(db, jamId) {
  const rows = (await db.prepare(`SELECT r.id, r.reporter_id, r.target_id, r.reason, r.detail, r.context, r.status, r.created_at, r.handled_by, r.handled_at
      FROM social_reports r WHERE r.context LIKE ? ORDER BY r.created_at DESC LIMIT 100`).bind(`%"jam_id":"${jamId}"%`).all()).results;
  return rows.map((r) => ({ ...r, context: parse(r.context, {}) }));
}
