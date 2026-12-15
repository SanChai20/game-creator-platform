// Signing in to the creator's own MCP servers that ask for OAuth (the MCP authorization spec: OAuth 2.1 with PKCE).
//
// ACP hands an agent a server's address and headers, nothing more: it has no way to sign in for the agent. So the bridge
// signs in itself, as it does for HearthCade's tools, and the agent talks to this computer:
//
//   the page asks to sign in  →  the bridge finds the server's authorization server (RFC 9728, RFC 8414), registers
//   itself there once (RFC 7591), and answers with the address to open  →  the creator signs in, in their browser, on
//   any device  →  the browser comes back to the workbench page with a code  →  the page passes the code to the bridge
//   →  the bridge trades it for tokens, with the PKCE verifier only it holds, and keeps them on this computer
//   (~/.hearthcade/mcp-auth.json, the owner's alone).
//
// Some servers take a sign-in back only on the computer itself (a "loopback" callback, as for a desktop app, RFC 8252)
// and turn the workbench page down. For those the bridge listens on 127.0.0.1 for the one sign-in, and the browser must
// be on this computer.
//
// The code alone is worth nothing: neither the site it passes through nor a page can redeem it without the verifier.
// The tokens never leave this computer: the agent gets 127.0.0.1 (local.mjs), and `proxy` adds the access token to
// each request and renews it when it runs out.
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, renameSync, mkdirSync, openSync, closeSync, unlinkSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { checkUrl } from './mcp.mjs';
import { accountDir, KeychainStore, normalizeServerOrigin } from './store.mjs';

export const authFile = (opts) => join(accountDir(opts), 'mcp-auth.json');
/** What every sign-in's `state` starts with, so the workbench page knows the code in its address is for a bridge. */
export const STATE_PREFIX = 'hcmcp_';
const PENDING_MS = 15 * 60_000, TIMEOUT_MS = 20_000, MAX_BODY = 32 * 1024 * 1024, MAX_PENDING = 8, LOCK_STALE_MS = 15_000;

const fail = (message) => Object.assign(new Error(message), { mcp: true });
const b64 = (buf) => Buffer.from(buf).toString('base64url');
const okUrl = (u) => typeof u === 'string' && !checkUrl(u);
function isPrivateOrLoopbackHost(rawHost) {
  const h = String(rawHost || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '::1' || h === '::' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) return true;
  const v4 = h.startsWith('::ffff:') ? h.slice(7) : h;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4);
  if (!m) return h.includes(':');
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}
function okEndpointUrl(raw, allowLoopbackOrigin, forbiddenOrigins) {
  if (!okUrl(raw)) return false;
  let u; try { u = new URL(raw); } catch { return false; }
  if (forbiddenOrigins?.has(u.origin)) return false;
  if (allowLoopbackOrigin && u.protocol === 'http:') return u.origin === allowLoopbackOrigin;
  if (u.protocol !== 'https:') return false;
  return !isPrivateOrLoopbackHost(u.hostname);
}

export class McpAuth {
  /** `redirect`: the workbench page the browser comes back to. `file`, `fetch`, `keychain` are for scoping/tests. */
  constructor(o = {}) {
    this.serverOrigin = normalizeServerOrigin(o.serverOrigin ?? o.server ?? '');
    this.userId = String(o.userId || '').trim();
    this.file = o.file || authFile({ home: o.home, serverOrigin: this.serverOrigin, userId: this.userId });
    this.keychain = o.keychain || (o.useKeychain !== false && (o.keychainBackend || (this.serverOrigin && this.userId))
      ? new KeychainStore({
          service: 'hearthcade-mcp-oauth',
          home: o.home,
          serverOrigin: this.serverOrigin,
          userId: this.userId,
          fallbackFile: this.file + '.keys',
          backend: o.keychainBackend,
        })
      : null);
    this.redirect = o.redirect || '';
    this.forbiddenOrigins = new Set();
    for (const raw of [o.platformOrigin, o.redirect]) {
      if (!raw) continue;
      try {
        const u = new URL(raw);
        if (u.protocol === 'https:' && !isPrivateOrLoopbackHost(u.hostname)) this.forbiddenOrigins.add(u.origin);
      } catch { /* ignore */ }
    }
    this.fetch = o.fetch || ((...a) => fetch(...a));
    this.clientName = o.clientName || 'HearthCade Workbench';
    this.userAgent = o.userAgent || 'hearthcade-acp';
    this.onChange = o.onChange || null;   // a sign-in finished on this computer's own callback: the pages hear it
    this.pending = new Map();   // state → { url, verifier, client, as, redirect, at, close? }
    this.renewing = new Map();  // url → the renewal under way
  }

  _kcAccount(url) {
    return `${this.serverOrigin || 'default'}|${this.userId || 'default'}|${url}`;
  }

  // ----- what is kept: { [server url]: { as, client, tokens } } ----------------------------------------------------
  load() {
    let raw;
    try { const d = JSON.parse(readFileSync(this.file, 'utf8')); raw = d && typeof d === 'object' && !Array.isArray(d) ? d : {}; } catch { raw = {}; }
    if (!this.keychain) return raw;
    for (const [url, entry] of Object.entries(raw)) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.tokens?.storedInKeychain) {
        const secret = this.keychain.getSync(this._kcAccount(url));
        if (secret) {
          try {
            const parsed = JSON.parse(secret);
            if (parsed && typeof parsed === 'object' && typeof parsed.access_token === 'string') {
              entry.tokens = parsed;
              continue;
            }
          } catch { /* corrupt keychain entry */ }
        }
        delete entry.tokens;
      }
    }
    return raw;
  }
  save(all) {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const toDisk = {};
    const useKeychain = this.keychain && this.keychain.mode() === 'keychain';
    for (const [url, entry] of Object.entries(all || {})) {
      if (!entry || typeof entry !== 'object') continue;
      if (useKeychain && entry.tokens && typeof entry.tokens.access_token === 'string') {
        const stored = this.keychain.setSync(this._kcAccount(url), JSON.stringify(entry.tokens));
        if (stored) {
          const copy = { ...entry, tokens: { storedInKeychain: true, ...(entry.tokens.expires_at ? { expires_at: entry.tokens.expires_at } : {}) } };
          toDisk[url] = copy;
          continue;
        }
      } else if (this.keychain && !entry.tokens) {
        this.keychain.deleteSync(this._kcAccount(url));
      }
      toDisk[url] = entry;
    }
    if (this.keychain) {
      // Remove any keychain entries whose URL was removed from `all`
      try {
        const prev = JSON.parse(readFileSync(this.file, 'utf8'));
        if (prev && typeof prev === 'object') {
          for (const oldUrl of Object.keys(prev)) {
            if (!(oldUrl in toDisk)) this.keychain.deleteSync(this._kcAccount(oldUrl));
          }
        }
      } catch { /* no previous file */ }
    }
    const tmp = this.file + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
    writeFileSync(tmp, JSON.stringify(toDisk, null, 1), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
  async withFileLock(fn) {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const lock = this.file + '.lock';
    const deadline = Date.now() + 5_000;
    let acquired = false;
    for (;;) {
      try {
        const fd = openSync(lock, 'wx', 0o600);
        try { writeFileSync(fd, String(process.pid)); } finally { closeSync(fd); }
        acquired = true;
        break;
      } catch (e) {
        if (e?.code !== 'EEXIST') break;
        try { if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) { unlinkSync(lock); continue; } } catch { /* raced */ }
        if (Date.now() >= deadline) break;
        await new Promise((r) => setTimeout(r, 15 + Math.floor(Math.random() * 25)));
      }
    }
    try { return await fn(); }
    finally { if (acquired) try { unlinkSync(lock); } catch { /* gone */ } }
  }
  async updateEntry(url, fn) {
    return this.withFileLock(async () => {
      const all = this.load();
      const next = await fn(all[url]);
      if (next === undefined) return;
      if (next === null) delete all[url]; else all[url] = next;
      this.save(all);
    });
  }
  signedIn(url) { return !!this.load()[url]?.tokens?.access_token; }
  async signOut(url) {
    await this.updateEntry(url, (cur) => {
      if (!cur) return undefined;
      const copy = { ...cur };
      delete copy.tokens;
      return copy;
    });
  }
  close() {
    for (const p of this.pending.values()) p.close?.();
    this.pending.clear();
  }

  async json(url, init) {
    const r = await this.fetch(url, { ...init, headers: { accept: 'application/json', 'user-agent': this.userAgent, ...(init?.headers || {}) }, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
    let j = null; try { j = await r.json(); } catch { /* not JSON */ }
    return { r, j };
  }

  /** The authorization server of an MCP server: its endpoints, and the scopes the server names. */
  async discover(url) {
    const u = new URL(url);
    const allowLoopbackOrigin = u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) ? u.origin : null;
    if (!okEndpointUrl(url, allowLoopbackOrigin, this.forbiddenOrigins)) throw fail('That server\'s address cannot be used for OAuth.');
    let meta = null, scope = '';
    // the server says where its metadata is when asked without a token; otherwise the well-known places
    const tries = [];
    try {
      const r = await this.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'user-agent': this.userAgent }, body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: this.clientName, version: '1' } } }), signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
      const www = r.headers.get('www-authenticate') || '';
      const m = www.match(/resource_metadata="([^"]+)"/i); if (m && okEndpointUrl(m[1], allowLoopbackOrigin, this.forbiddenOrigins)) tries.push(m[1]);
      const sc = www.match(/scope="([^"]+)"/i); if (sc) scope = sc[1];
      try { await r.body?.cancel(); } catch { /* read already */ }
      if (r.ok) throw fail('This server answers without a sign-in: it does not use OAuth. Choose "Key or none" for it.');
    } catch (e) { if (e?.mcp) throw e; /* unreachable now: the well-known places may still answer */ }
    const path = u.pathname.replace(/\/+$/, '');
    if (path) tries.push(`${u.origin}/.well-known/oauth-protected-resource${path}`);
    tries.push(`${u.origin}/.well-known/oauth-protected-resource`);
    let issuer = u.origin;
    for (const t of tries) {
      try {
        const { r, j } = await this.json(t);
        if (!r.ok || !j || !Array.isArray(j.authorization_servers)) continue;
        if (typeof j.resource === 'string') {
          let ru; try { ru = new URL(j.resource); } catch { continue; }
          if (ru.origin !== u.origin) continue;
        }
        if (okEndpointUrl(j.authorization_servers[0], allowLoopbackOrigin, this.forbiddenOrigins)) {
          issuer = j.authorization_servers[0];
          if (!scope && Array.isArray(j.scopes_supported)) scope = j.scopes_supported.filter((s) => typeof s === 'string').join(' ');
          break;
        }
      } catch { /* the next place */ }
    }
    if (!okEndpointUrl(issuer, allowLoopbackOrigin, this.forbiddenOrigins)) throw fail('This server\'s authorization server address cannot be used safely.');
    const i = new URL(issuer), ipath = i.pathname.replace(/\/+$/, ''), normIssuer = issuer.replace(/\/+$/, '');
    const places = ipath
      ? [`${i.origin}/.well-known/oauth-authorization-server${ipath}`, `${i.origin}/.well-known/openid-configuration${ipath}`, `${i.origin}${ipath}/.well-known/openid-configuration`]
      : [`${i.origin}/.well-known/oauth-authorization-server`, `${i.origin}/.well-known/openid-configuration`];
    for (const p of places) {
      try {
        const { r, j } = await this.json(p);
        if (!r.ok || !j) continue;
        if (typeof j.issuer !== 'string' || j.issuer.replace(/\/+$/, '') !== normIssuer) continue;
        if (!okEndpointUrl(j.authorization_endpoint, allowLoopbackOrigin, this.forbiddenOrigins) || new URL(j.authorization_endpoint).origin !== i.origin) continue;
        if (!okEndpointUrl(j.token_endpoint, allowLoopbackOrigin, this.forbiddenOrigins) || new URL(j.token_endpoint).origin !== i.origin) continue;
        if (j.registration_endpoint !== undefined && j.registration_endpoint !== null) {
          if (!okEndpointUrl(j.registration_endpoint, allowLoopbackOrigin, this.forbiddenOrigins) || new URL(j.registration_endpoint).origin !== i.origin) continue;
        }
        meta = j;
        break;
      } catch { /* the next place */ }
    }
    if (!meta) throw fail('This server does not say how to sign in with OAuth. If it takes a key, choose "Key or none" and add it as a header.');
    if (!Array.isArray(meta.code_challenge_methods_supported) || !meta.code_challenge_methods_supported.includes('S256')) throw fail('This server\'s sign-in does not support PKCE, so it cannot be used safely.');
    return { as: { authorization_endpoint: meta.authorization_endpoint, token_endpoint: meta.token_endpoint, registration_endpoint: meta.registration_endpoint || null }, scope: scope.slice(0, 1000) };
  }

  /** Registers the workbench with the authorization server for one callback address; null when it is turned down. */
  async register(as, redirect, scope) {
    const { r, j } = await this.json(as.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: this.clientName, redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', ...(scope ? { scope } : {}) }) });
    if (!r.ok || typeof j?.client_id !== 'string') return { refused: `${r.status}${j?.error_description ? ': ' + String(j.error_description).slice(0, 200) : j?.error ? ': ' + String(j.error).slice(0, 80) : ''}`, status: r.status };
    return { client: { client_id: j.client_id, ...(typeof j.client_secret === 'string' ? { client_secret: j.client_secret } : {}), redirect, registration: as.registration_endpoint } };
  }

  /**
   * This computer's own callback for one sign-in: http://127.0.0.1:<a free port>/callback. The browser comes back to it
   * with the code, the sign-in is finished here, and the tab says so and closes. It serves that one request, then stops.
   */
  listen() {
    return new Promise((ok, no) => {
      const page = (title, text) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${title}</title><body style="font:16px/1.5 system-ui,sans-serif;max-width:32em;margin:18vh auto;padding:0 20px;text-align:center"><h1 style="font-size:22px">${title}</h1><p>${text}</p><script>setTimeout(function(){window.close()},1500)</script>`;
      const esc = (x) => String(x).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
      const srv = createServer(async (req, res) => {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        const host = String(req.headers.host || ''), port = srv.address()?.port;
        if (u.pathname !== '/callback' || (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)) { res.writeHead(404).end(); return; }
        let html;
        try {
          const err = u.searchParams.get('error_description') || u.searchParams.get('error');
          if (err) throw fail(`The server answered: ${err.slice(0, 200)}`);
          await this.finish(u.searchParams.get('state'), u.searchParams.get('code'));
          html = page('Signed in', 'You can close this tab and go back to the workbench. The agent gets this server in the next session you start.');
        } catch (e) { html = page('The sign-in did not work', esc(e?.mcp ? e.message : 'Start it again in the workbench.')); }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end(html);
        close();
        try { this.onChange?.(); } catch { /* a page hears it at its next look */ }
      });
      const timer = setTimeout(() => close(), PENDING_MS); timer.unref?.();
      const close = () => { clearTimeout(timer); try { srv.close(); } catch { /* closed */ } };
      srv.on('error', no);
      srv.listen(0, '127.0.0.1', () => { srv.unref(); ok({ redirect: `http://127.0.0.1:${srv.address().port}/callback`, close }); });
    });
  }

  /**
   * Begins a sign-in: the address to open in a browser, and `local` when the browser must be on this computer (the
   * server takes the sign-in back only on 127.0.0.1). `clientId`: an app registered by hand (the file's "oauth").
   */
  async start(url, clientId = null) {
    if (checkUrl(url)) throw fail('That server\'s address cannot be used.');
    const web = this.redirect && !checkUrl(this.redirect) ? this.redirect : null;
    const { as, scope } = await this.discover(url);
    const all = this.load(), kept = all[url];
    let redirect = web, listener = null;
    let client = clientId ? { client_id: String(clientId) } : web && kept?.client?.redirect === web && kept.client.registration === as.registration_endpoint ? kept.client : null;
    if (!client) {
      if (!as.registration_endpoint) throw fail('This server does not let an app register itself. Register one with it by hand and put its id in the file: "oauth": { "client_id": "…" }.');
      // the workbench page first; a server that takes a sign-in back only on the computer itself turns that down, and
      // is remembered so the next sign-in goes straight to this computer's own callback
      let refused = null;
      if (web && !kept?.loopback) { const r = await this.register(as, web, scope); if (r.client) client = r.client; else refused = r; }
      if (!client && (!refused || (refused.status >= 400 && refused.status < 500))) {
        listener = await this.listen(); redirect = listener.redirect;
        const r = await this.register(as, redirect, scope);
        if (r.client) client = r.client; else { listener.close(); refused = refused || r; }
      }
      if (!client) throw fail(`The server turned down the workbench's registration (${refused.refused}).`);
    }
    if (!redirect) throw fail('This workbench cannot take a sign-in back.');
    const verifier = b64(randomBytes(48)), state = STATE_PREFIX + b64(randomBytes(24));
    for (const [k, p] of this.pending) if (Date.now() - p.at > PENDING_MS || p.url === url) { p.close?.(); this.pending.delete(k); }
    while (this.pending.size >= MAX_PENDING) {
      const oldestKey = this.pending.keys().next().value;
      const oldest = this.pending.get(oldestKey);
      this.pending.delete(oldestKey);
      oldest?.close?.();
    }
    this.pending.set(state, { url, verifier, client, as, redirect, loopback: !!listener || !!kept?.loopback, at: Date.now(), close: listener?.close });
    const a = new URL(as.authorization_endpoint);
    for (const [k, v] of Object.entries({ response_type: 'code', client_id: client.client_id, redirect_uri: redirect, state, code_challenge: b64(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', resource: url, ...(scope ? { scope } : {}) })) a.searchParams.set(k, v);
    return { url: a.href, state, ...(listener ? { local: true } : {}) };
  }

  async tokenCall(as, client, params) {
    const body = new URLSearchParams({ ...params, client_id: client.client_id, ...(client.client_secret ? { client_secret: client.client_secret } : {}) });
    const { r, j } = await this.json(as.token_endpoint, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body });
    if (!r.ok || typeof j?.access_token !== 'string') throw Object.assign(fail(`The sign-in was turned down (${j?.error_description || j?.error || r.status}).`.slice(0, 300)), { status: r.status, oauth: j?.error });
    return { access_token: j.access_token, ...(typeof j.refresh_token === 'string' ? { refresh_token: j.refresh_token } : {}), expires_at: Date.now() + (Number(j.expires_in) > 0 ? Number(j.expires_in) : 3600) * 1000 };
  }

  /** The browser came back with a code: traded for tokens here. Answers the server's address. */
  async finish(state, code) {
    const p = this.pending.get(String(state || ''));
    if (!p || Date.now() - p.at > PENDING_MS) throw fail('This sign-in was not started here, or took too long. Start it again.');
    if (typeof code !== 'string' || !code || code.length > 4000) throw fail('The sign-in sent no code.');
    this.pending.delete(state);
    if (p.redirect !== this.redirect) setTimeout(() => p.close?.(), 2000).unref?.();   // its own callback has answered by then
    const tokens = await this.tokenCall(p.as, p.client, { grant_type: 'authorization_code', code, redirect_uri: p.redirect, code_verifier: p.verifier, resource: p.url });
    await this.updateEntry(p.url, (cur) => ({ ...(p.loopback || cur?.loopback ? { loopback: true } : {}), as: p.as, client: p.client, tokens }));
    return p.url;
  }

  /** The access token to use now, renewed when it has run out (or `force`); null when the creator must sign in again. */
  async token(url, force = false, failedAccessToken = null) {
    const e = this.load()[url];
    if (!e?.tokens?.access_token) return null;
    if (force && failedAccessToken && e.tokens.access_token !== failedAccessToken) return e.tokens.access_token;
    if (!force && e.tokens.expires_at - Date.now() > 60_000) return e.tokens.access_token;
    if (!e.tokens.refresh_token) return force ? null : e.tokens.access_token;
    if (!this.renewing.has(url)) this.renewing.set(url, (async () => {
      return this.withFileLock(async () => {
        const latest = this.load()[url];
        if (!latest?.tokens?.access_token) return null;
        if (failedAccessToken && latest.tokens.access_token !== failedAccessToken) return latest.tokens.access_token;
        if (!force && latest.tokens.expires_at - Date.now() > 60_000) return latest.tokens.access_token;
        if (!latest.tokens.refresh_token) return force ? null : latest.tokens.access_token;
        const was = latest.tokens.access_token, usedRefresh = latest.tokens.refresh_token;
        try {
          const tokens = await this.tokenCall(latest.as, latest.client, { grant_type: 'refresh_token', refresh_token: usedRefresh, resource: url });
          const all = this.load();
          if (all[url]) { all[url].tokens = { ...tokens, refresh_token: tokens.refresh_token || usedRefresh }; this.save(all); }
          return tokens.access_token || was;
        } catch (err) {
          // another agent's bridge on this computer may have renewed it first (a refresh token works once)
          const now = this.load()[url]?.tokens;
          if (now?.access_token && now.access_token !== was && now.refresh_token !== usedRefresh) return now.access_token;
          if (now?.access_token && now.access_token !== was) return now.access_token;
          // refused for good: signed out, so the page offers to sign in again; a network failure keeps the token
          if (err?.oauth === 'invalid_grant' || err?.status === 400 || err?.status === 401) {
            const all = this.load();
            if (all[url]?.tokens?.access_token === was && all[url]?.tokens?.refresh_token === usedRefresh) {
              delete all[url].tokens;
              this.save(all);
            }
            return null;
          }
          return force ? null : was;
        }
      });
    })().finally(() => { this.renewing.delete(url); }));
    return this.renewing.get(url);
  }

  /** A request of the agent to the local server, passed on to the MCP server at `url` with the access token. */
  async proxy(req, res, url, name = 'this server') {
    const chunks = []; let size = 0;
    for await (const ch of req) { size += ch.length; if (size > MAX_BODY) { res.writeHead(413).end(); return; } chunks.push(ch); }
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    let rid = null; try { const j = body && JSON.parse(body.toString('utf8')); if (j && !Array.isArray(j) && (typeof j.id === 'string' || typeof j.id === 'number')) rid = j.id; } catch { /* not JSON */ }
    const say = (status, message) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: rid, error: { code: -32603, message } }));
    const pass = {};
    for (const h of ['content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']) if (req.headers[h]) pass[h] = String(req.headers[h]);
    const ac = new AbortController();
    const onClose = () => { if (!res.writableEnded) ac.abort(); };
    res.on?.('close', onClose);
    const go = (token) => this.fetch(url, { method: req.method, headers: { ...pass, 'user-agent': this.userAgent, authorization: `Bearer ${token}` }, body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body, redirect: 'error', signal: ac.signal });
    try {
      let token = await this.token(url);
      if (!token) return say(401, `Not signed in to ${name}. Sign in to it in the workbench (MCP servers), then start a new session.`);
      let r = await go(token);
      if (r.status === 401) {
        const failedTok = token;
        try { await r.body?.cancel(); } catch { /* read already */ }
        token = await this.token(url, true, failedTok);
        if (!token) return say(401, `The sign-in to ${name} ran out. Sign in to it again in the workbench (MCP servers).`);
        r = await go(token);
      }
      const out = {};
      r.headers.forEach((v, k) => { if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'www-authenticate', 'set-cookie'].includes(k)) out[k] = v; });
      res.writeHead(r.status, out);
      if (r.body) for await (const ch of r.body) res.write(ch);
      res.end();
    } catch (e) {
      if (ac.signal.aborted || res.headersSent) { res.destroy(); return; }
      say(502, `${name} is not reachable: ${e?.message || e}`);
    } finally { res.off?.('close', onClose); }
  }
}
