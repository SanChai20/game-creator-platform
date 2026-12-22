// Web Push without a library: VAPID (RFC 8292) and message encryption (RFC 8291, aes128gcm), on WebCrypto only, so it
// runs the same in the Worker and in Node's tests. Also what may be pushed where: the push services a subscription may
// point at (no other host is ever contacted, so a subscription cannot be used to make the platform call an arbitrary
// address), the events that become a notification, and their text in the platform's six languages.
// src/push.ts is the Worker side (keys, subscriptions, sending); tests in tests/push.mjs.

const enc = new TextEncoder();

export const b64u = (b: ArrayBuffer | Uint8Array) => {
  const u = b instanceof Uint8Array ? b : new Uint8Array(b);
  let s = ''; for (const x of u) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
export const unb64u = (s: string) => {
  const t = s.replace(/-/g, '+').replace(/_/g, '/'), p = t + '='.repeat((4 - (t.length % 4)) % 4);
  const bin = atob(p), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};

// ---- where a subscription may point ----------------------------------------------------------------------------------
// The browsers' own push services: Chrome, Edge (and other Chromium browsers) through FCM or Windows, Firefox, and
// Safari on iPhone, iPad and Mac through Apple.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^push\.services\.mozilla\.com$/, /^(.+\.)?push\.apple\.com$/, /^[a-z0-9-]+\.notify\.windows\.com$/];
export function pushEndpointOk(endpoint: unknown): boolean {
  if (typeof endpoint !== 'string' || endpoint.length > 1024) return false;
  try { const u = new URL(endpoint); return u.protocol === 'https:' && !u.port && !u.username && PUSH_HOSTS.some((r) => r.test(u.hostname)); } catch { return false; }
}

export interface Subscription { endpoint: string; p256dh: string; auth: string }
/** A PushSubscription's JSON as the browser gives it, checked; null when it is not one. */
export function readSubscription(v: unknown): Subscription | null {
  const s = v as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null;
  if (!s || !pushEndpointOk(s.endpoint) || typeof s.keys?.p256dh !== 'string' || typeof s.keys?.auth !== 'string') return null;
  try { if (unb64u(s.keys.p256dh).length !== 65 || unb64u(s.keys.auth).length !== 16) return null; } catch { return null; }
  return { endpoint: s.endpoint as string, p256dh: s.keys.p256dh, auth: s.keys.auth };
}

// ---- VAPID -----------------------------------------------------------------------------------------------------------
export interface VapidKeys { publicKey: string; privateJwk: JsonWebKey }
export async function newVapidKeys(): Promise<VapidKeys> {
  const k = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  return { publicKey: b64u(await crypto.subtle.exportKey('raw', k.publicKey) as ArrayBuffer), privateJwk: await crypto.subtle.exportKey('jwk', k.privateKey) as JsonWebKey };
}
/** The Authorization header for one push service: a JWT for its origin, signed with the platform's key, valid 12 hours. */
export async function vapidAuth(endpoint: string, keys: VapidKeys, subject: string, nowS = Math.floor(Date.now() / 1000)): Promise<string> {
  const head = b64u(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const body = b64u(enc.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: nowS + 12 * 3600, sub: subject })));
  const key = await crypto.subtle.importKey('jwk', { ...keys.privateJwk, key_ops: ['sign'] }, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(`${head}.${body}`));
  return `vapid t=${head}.${body}.${b64u(sig)}, k=${keys.publicKey}`;
}

// ---- the message -----------------------------------------------------------------------------------------------------
const hkdf = async (salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number) => {
  const k = await crypto.subtle.importKey('raw', ikm as BufferSource, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: info as BufferSource }, k, bytes * 8));
};
/** The keys the content key and nonce come from (RFC 8291 section 3.4), shared by encrypt and the tests' decrypt. */
export async function contentKeys(ecdh: Uint8Array, auth: Uint8Array, uaPublic: Uint8Array, asPublic: Uint8Array, salt: Uint8Array) {
  const ikm = await hkdf(auth, ecdh, cat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32);
  return { cek: await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16), nonce: await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12) };
}
/** Encrypts one message for one subscription: the request body, in a single record. */
export async function encryptPayload(sub: Subscription, payload: string): Promise<Uint8Array> {
  const uaPublic = unb64u(sub.p256dh), auth = unb64u(sub.auth), salt = crypto.getRandomValues(new Uint8Array(16));
  const as = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']) as CryptoKeyPair;
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', as.publicKey) as ArrayBuffer);
  const ua = await crypto.subtle.importKey('raw', uaPublic as BufferSource, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: ua } as unknown as SubtleCryptoDeriveKeyAlgorithm, as.privateKey, 256));
  const { cek, nonce } = await contentKeys(ecdh, auth, uaPublic, asPublic, salt);
  const key = await crypto.subtle.importKey('raw', cek as BufferSource, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce as BufferSource }, key, cat(enc.encode(payload), new Uint8Array([2])) as BufferSource));
  const rs = new Uint8Array(4); new DataView(rs.buffer).setUint32(0, 4096);
  return cat(salt, rs, new Uint8Array([asPublic.length]), asPublic, ct);
}

// ---- what becomes a notification ---------------------------------------------------------------------------------------
/** The kinds a player can switch on and off (Account, Notifications on this device). All on by default. */
export const PUSH_KINDS = ['requests', 'invites', 'messages', 'gifts', 'creators'] as const;
export type PushKind = typeof PUSH_KINDS[number];
export const PUSH_LANGS = ['en', 'zh', 'zh-TW', 'ja', 'ko', 'es'] as const;
type Lang = typeof PUSH_LANGS[number];
export const pushLang = (l: unknown): Lang => (PUSH_LANGS as readonly string[]).includes(l as string) ? l as Lang : 'en';

const TEXT: Record<string, Record<Lang, string>> = {
  request: { en: '{name} sent you a friend request', zh: '{name} 向你发送了好友请求', 'zh-TW': '{name} 向你傳送了好友邀請', ja: '{name} さんからフレンド申請が届きました', ko: '{name}님이 친구 요청을 보냈습니다', es: '{name} te ha enviado una solicitud de amistad' },
  accepted: { en: '{name} accepted your friend request', zh: '{name} 接受了你的好友请求', 'zh-TW': '{name} 接受了你的好友邀請', ja: '{name} さんがフレンド申請を承認しました', ko: '{name}님이 친구 요청을 수락했습니다', es: '{name} ha aceptado tu solicitud de amistad' },
  invite: { en: '{name} invited you to play {game}', zh: '{name} 邀请你一起玩 {game}', 'zh-TW': '{name} 邀請你一起玩 {game}', ja: '{name} さんから {game} への招待が届きました', ko: '{name}님이 {game} 게임에 초대했습니다', es: '{name} te ha invitado a jugar a {game}' },
  new_game: { en: '{name} published a new game: {game}', zh: '{name} 发布了新游戏：{game}', 'zh-TW': '{name} 發布了新遊戲：{game}', ja: '{name} さんが新しいゲームを公開しました：{game}', ko: '{name}님이 새 게임을 공개했습니다: {game}', es: '{name} ha publicado un juego nuevo: {game}' },
  devlog: { en: 'News from {game}', zh: '{game} 有新动态', 'zh-TW': '{game} 有新動態', ja: '{game} の新しいお知らせ', ko: '{game} 새 소식', es: 'Novedades de {game}' },
  wish_release: { en: '{game} is out now', zh: '{game} 现已推出', 'zh-TW': '{game} 現已推出', ja: '{game} が発売されました', ko: '{game} 출시', es: '{game} ya está disponible' },
  wish_sale: { en: '{game} is on sale', zh: '{game} 正在促销', 'zh-TW': '{game} 正在特價', ja: '{game} がセール中です', ko: '{game} 할인 중', es: '{game} está en oferta' },
  message: { en: 'Message from {name}', zh: '来自 {name} 的消息', 'zh-TW': '來自 {name} 的訊息', ja: '{name} さんからのメッセージ', ko: '{name}님의 메시지', es: 'Mensaje de {name}' },
  giftRequest: { en: '{name} would like {game} as a gift', zh: '{name} 想请你赠送 {game}', 'zh-TW': '{name} 想請你贈送 {game}', ja: '{name} さんが {game} のギフトをリクエストしました', ko: '{name}님이 {game} 선물을 요청했습니다', es: '{name} quiere que le regales {game}' },
  giftReceived: { en: '{name} gave you {game}', zh: '{name} 送给你 {game}', 'zh-TW': '{name} 送給你 {game}', ja: '{name} さんから {game} が贈られました', ko: '{name}님이 {game}을(를) 선물했습니다', es: '{name} te ha regalado {game}' },
  giftDeclined: { en: '{name} won\'t gift you {game} this time', zh: '{name} 这次不会赠送你 {game}', 'zh-TW': '{name} 這次不會贈送你 {game}', ja: '{name} さんは今回 {game} のギフトを見送りました', ko: '{name}님이 이번에는 {game} 선물을 거절했습니다', es: '{name} no te regalará {game} esta vez' },
  jamVoting: { en: 'Voting is open for {jam}', zh: '「{jam}」投票已开启', 'zh-TW': '「{jam}」投票已開啟', ja: '「{jam}」の投票が始まりました', ko: '「{jam}」 투표가 시작되었습니다', es: 'Se ha abierto la votación de {jam}' },
  jamResultsFrozen: { en: 'Results are in for {jam}', zh: '「{jam}」评选结果已公布', 'zh-TW': '「{jam}」評選結果已公布', ja: '「{jam}」の結果が発表されました', ko: '「{jam}」 결과가 발표되었습니다', es: 'Ya están disponibles los resultados de {jam}' },
  jamAwardWonGame: { en: '{game} won an award in {jam}', zh: '《{game}》在「{jam}」中获奖了', 'zh-TW': '《{game}》在「{jam}」中獲獎了', ja: '『{game}』が「{jam}」で受賞しました', ko: '「{game}」이(가) 「{jam}」에서 수상했습니다', es: '{game} ha ganado un premio en {jam}' },
  jamAwardWon: { en: 'You won an award in {jam}', zh: '你在「{jam}」中获得了奖励', 'zh-TW': '你在「{jam}」中獲得了獎勵', ja: '「{jam}」で賞を獲得しました', ko: '「{jam}」에서 상을 받았습니다', es: 'Has ganado un premio en {jam}' },
  jamPrizeClaimReady: { en: 'Your prize from {jam} is ready to claim', zh: '你在「{jam}」的奖品已可领取', 'zh-TW': '你在「{jam}」的獎品已可領取', ja: '「{jam}」の賞品を受け取る準備ができました', ko: '「{jam}」 상금을 수령할 준비가 되었습니다', es: 'Tu premio de {jam} está listo para reclamar' },
  jamPrizeClaimBody: { en: 'Open Earnings to confirm your details and claim your prize at no cost.', zh: '前往「收益与结算」免费确认信息并领取奖品。', 'zh-TW': '前往「收益與結算」免費確認資訊並領取獎品。', ja: '収益ページで詳細を確認し、無料で賞品を受け取ってください。', ko: '수익 페이지에서 정보를 확인하고 무료로 상금을 수령하세요.', es: 'Abre Ingresos para confirmar tus datos y reclamar tu premio sin coste.' },
  jamPrizePaid: { en: 'Your prize from {jam} is on its way', zh: '你在「{jam}」的奖金已汇出', 'zh-TW': '你在「{jam}」的獎金已匯出', ja: '「{jam}」の賞金を送金しました', ko: '「{jam}」 상금을 보냈습니다', es: 'Hemos enviado tu premio de {jam}' },
  jamPrizePaidBody: { en: 'Open Earnings to see the details.', zh: '前往「收益与结算」查看详情。', 'zh-TW': '前往「收益與結算」查看詳情。', ja: '詳細は収益ページで確認できます。', ko: '수익 페이지에서 자세한 내용을 확인하세요.', es: 'Abre Ingresos para ver los detalles.' },
  test: { en: 'Notifications are on', zh: '通知已开启', 'zh-TW': '通知已開啟', ja: '通知がオンになりました', ko: '알림이 켜졌습니다', es: 'Las notificaciones están activadas' },
  testBody: { en: 'HearthCade will tell you here when friends write or invite you.', zh: '好友给你发消息或邀请你时，HearthCade 会在这里通知你。', 'zh-TW': '好友傳訊息或邀請你時，HearthCade 會在這裡通知你。', ja: 'フレンドからのメッセージや招待をここでお知らせします。', ko: '친구가 메시지를 보내거나 초대하면 여기에서 알려 드립니다.', es: 'HearthCade te avisará aquí cuando tus amigos te escriban o te inviten.' },
};
const fill = (s: string, v: Record<string, string>) => s.replace(/\{(\w+)\}/g, (_, k) => v[k] ?? '');
const short = (s: unknown, n: number) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

function jamRef(ev: Record<string, any>, lang: Lang): { slug: string; title: string } {
  const j = typeof ev.jam === 'object' && ev.jam ? ev.jam : null;
  const slug = String(j?.slug ?? (typeof ev.jam === 'string' ? ev.jam : ev.jam_slug ?? '')).trim();
  const titles = j?.titles || j?.i18n || ev.jam_titles || {};
  const loc = typeof titles?.[lang] === 'string' ? titles[lang] : titles?.[lang]?.title;
  const title = short(loc || j?.title || ev.jam_title, 60);
  return { slug, title };
}

export interface Note { kind: PushKind | 'test'; title: string; body: string; url: string; tag: string }
type GameLike = { slug?: string; title?: string; i18n?: Record<string, { title?: string }> };
/**
 * The notification for one SocialHub event (src/social.ts pushTo), or null when it never becomes one: events that only
 * refresh a page, the sender's own copy, and anything quiet (a Busy player gets no pop-ups, and no notifications either).
 */
export function noteFor(ev: Record<string, any>, lang: Lang): Note | null {
  if (!ev || ev.quiet || ev.mine || ev.test_bot) return null;
  const name = short(ev.from?.name ?? ev.by?.name ?? ev.invite?.from?.name, 40);
  switch (ev.kind) {
    case 'request': return name ? { kind: 'requests', title: fill(TEXT.request[lang], { name }), body: '', url: '/?friends=requests', tag: 'request:' + (ev.from?.id || '') } : null;
    case 'accepted': return name ? { kind: 'requests', title: fill(TEXT.accepted[lang], { name }), body: '', url: '/?friends=friends', tag: 'accepted:' + (ev.by?.id || '') } : null;
    case 'invite': {
      const g: GameLike = ev.invite?.game || {}, game = short(g.i18n?.[lang]?.title || g.title, 60);
      return name && game && g.slug ? { kind: 'invites', title: fill(TEXT.invite[lang], { name, game }), body: '', url: `/g/${encodeURIComponent(g.slug)}`, tag: 'invite:' + (ev.invite?.id || '') } : null;
    }
    case 'new_game': {
      // a creator this player follows published a new game (src/creator-news.ts)
      const g: GameLike = ev.game || {}, game = short(g.i18n?.[lang]?.title || g.title, 60), who = short(ev.creator?.name, 40);
      return who && game && g.slug ? { kind: 'creators', title: fill(TEXT.new_game[lang], { name: who, game }), body: '', url: `/g/${encodeURIComponent(g.slug)}`, tag: 'new_game:' + g.slug } : null;
    }
    case 'devlog': {
      // a devlog or patch note on a game this player follows, keeps, bought or played (src/devlog-news.ts)
      const g: GameLike = ev.game || {}, game = short(g.i18n?.[lang]?.title || g.title, 60);
      return game && g.slug ? { kind: 'creators', title: fill(TEXT.devlog[lang], { game }), body: short(ev.devlog?.title, 120), url: `/g/${encodeURIComponent(g.slug)}#news`, tag: 'devlog:' + (ev.devlog?.id || g.slug) } : null;
    }
    case 'wish_release': case 'wish_sale': {
      // a game on this player's wishlist came out, or went on sale (src/wishlist.js)
      const g: GameLike = ev.game || {}, game = short(g.i18n?.[lang]?.title || g.title, 60);
      return game && g.slug ? { kind: 'creators', title: fill(TEXT[ev.kind][lang], { game }), body: '', url: `/g/${encodeURIComponent(g.slug)}`, tag: `${ev.kind}:${g.slug}` } : null;
    }
    case 'gift_request': case 'gift_received': case 'gift_declined': {
      const g: GameLike = ev.game || {}, game = short(g.i18n?.[lang]?.title || g.title, 60);
      if (!name || !game || !g.slug) return null;
      const key = ev.kind === 'gift_request' ? 'giftRequest' : ev.kind === 'gift_received' ? 'giftReceived' : 'giftDeclined';
      return { kind: 'gifts', title: fill(TEXT[key][lang], { name, game }), body: '', url: ev.kind === 'gift_request' ? '/gifts' : `/g/${encodeURIComponent(g.slug)}`, tag: `${ev.kind}:${ev.request || g.slug}` };
    }
    case 'jam_voting': {
      const { slug, title } = jamRef(ev, lang);
      return slug && title ? { kind: 'creators', title: fill(TEXT.jamVoting[lang], { jam: title }), body: '', url: `/jams/${encodeURIComponent(slug)}`, tag: `jam_voting:${slug}` } : null;
    }
    case 'jam_results': case 'jam_results_frozen': {
      const { slug, title } = jamRef(ev, lang);
      return slug && title ? { kind: 'creators', title: fill(TEXT.jamResultsFrozen[lang], { jam: title }), body: short(ev.body, 120), url: `/jams/${encodeURIComponent(slug)}`, tag: `${ev.kind}:${slug}` } : null;
    }
    case 'jam_award_won': {
      const { slug, title } = jamRef(ev, lang);
      if (!title) return null;
      const g: GameLike = ev.game || {}, game = short(g.i18n?.[lang]?.title || g.title || ev.game_title, 60);
      const awardLabel = short(ev.award?.label_i18n?.[lang] || ev.award?.label_i18n?.en || ev.award?.label || ev.label || ev.body, 120);
      const heading = game ? fill(TEXT.jamAwardWonGame[lang], { game, jam: title }) : fill(TEXT.jamAwardWon[lang], { jam: title });
      const url = ev.award?.kind === 'cash_gbp' ? '/console/earnings' : (slug ? `/jams/${encodeURIComponent(slug)}` : '/console/earnings');
      return { kind: 'creators', title: heading, body: awardLabel, url, tag: 'jam_award_won:' + (ev.award?.id || ev.award_id || slug || title) };
    }
    case 'jam_prize_claim_ready': {
      const { slug, title } = jamRef(ev, lang);
      if (!title) return null;
      return {
        kind: 'creators',
        title: fill(TEXT.jamPrizeClaimReady[lang], { jam: title }),
        body: short(ev.body, 120) || TEXT.jamPrizeClaimBody[lang],
        url: '/console/earnings',
        tag: 'jam_prize_claim_ready:' + (ev.award?.id || ev.award_id || slug || title),
      };
    }
    case 'jam_prize_paid': {
      const { title } = jamRef(ev, lang);
      if (!title) return null;
      return { kind: 'creators', title: fill(TEXT.jamPrizePaid[lang], { jam: title }), body: TEXT.jamPrizePaidBody[lang], url: '/console/earnings', tag: 'jam_prize_paid:' + (ev.award?.id || ev.award_id || title) };
    }
    case 'message': {
      if (!ev.from || !ev.msg) return null;
      return name ? { kind: 'messages', title: fill(TEXT.message[lang], { name }), body: short(ev.msg.text ?? ev.msg.body, 140), url: `/?chat=${encodeURIComponent(ev.from.id)}`, tag: 'chat:' + ev.from.id } : null;
    }
    default: return null;
  }
}
export const testNote = (lang: Lang): Note => ({ kind: 'test', title: TEXT.test[lang], body: TEXT.testBody[lang], url: '/account', tag: 'test' });

/** The kinds switched off, as stored ("messages,invites"), read back safely. */
export const readOff = (s: unknown): PushKind[] => String(s || '').split(',').filter((k): k is PushKind => (PUSH_KINDS as readonly string[]).includes(k));
