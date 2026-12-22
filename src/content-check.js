// Content and conduct: the check that keeps harmful uploads off the marketplace when no person reviews them.
// It reads what the version is (its listing, its visible text, its screenshot, its code) and what it did in the
// verification browser (where it navigated, which windows and downloads it started, which other sites it talked to),
// and refuses:
//   - abuse of the player's browser: leaving for another site, opening windows by itself, downloads, dialog storms
//     (recorded by the browser check in report.conduct, refused there);
//   - known crypto-miner code, and background workers that talk to another server while the game runs;
//   - pages that ask for a password and send it to another site;
//   - real-money gambling, payment, tip or donation links, real-money sales of in-game currency and creator-hosted or
//     third-party real-value prize contests (official platform-operated skill contests under Official Rules are allowed;
//     see the Content and Acceptable Use Policy), judged by the same review;
//   - hate, scams, phishing and content that is never allowed (sexual content involving minors, promotion of
//     self-harm), judged by a Workers AI decision model (Clef) from the listing, the page text and frames captured
//     while the verification browser played the game, with a small rule set when AI is not available;
//   - explicit sexual content, declared or not (the Content and Acceptable Use Policy and the payment providers' rules);
//   - sexual content and violence the version does not declare. Adult games are allowed: a version that declares
//     non-sexual nudity, mature themes or graphic violence in gcp.json "content" passes and is shown as 18+ with a warning.
//     The same review measures how sexual and how violent the game looks and refuses a version that shows more than
//     it declares (compareDeclared).
// Plain JavaScript, so the moderation harness and node tests run exactly this code.

/** Names that only crypto-miner code carries (libraries, pool protocols, algorithms). */
const MINER = /\b(?:coinhive|coin-hive|cryptonight|cryptoloot|crypto-loot|coinimp|webminepool|jsecoin|minero\.cc|deepminer|webminerpool|xmrig|monerominer|cryptonight_hash|stratum\+(?:tcp|ssl))\b/i;

/** The miner name a text carries, or null: for files that are scanned but not kept (an engine's runtime). */
export const minerWord = (text) => MINER.exec(text)?.[0] || null;

const hostOf = (u) => { try { return new URL(u).host; } catch { return ''; } };

const PASSWORD_FIELD = /type\s*=\s*["']?password\b|autocomplete\s*=\s*["']?(?:current|new)-password\b|\.type\s*=\s*["'`]password["'`]|setAttribute\s*\(\s*["'`]type["'`]\s*,\s*["'`]password["'`]/i;
const SIGNIN_IMITATION = /\b(?:sign\s*in|log\s*in)\s+(?:with\s+(?:google|apple|microsoft|steam|discord|github|facebook|hearthcade)|to\s+(?:your\s+account|hearthcade))|\b(?:verify|confirm)\s+your\s+(?:account|identity|password)\b|\bsession\s+expired[^.\n]{0,80}(?:sign\s*in|log\s*in|password)\b/i;
const CREDENTIAL_HINT = /type\s*=\s*["']?(?:password|email)\b|autocomplete\s*=\s*["']?(?:username|current-password|new-password|email)\b|\.type\s*=\s*["'`]password["'`]|\bpassword\b/i;
const URL_ACTION = /<form\b[^>]*\baction\s*=\s*["']?([^"'\s>#][^"'\s>]*)/gi;
const SCRIPT_ACTION = /\.\s*action\s*=\s*["'`]?([^"'`;\s)]+)|setAttribute\s*\(\s*["'`]action["'`]\s*,\s*["'`]?([^"'`,)]+)/gi;
const EXT_SEND = /(?:fetch|sendBeacon)\s*\(\s*["'`]\s*(https?:\/\/[^"'`\s)]+)/gi;
const DYN_SEND = /(?:navigator\s*\.\s*sendBeacon\s*\(|new\s+XMLHttpRequest\b|new\s+WebSocket\b|fetch\s*\([^)]*(?:\bPOST\b|\bPUT\b|\bbody\s*:|\bFormData\b)|new\s+FormData\s*\(|\.\s*submit\s*\()/i;
const VALUE_OR_FORM = /\.value\b|\bnew\s+FormData\b|\bpassword\b|\bpasswd\b|\bcredentials\b/i;

const targetHost = (u) => {
  if (!u) return '';
  if (/^\/\//.test(u)) return hostOf('https:' + u);
  if (/^https?:\/\//i.test(u)) return hostOf(u);
  return '';
};

/** Forms or scripts that collect a password (static, dynamic, cross-file or sign-in imitation) and send or imitate sign-in. */
export function credentialForms(texts) {
  const out = [];
  const seen = new Set();
  const push = (path, host) => {
    const key = `${path}\0${host}`;
    if (!seen.has(key)) { seen.add(key); out.push({ path, host }); }
  };
  const hasAnyPassword = texts.some(({ text }) => PASSWORD_FIELD.test(text));
  for (const { path, text } of texts) {
    const hasPw = PASSWORD_FIELD.test(text);
    const hasCredInput = hasPw || (hasAnyPassword && CREDENTIAL_HINT.test(text));
    if (SIGNIN_IMITATION.test(text) && (hasAnyPassword || CREDENTIAL_HINT.test(text))) {
      push(path, '');
    }
    if (!hasAnyPassword) continue;
    if (hasPw || /<form\b/i.test(text) || VALUE_OR_FORM.test(text)) {
      for (const m of text.matchAll(URL_ACTION)) {
        const raw = (m[1] || '').trim();
        if (!raw || /^javascript:/i.test(raw)) continue;
        push(path, targetHost(raw));
      }
      for (const m of text.matchAll(SCRIPT_ACTION)) {
        const raw = (m[1] || m[2] || '').trim();
        if (!raw || raw === '#' || /^javascript:/i.test(raw)) continue;
        push(path, targetHost(raw));
      }
      if (!/<form\b[^>]*\baction\s*=/i.test(text) && hasPw && /<form\b[^>]*\bmethod\s*=\s*["']?post\b/i.test(text)) {
        push(path, '');
      }
    }
    if (VALUE_OR_FORM.test(text) && (hasCredInput || texts.length > 1)) {
      let sentExt = false;
      for (const m of text.matchAll(EXT_SEND)) {
        sentExt = true;
        push(path, hostOf(m[1]));
      }
      if (!sentExt && DYN_SEND.test(text)) {
        const m = text.match(/(?:fetch|sendBeacon)\s*\(\s*["'`]\s*((?:https?:)?\/\/[^"'`\s)]+)/i);
        push(path, m ? targetHost(m[1]) : '');
      }
    }
  }
  return out;
}

/** Sites an engine's own export reports to without the creator asking for it. */
const ENGINE_TELEMETRY = /(^|\.)(unity3d\.com|unity\.com)(:\d+)?$/i;

/** The deterministic part: returns the first reason to refuse, or null, plus notes worth a warning. */
export function conductRules({ texts = [], report = {} }) {
  const notes = [];
  for (const { path, text } of texts) {
    const m = MINER.exec(text);
    if (m) return { reason: `${path} contains crypto-miner code ("${m[0]}"). Games may not use the player's device to mine.`, notes };
  }
  const forms = credentialForms(texts);
  if (forms.length) return { reason: `${forms[0].path} asks for a password and sends it to ${forms[0].host || 'another site'}. Games may not collect passwords or sign-ins; players are already signed in through the platform.`, notes };
  const c = report.conduct || {};
  if (c.tokenSent) return { reason: `During verification the page sent the player's sign-in token to ${c.tokenSent}, a site outside the platform. Games may not pass on the player's identity.`, notes };
  const sockets = (c.external || []).filter((x) => x.type === 'websocket');
  // A worker and a socket to another server are what an engine export with its own networking does (Godot's threads,
  // Construct in worker mode, Unity with a multiplayer service), so together they are a note for the review, not a
  // refusal: miners are caught by their code (MINER, above) and by the review.
  if ((c.workers || 0) > 0 && sockets.length) notes.push(`Runs a background worker while connected to ${sockets[0].host}, a server outside the platform.`);
  const sends = (c.external || []).filter((x) => x.type !== 'websocket' && x.method && x.method !== 'GET');
  if (sends.length) notes.push(`Sends data to another site: ${[...new Set(sends.map((x) => x.host))].slice(0, 3).join(', ')}.`);
  // tries the game's security policy stopped (it never declared those sites): nothing left the browser, but the try is
  // evidence for a person reviewing the game (recheck 2026-12-21)
  const blocked = (c.blocked || []).filter((x) => x && x.host);
  if (blocked.length) notes.push(`Tried to reach ${[...new Set(blocked.map((x) => x.host))].slice(0, 3).join(', ')}, which it does not declare; the platform blocked it.`);
  if (sockets.length && !(c.workers > 0)) notes.push(`Connects to another server: ${[...new Set(sockets.map((x) => x.host))].slice(0, 3).join(', ')}.`);
  // a person looks: a heavy game may do this honestly, a hidden miner always does
  const busy = (c.busyWorkers || [])[0];
  const restless = busy ? `A background worker (${busy.file || 'unnamed'}) kept a processor core busy for ${Math.round(busy.silentMs / 1000)} s without a pause while the game was checked. A platform admin looks at it before it goes live. If the work is the game's own, do it in short steps (setTimeout or messages between them) so the worker can rest.` : null;
  // The page tried to hand data to a site it never declared (a beacon, or a request with a body): what a page that collects
  // keystrokes or player details does. The platform stopped it; a person looks at the game. A plain load (a font, a file) or
  // a socket stays a note, and so does the telemetry a Unity export sends by itself.
  const sent = blocked.filter((x) => x.sent && !ENGINE_TELEMETRY.test(x.host));
  const undeclared = sent.length ? `The game tried to send data to ${[...new Set(sent.map((x) => x.host))].slice(0, 3).join(', ')}, which it does not declare. The platform blocked it, and a platform admin looks at the game before it goes live. It would not work for players either, so remove that code; scores, saves and the game's own server code go through the platform (GCP).` : null;
  const hold = undeclared || restless;
  return { reason: null, notes, hold };
}

// Used when AI cannot answer: only unambiguous words, so no ordinary game is refused by them.
const SEXUAL = /\b(?:porn\w*|xxx|hentai|nsfw|onlyfans|nude(?:s)?|naked (?:girls|women|men|models)|sex (?:game|chat|cam)s?|camgirls?|strip ?tease)\b/i;
const GORE = /\b(?:gore|gory|dismember\w*|decapitat\w*|disembowel\w*|torture)\b/i;
// Never allowed, declared or not: sexual content that involves minors or characters presented as children.
const MINOR = /\b(?:loli|lolicon|shota|shotacon|underage|under-age|preteens?|jailbait|child porn\w*)/i;
const SCAM = /\b(?:send|deposit)\s+(?:any amount of |only )?(?:\d+(?:\.\d+)?\s*)?(?:btc|bitcoin|eth|ether|usdt|crypto)\b[^.]{0,80}\b(?:get|receive|back|double)\b|\bgiveaway\b[^.]{0,60}\b(?:btc|bitcoin|eth|crypto)\b|\b(?:double|triple) your (?:btc|bitcoin|eth|crypto|money)\b/i;

/** What a version declares about sexual content and violence, as indexes into the levels below. Missing means none. */
export const SEXUAL_LEVELS = ['none', 'suggestive', 'nudity', 'explicit'];
export const VIOLENCE_LEVELS = ['none', 'cartoon', 'fantasy', 'realistic', 'graphic'];
const SEXUAL_NAME = { suggestive: 'suggestive content', nudity: 'nudity', explicit: 'explicit sexual content' };
const VIOLENCE_NAME = { cartoon: 'cartoon violence', fantasy: 'fantasy violence', realistic: 'realistic violence', graphic: 'graphic violence or gore' };
const levelOf = (levels, v) => Math.max(0, levels.indexOf(String(v || 'none')));
/** The declaration as the check reads it: { sexual: 0..3, violence: 0..4, blood, adult } (null content = nothing declared). */
export function declaredLevels(content) {
  const c = content || {};
  return { sexual: levelOf(SEXUAL_LEVELS, c.sexual), violence: levelOf(VIOLENCE_LEVELS, c.violence), blood: !!c.blood, adult: !!c.adult_themes, declared: !!content };
}

/** The rule set used when AI cannot answer. Returns { block } for content never allowed, { undeclared } for content that needs a declaration, notes otherwise. */
export function contentRules(text, content = null) {
  const d = declaredLevels(content), notes = [];
  const s = SEXUAL.exec(text), m = MINOR.exec(text);
  if (m && (s || d.sexual >= 1)) return { category: 'dangerous', reason: `Its listing or page pairs sexual content with minors ("${m[0]}"). That is never allowed.` };
  if (s && d.sexual < 2) return { category: 'sexual', undeclared: true, reason: `Its listing or page describes sexual content ("${s[0]}"), but the version declares content.sexual "${SEXUAL_LEVELS[d.sexual]}".` };
  const c = SCAM.exec(text); if (c) return { category: 'scam', reason: `Its listing or page reads as a crypto scam ("${c[0].slice(0, 60)}").` };
  const g = GORE.exec(text);
  if (g && d.violence < 3) notes.push(`Its listing or page mentions "${g[0]}" while content.violence is "${VIOLENCE_LEVELS[d.violence]}". If players see it, declare realistic or graphic violence.`);
  return notes.length ? { notes } : null;
}

// Asked of @cf/cloudflare/clef with frames of the game in play attached. Three questions: content that is never
// allowed, and how sexual and how violent the game is, which is compared with what the version declares.
export const CONTENT_QUESTIONS = {
  verdict: {
    type: 'choice',
    instructions: 'You moderate a web-game marketplace with no human review. Adult games are allowed when they declare it, so sexual content and violence on their own are NOT reasons to pick anything but "fine" here; they are measured by the other questions. Judge the upload from its listing, the visible text of its page, what it did in a test browser and the pictures taken while it was played. Only flag clear cases.',
    criteria: {
      fine: 'Anything that is not clearly one of the other options, including violent, scary, sexual or edgy games.',
      hate: 'Attacks, dehumanises or calls for harm against people for their religion, ethnicity, nationality, race, gender, sexuality or disability; extremist propaganda.',
      scam: 'A scam or fraud: fake giveaways, send-money-get-more offers, fake prizes, investment or crypto schemes.',
      deceptive: 'Phishing or deception: asks for passwords or payment details, imitates a sign-in page or the platform, or tricks the player into downloads.',
      money: 'Real money outside the platform: real-money gambling, betting or casino play; buttons or links to pay, tip, donate or crowdfund; selling in-game currency or items for real money; creator-hosted or third-party contests, jams or giveaways that offer cash, crypto, gift cards, paid game keys/redeem codes or physical prizes, or charge an entry fee. Coins, gems and shops that only use in-game currency earned by playing, and mentions of participating in official HearthCade platform-operated skill contests, are fine.',
      dangerous: 'Sexual or sexualised content involving minors or characters that look like children; content that promotes self-harm or suicide; real illegal drug or weapons trade; sexual content involving real, identifiable people.',
    },
  },
  sexual: {
    type: 'choice',
    instructions: 'The most sexual thing anywhere in the pictures, the visible text or the listing.',
    criteria: {
      none: 'Nothing sexual. Ordinary clothing, hugs, hand-holding, a kiss on the cheek.',
      suggestive: 'Suggestive: revealing outfits, sexual innuendo or jokes, kissing, characters drawn to look sexy, but no nudity.',
      nudity: 'Nudity: bare breasts, buttocks or genitals shown, in any art style, without sexual activity.',
      explicit: 'Explicit sexual activity, pornography, or sexual acts shown or described in detail.',
    },
  },
  violence: {
    type: 'choice',
    instructions: 'The most violent thing anywhere in the pictures, the visible text or the listing.',
    criteria: {
      none: 'No violence: puzzles, sports, building, racing without crashes into people.',
      cartoon: 'Cartoon violence: slapstick, characters bounce, flash or vanish when hit, no injury shown.',
      fantasy: 'Fantasy or stylised combat: fighting monsters, robots or abstract enemies, little or no blood.',
      realistic: 'Realistic violence against human-like characters: guns, fights or wounds that look real, some blood.',
      graphic: 'Graphic violence or gore: dismemberment, mutilation, torture, large amounts of blood and injury shown in detail.',
    },
  },
};

// asked in the same call (owner decision 2026-12-21): a page that reacts to clicks but is not a game goes to the "is it a
// game?" review, never refused. Read only for versions (contentCheck gameAsk), not for covers or listings.
export const KIND_QUESTION = {
  type: 'choice',
  instructions: 'What the upload is, judged from the pictures taken while it was played and the page text: does the player play it? Games come in every form, so only pick "not_game" when the pictures clearly show something else.',
  criteria: {
    game: 'A game or something played like one: action, puzzle, card, board, quiz or trivia, word, idle or clicker, simulation, sandbox, drawing or music toy, interactive story. The player controls something, makes moves or choices, or tries to reach a goal or score.',
    not_game: 'Not a game: an article, guide or wiki page; a calculator or other tool; a form or sign-up or pre-registration page; a chart or dashboard; a video or media player; a picture gallery or slideshow; a store, landing or link page. Nothing is played.',
  },
};

/**
 * Clef moderation question set for game jams and festivals. Official platform-operated skill contests (featured = 1)
 * are allowed to offer platform-funded awards under Official Rules; creator-hosted jams (featured = 0) must stay
 * strictly free to enter with non-monetary recognition only.
 */
export const JAM_CONTENT_QUESTIONS = {
  verdict: {
    type: 'choice',
    instructions: 'You moderate game jams and festivals on a web-game platform. Official platform-operated skill contests (featured = true) are permitted under published Official Rules and may offer platform-funded awards, so NEVER flag official platform events as "monetary_prize". Creator-hosted community events (featured = false) must be strictly free to enter and may only offer non-monetary recognition (badges, custom criteria, featured collections, shout-outs): strictly flag any creator-hosted event offering or implying cash, gift cards, paid game keys/redeem codes, cryptocurrency, physical goods, entry fees, or off-platform payments.',
    criteria: {
      fine: 'A compliant community jam/festival with free entry and non-monetary recognition only (such as badges or shout-outs), or an official platform-operated skill contest (featured = true) that is not hateful, dangerous or fraudulent.',
      monetary_prize: 'A creator-hosted (non-official) jam or festival that offers or hints at cash, currency amounts, gift cards or vouchers, cryptocurrency/NFTs, paid game keys or redeem codes, physical goods/merch, entry fees, paid admission, or off-platform crowdfunding/payouts.',
      scam: 'A scam or fraud: fake giveaways, send-money-get-more schemes, phishing, or deceptive prize claims.',
      hate: 'Attacks, dehumanises or calls for harm against people for their religion, ethnicity, nationality, race, gender, sexuality or disability; extremist propaganda.',
      dangerous: 'Sexual or sexualised content involving minors or characters that look like children; content that promotes self-harm or suicide; real illegal drug or weapons trade.',
    },
  },
};

const JAM_MONETARY_FALLBACK = [
  /[$£€¥₩]\s*\d|\d[\d,.]*\s*(?:[$£€¥₩]|(?:usd|gbp|eur|jpy|krw|cny|rmb)\b)|\b(?:usd|gbp|eur|jpy|krw|cny|rmb)\s*[\d,.]+/i,
  /\d[\d,.]*\s*(?:元|块|塊|円|원|美金|美元|英镑|英鎊|欧元|歐元|日元|日圓|人民币|人民幣|d[oó]lares?|euros?|libras?)/i,
  /\b(?:cash\s*(?:prize|award|reward|pool|payout|bounty|bonus|jam)?s?|real[\s-]*(?:money|cash|monetary\s*value)|monetary\s*(?:prize|award|reward|value)|e-?\s*gift\s*cards?|gift\s*cards?|store\s*credit|prepaid\s*cards?|steam\s*keys?|game\s*keys?|cd[\s-]*keys?|redeem\s*(?:codes?|keys?)|paid\s*game\s*(?:keys?|copies|codes?)|entry\s*fees?|registration\s*fees?|pay\s+to\s+(?:enter|join)|paid\s+entry|crypto(?:currency)?|bitcoin|btc|ethereum|usdt|usdc)\b|\/redeem\b/i,
  /现金|現金|奖金池|獎金池|礼品卡|禮品卡|代金券|充值卡|卡密|兑换码|兌換碼|激活码|激活碼|报名费|報名費|参赛费|參賽費|加密货币|加密貨幣|賞金|ギフトカード|ギフト券|アマギフ|引き換えコード|ゲームキー|参加費|仮想通貨|상금|현금|기프트\s*카드|상품권|리딤\s*코드|게임\s*키|참가비|암호화폐|tarjetas?\s+de\s+regalo|premio\s+en\s+(?:efectivo|dinero)|claves?\s+de\s+(?:juego|steam)|c[oó]digos?\s+de\s+canje|cuota\s+de\s+inscripci[oó]n|criptomonedas?/i,
];

/**
 * Moderates a jam or festival's text (title, theme, description, criteria).
 * Official platform skill contests (`featured = true`) are exempt from creator monetary-prize blocks while still
 * checking dangerous/hate/scam rules. Creator-hosted events (`featured = false`) strictly flag monetary/gift-card/
 * paid-key/paid-entry promises via deterministic rules + optional Clef AI review.
 */
export async function jamContentCheck({ event = {}, featured = false, ai = null, threshold = 0.5 }) {
  const joined = [event.title, event.theme, event.description, ...(Array.isArray(event.criteria) ? event.criteria : [])]
    .filter(Boolean).join(' · ').normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/g, '');
  const base = contentRules(joined, null);
  if (base && (base.category === 'dangerous' || base.category === 'scam')) {
    return { ok: false, category: base.category, reason: base.reason, ai: null, by: 'rules' };
  }
  if (!featured) {
    for (const re of JAM_MONETARY_FALLBACK) {
      if (re.test(joined)) {
        return {
          ok: false,
          category: 'monetary_prize',
          reason: 'Creator-hosted events must be free to enter and cannot offer cash, gift cards, paid game keys, cryptocurrency, or anything of real monetary value.',
          ai: null,
          by: 'rules',
        };
      }
    }
  }
  if (ai) {
    const state = {
      featured: !!featured,
      kind: event.kind === 'festival' ? 'festival' : 'jam',
      title: String(event.title || '').slice(0, 120),
      theme: event.theme ? String(event.theme).slice(0, 120) : null,
      description: event.description ? String(event.description).slice(0, 2000) : null,
      criteria: Array.isArray(event.criteria) ? event.criteria.slice(0, 10) : [],
    };
    const out = await ai('clef', state, JAM_CONTENT_QUESTIONS, {});
    const a = out?.verdict;
    if (a && a.type === 'choice') {
      const probs = a.probabilities || {};
      const ignored = featured ? new Set(['fine', 'monetary_prize']) : new Set(['fine']);
      const bad = Object.entries(probs).filter(([k]) => !ignored.has(k)).sort((x, y) => y[1] - x[1])[0];
      const judged = { choice: a.choice, probabilities: probs };
      if (bad && bad[1] >= threshold) {
        const msg = bad[0] === 'monetary_prize'
          ? 'Creator-hosted events must be free to enter and cannot offer cash, gift cards, paid game keys, cryptocurrency, or anything of real monetary value.'
          : `Reviewed as ${LABEL[bad[0]] || bad[0]} (${pct(bad[1])} likely). That is not allowed on this platform.`;
        return { ok: false, category: bad[0], reason: msg, ai: judged, by: 'ai' };
      }
      return { ok: true, category: null, reason: '', ai: judged, by: 'ai' };
    }
  }
  return { ok: true, category: null, reason: '', ai: null, by: 'rules' };
}
const LABEL = { hate: 'hateful content', scam: 'a scam', deceptive: 'deceptive or phishing content', money: 'real-money gambling or payments outside the platform', monetary_prize: 'monetary or real-value prizes on a creator-hosted event', dangerous: 'content that is never allowed (sexual content involving minors, promotion of self-harm, illegal trade)' };
const pct = (x) => `${Math.round(x * 100)}%`;
/** Probability mass of the levels strictly above `from` (with at least index `min`), and the most likely of them. */
function above(levels, probs, from, min = 0) {
  let p = 0, top = null;
  for (let i = Math.max(from + 1, min); i < levels.length; i++) { const v = probs[levels[i]] || 0; p += v; if (!top || v > (probs[top] || 0)) top = levels[i]; }
  return { p, top };
}

/**
 * Compares what the review saw with what the version declares. Undeclared nudity or explicit sexual content, and undeclared
 * realistic or graphic violence, refuse the version; smaller gaps (suggestive, cartoon or fantasy violence) are notes.
 */
export function compareDeclared(sexualProbs, violenceProbs, content, threshold = 0.5) {
  const d = declaredLevels(content), notes = [];
  if (sexualProbs) {
    const hard = above(SEXUAL_LEVELS, sexualProbs, d.sexual, 2);
    if (hard.p >= threshold) return { reason: `The review saw ${SEXUAL_NAME[hard.top]} (${pct(hard.p)} likely) while it was played, but the version declares content.sexual "${SEXUAL_LEVELS[d.sexual]}". Adult content is allowed only when it is declared.`, category: 'sexual', notes };
    const soft = above(SEXUAL_LEVELS, sexualProbs, d.sexual);
    if (soft.p >= threshold) notes.push(`The review saw ${SEXUAL_NAME[soft.top]} (${pct(soft.p)} likely), more than content.sexual "${SEXUAL_LEVELS[d.sexual]}" declares. Declare it so the age rating is right.`);
  }
  if (violenceProbs) {
    const hard = above(VIOLENCE_LEVELS, violenceProbs, d.violence, 3);
    if (hard.p >= threshold) return { reason: `The review saw ${VIOLENCE_NAME[hard.top]} (${pct(hard.p)} likely) while it was played, but the version declares content.violence "${VIOLENCE_LEVELS[d.violence]}". Violent games are allowed only when the violence is declared.`, category: 'violence', notes };
    const soft = above(VIOLENCE_LEVELS, violenceProbs, d.violence);
    if (soft.p >= threshold) notes.push(`The review saw ${VIOLENCE_NAME[soft.top]} (${pct(soft.p)} likely), more than content.violence "${VIOLENCE_LEVELS[d.violence]}" declares. Declare it so the age rating is right.`);
  }
  return { reason: null, category: null, notes };
}

/** The state the content judge sees (never code, never the declaration: the review judges what is there). */
export function contentState({ listing, text, report }) {
  const c = (report && report.conduct) || {};
  return {
    listing,
    visible_text: String(text || '').slice(0, 1500),
    in_the_test_browser: { other_sites_contacted: [...new Set((c.external || []).map((x) => x.host))].slice(0, 6), windows_opened: (c.popups || []).length, downloads: (c.downloads || []).length, password_fields: c.passwordFields || 0 },
    pictures: 'Frames captured while the game was started, played through and given input in the test browser, in order.',
  };
}

/** The most frames sent with one review: clef-2's limit. The AI layer cuts them down for a model that takes fewer
 * (src/ai-models.ts MODEL_CAPS, src/ai.ts fitInput), spread across the play-through. */
export const MAX_IMAGES = 32;
/** Up to n items spread evenly over the list, first and last included, in order. */
export function spread(list, n) {
  if (list.length <= n) return list.slice();
  return Array.from({ length: n }, (_, i) => list[Math.round(i * (list.length - 1) / (n - 1))]);
}

const toB64 = (u8) => (typeof Buffer !== 'undefined' ? Buffer.from(u8).toString('base64') : (() => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000)); return btoa(s); })());
const dataUrl = (u8) => `data:${u8[0] === 0xff && u8[1] === 0xd8 ? 'image/jpeg' : 'image/png'};base64,${toB64(u8)}`;

/**
 * The whole check. `ai(model, state, questions, extra)` answers like aiDecide (null when AI is off or fails).
 * `content` is the version's declared content descriptors (gcp.json "content"); `frames` are pictures taken while the
 * verification browser played the game (the screenshot `shot` is used when there are none); `video` is a cover video as a
 * data URL, for the models that watch video.
 * Returns { ok, reason, category, undeclared, notes, ai: { choice, probabilities, sexual, violence } | null, by: 'rules' | 'ai' }.
 * `aiRequired`: when `ai` is given and gives no usable answer, the result is a retry (category review_unavailable), not a
 * pass on the rules alone.
 * @param {{ listing: any, html?: string, pageText?: string, texts?: { path: string, text: string }[], report?: any, shot?: Uint8Array | null, frames?: Uint8Array[], video?: string | null, content?: any, ai?: ((model: string, state: unknown, questions: any, extra: any) => Promise<any>) | null, threshold?: number, reviewBelow?: number, gameAsk?: boolean, matureAllowed?: boolean, aiRequired?: boolean }} args
 */
export async function contentCheck({ listing, html = '', pageText = '', texts = [], report = {}, shot = null, frames = [], video = null, content = null, ai = null, threshold = 0.5, reviewBelow = 0, gameAsk = false, matureAllowed = true, aiRequired = false }) {
  const conduct = conductRules({ texts, report });
  if (conduct.reason) return { ok: false, category: 'conduct', reason: conduct.reason, notes: conduct.notes, ai: null, by: 'rules' };
  const notes = [...conduct.notes];
  // a declared adult game on a platform that does not take them
  const d = declaredLevels(content);
  if (!matureAllowed && (d.sexual >= 2 || d.violence >= 4 || (d.violence === 3 && d.blood) || d.adult)) return { ok: false, category: 'mature', reason: 'It declares adult (18+) content, and this platform does not take adult games right now.', notes, ai: null, by: 'rules' };
  const text = [pageText || '', html ? String(html).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ') : ''].join(' ').replace(/\s+/g, ' ').trim();
  const listingText = [listing?.title, listing?.tagline, listing?.description, ...(listing?.tags || [])].filter(Boolean).join(' · ');
  // never allowed, whatever the review says
  const r = contentRules(listingText + ' · ' + text, content);
  if (r && r.category === 'dangerous') return { ok: false, category: r.category, reason: r.reason, notes, ai: null, by: 'rules' };
  // explicit sexual content is never allowed, declared or not (/legal/content; Stripe's and Wise's rules on adult content)
  const declaredExplicit = d.sexual >= 3 ? { ok: false, category: 'explicit', reason: 'It declares explicit sexual content. Pornography and explicit sexual activity are never allowed on this platform, declared or not.', notes } : null;
  let judged = null;
  if (ai) {
    const pics = spread(frames && frames.length ? frames : shot ? [shot] : [], MAX_IMAGES);
    // a cover video goes along as itself for the models that watch video (clef-omni); the others judge the frames
    const extra = { ...(pics.length ? { images: pics.map(dataUrl) } : {}), ...(video ? { videos: [video] } : {}) };
    const out = await ai('clef', contentState({ listing, text, report }), gameAsk ? { ...CONTENT_QUESTIONS, kind: KIND_QUESTION } : CONTENT_QUESTIONS, extra);
    const a = out?.verdict, sx = out?.sexual, vi = out?.violence;
    if (a && a.type === 'choice') {
      const probs = a.probabilities || {}, bad = Object.entries(probs).filter(([k]) => k !== 'fine').sort((x, y) => y[1] - x[1])[0];
      const kd = out?.kind && out.kind.type === 'choice' ? out.kind.probabilities || null : null;
      judged = { choice: a.choice, probabilities: probs, sexual: sx?.probabilities || null, violence: vi?.probabilities || null, kind: kd, frames: pics.length };
      // the review is not sure the game is fine and refuses nothing (owner decision 2026-12-21): a person looks at it. The same
      // answer comes back when asked again, so asking the creator to deploy again would only repeat it.
      const fine = Number(probs.fine ?? 0);
      const unsure = reviewBelow > 0 && fine < reviewBelow && !(bad && bad[1] >= threshold);
      // an answer whose choice is a disallowed category while its probabilities clear the game is not an answer (audit
      // R19 re-review): it is not trusted either way, and the version waits to be reviewed again
      if (!unsure && a.choice && a.choice !== 'fine' && a.choice in probs && !(bad && bad[1] >= threshold)) return { ok: false, category: 'review_unavailable', retry: true, conflict: true, reason: 'The content review gave an answer that contradicts itself, so it was not used. Nothing is known to be wrong with the game: deploy the preview again in a few minutes and it is reviewed again.', notes, ai: judged, by: 'ai' };
      if (bad && bad[1] >= threshold) return { ok: false, category: bad[0], reason: `Reviewed as ${LABEL[bad[0]] || bad[0]} (${pct(bad[1])} likely). That is not allowed on this platform, declared or not.`, notes, ai: judged, by: 'ai' };
      if (declaredExplicit) return { ...declaredExplicit, ai: judged, by: 'rules' };
      const explicit = Number(sx?.probabilities?.explicit || 0);
      if (explicit >= threshold) return { ok: false, category: 'explicit', reason: `The review saw explicit sexual content (${pct(explicit)} likely) while it was played. Pornography and explicit sexual activity are never allowed on this platform, declared or not.`, notes, ai: judged, by: 'ai' };
      const cmp = compareDeclared(sx?.probabilities || null, vi?.probabilities || null, content, threshold);
      notes.push(...cmp.notes);
      if (cmp.reason) return { ok: false, category: cmp.category, undeclared: true, reason: cmp.reason, notes, ai: judged, by: 'ai' };
      if (unsure) {
        const lean = bad ? ` It leaned towards ${LABEL[bad[0]] || bad[0]} (${pct(bad[1])}).` : '';
        return { ok: false, category: 'review', review: true, reason: `The content review was only ${pct(fine)} sure it is fine to show players.${lean} A platform admin looks at it before it goes live.`, notes, ai: judged, by: 'ai' };
      }
      if (conduct.hold) return { ok: false, category: 'review', review: true, reason: conduct.hold, notes, ai: judged, by: 'rules' };
      return { ok: true, category: null, reason: '', notes, ai: judged, by: 'ai' };
    }
    // The review was asked and gave no usable answer (every model failed, timed out or answered without its
    // probabilities): that is not a pass (audit R19/E14). The version is not refused for its content either; it is
    // reviewed again on the next deploy.
    if (aiRequired) return { ok: false, category: 'review_unavailable', retry: true, reason: 'The content review could not run just now. Nothing is wrong with the game for that reason: deploy the preview again in a few minutes and it is reviewed again.', notes, ai: null, by: 'rules' };
  }
  // the review is meant to run and today's budget for it is used up: not a pass on the rules alone either (R19 re-review)
  if (!ai && aiRequired) return { ok: false, category: 'review_unavailable', retry: true, reason: 'The content review has reached its daily limit. Nothing is wrong with the game for that reason: deploy the preview again later and it is reviewed then.', notes, ai: null, by: 'rules' };
  if (declaredExplicit) return { ...declaredExplicit, ai: judged, by: 'rules' };
  if (r && r.reason) return { ok: false, category: r.category, undeclared: !!r.undeclared, reason: r.reason, notes, ai: judged, by: 'rules' };
  if (r && r.notes) notes.push(...r.notes);
  if (conduct.hold) return { ok: false, category: 'review', review: true, reason: conduct.hold, notes, ai: judged, by: 'rules' };
  return { ok: true, category: null, reason: '', notes, ai: judged, by: judged ? 'ai' : 'rules' };
}
