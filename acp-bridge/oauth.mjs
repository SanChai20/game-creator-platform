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
// The code alone is worth nothing: neither the site it passes through nor a page can redeem it without the verifier.
// The tokens never leave this computer: the agent gets 127.0.0.1 (local.mjs), and `proxy` adds the access token to
// each request and renews it when it runs out.
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { checkUrl } from './mcp.mjs';

export const authFile = (home = homedir()) => join(home, '.hearthcade', 'mcp-auth.json');
/** What every sign-in's `state` starts with, so the workbench page knows the code in its address is for a bridge. */
export const STATE_PREFIX = 'hcmcp_';
const PENDING_MS = 15 * 60_000, TIMEOUT_MS = 20_000, MAX_BODY = 32 * 1024 * 1024;

const fail = (message) => Object.assign(new Error(message), { mcp: true });
const b64 = (buf) => Buffer.from(buf).toString('base64url');
const okUrl = (u) => typeof u === 'string' && !checkUrl(u);

export class McpAuth {
  /** `redirect`: the workbench page the browser comes back to. `file` and `fetch` are for tests. */
  constructor(o = {}) {
    this.file = o.file || authFile();
    this.redirect = o.redirect || '';
    this.fetch = o.fetch || ((...a) => fetch(...a));
    this.clientName = o.clientName || 'HearthCade Workbench';
    this.userAgent = o.userAgent || 'hearthcade-acp';
    this.pending = new Map();   // state → { url, verifier, client, as, at }
    this.renewing = new Map();  // url → the renewal under way
  }

  // ----- what is kept: { [server url]: { as, client, tokens } } ----------------------------------------------------
  load() { try { const d = JSON.parse(readFileSync(this.file, 'utf8')); return d && typeof d === 'object' && !Array.isArray(d) ? d : {}; } catch { return {}; } }
  save(all) {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = this.file + '.' + process.pid + '.' + Math.random().toString(36).slice(2, 8) + '.tmp';
    writeFileSync(tmp, JSON.stringify(all, null, 1), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
  signedIn(url) { return !!this.load()[url]?.tokens?.access_token; }
  signOut(url) { const all = this.load(); if (all[url]) { delete all[url].tokens; this.save(all); } }

  async json(url, init) {
    const r = await this.fetch(url, { ...init, headers: { accept: 'application/json', 'user-agent': this.userAgent, ...(init?.headers || {}) }, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'follow' });
    let j = null; try { j = await r.json(); } catch { /* not JSON */ }
    return { r, j };
  }

  /** The authorization server of an MCP server: its endpoints, and the scopes the server names. */
  async discover(url) {
    const u = new URL(url);
    let meta = null, scope = '';
    // the server says where its metadata is when asked without a token; otherwise the well-known places
    const tries = [];
    try {
      const r = await this.fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'user-agent': this.userAgent }, body: JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: this.clientName, version: '1' } } }), signal: AbortSignal.timeout(TIMEOUT_MS) });
      const www = r.headers.get('www-authenticate') || '';
      const m = www.match(/resource_metadata="([^"]+)"/i); if (m && okUrl(m[1])) tries.push(m[1]);
      const sc = www.match(/scope="([^"]+)"/i); if (sc) scope = sc[1];
      try { await r.body?.cancel(); } catch { /* read already */ }
      if (r.ok) throw fail('This server answers without a sign-in: it does not use OAuth. Choose "Key or none" for it.');
    } catch (e) { if (e?.mcp) throw e; /* unreachable now: the well-known places may still answer */ }
    const path = u.pathname.replace(/\/+$/, '');
    if (path) tries.push(`${u.origin}/.well-known/oauth-protected-resource${path}`);
    tries.push(`${u.origin}/.well-known/oauth-protected-resource`);
    let issuer = u.origin;
    for (const t of tries) {
      try { const { r, j } = await this.json(t); if (r.ok && j && Array.isArray(j.authorization_servers) && okUrl(j.authorization_servers[0])) { issuer = j.authorization_servers[0]; if (!scope && Array.isArray(j.scopes_supported)) scope = j.scopes_supported.filter((s) => typeof s === 'string').join(' '); break; } } catch { /* the next place */ }
    }
    const i = new URL(issuer), ipath = i.pathname.replace(/\/+$/, '');
    const places = ipath
      ? [`${i.origin}/.well-known/oauth-authorization-server${ipath}`, `${i.origin}/.well-known/openid-configuration${ipath}`, `${i.origin}${ipath}/.well-known/openid-configuration`]
      : [`${i.origin}/.well-known/oauth-authorization-server`, `${i.origin}/.well-known/openid-configuration`];
    for (const p of places) {
      try { const { r, j } = await this.json(p); if (r.ok && j && okUrl(j.authorization_endpoint) && okUrl(j.token_endpoint)) { meta = j; break; } } catch { /* the next place */ }
    }
    if (!meta) throw fail('This server does not say how to sign in with OAuth. If it takes a key, choose "Key or none" and add it as a header.');
    if (Array.isArray(meta.code_challenge_methods_supported) && !meta.code_challenge_methods_supported.includes('S256')) throw fail('This server\'s sign-in does not support PKCE, so it cannot be used safely.');
    return { as: { authorization_endpoint: meta.authorization_endpoint, token_endpoint: meta.token_endpoint, registration_endpoint: okUrl(meta.registration_endpoint) ? meta.registration_endpoint : null }, scope: scope.slice(0, 1000) };
  }

  /** Begins a sign-in: the address to open in a browser. `clientId`: an app registered by hand (the file's "oauth"). */
  async start(url, clientId = null) {
    if (!this.redirect || checkUrl(this.redirect)) throw fail('This workbench cannot take a sign-in back.');
    if (checkUrl(url)) throw fail('That server\'s address cannot be used.');
    const { as, scope } = await this.discover(url);
    const all = this.load(), kept = all[url];
    let client = clientId ? { client_id: String(clientId) } : kept?.client?.redirect === this.redirect && kept.client.registration === as.registration_endpoint ? kept.client : null;
    if (!client) {
      if (!as.registration_endpoint) throw fail('This server does not let an app register itself. Register one with it by hand and put its id in the file: "oauth": { "client_id": "…" }.');
      const { r, j } = await this.json(as.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: this.clientName, redirect_uris: [this.redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', ...(scope ? { scope } : {}) }) });
      if (!r.ok || typeof j?.client_id !== 'string') throw fail(`The server turned down the workbench's registration (${r.status}${j?.error_description ? ': ' + String(j.error_description).slice(0, 160) : ''}).`);
      client = { client_id: j.client_id, ...(typeof j.client_secret === 'string' ? { client_secret: j.client_secret } : {}), redirect: this.redirect, registration: as.registration_endpoint };
    }
    all[url] = { ...(kept || {}), as, client }; this.save(all);
    const verifier = b64(randomBytes(48)), state = STATE_PREFIX + b64(randomBytes(24));
    for (const [k, p] of this.pending) if (Date.now() - p.at > PENDING_MS) this.pending.delete(k);
    this.pending.set(state, { url, verifier, client, as, at: Date.now() });
    const a = new URL(as.authorization_endpoint);
    for (const [k, v] of Object.entries({ response_type: 'code', client_id: client.client_id, redirect_uri: this.redirect, state, code_challenge: b64(createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256', resource: url, ...(scope ? { scope } : {}) })) a.searchParams.set(k, v);
    return { url: a.href, state };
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
    const tokens = await this.tokenCall(p.as, p.client, { grant_type: 'authorization_code', code, redirect_uri: this.redirect, code_verifier: p.verifier, resource: p.url });
    const all = this.load(); all[p.url] = { as: p.as, client: p.client, tokens }; this.save(all);
    return p.url;
  }

  /** The access token to use now, renewed when it has run out (or `force`); null when the creator must sign in again. */
  async token(url, force = false) {
    const e = this.load()[url];
    if (!e?.tokens?.access_token) return null;
    if (!force && e.tokens.expires_at - Date.now() > 60_000) return e.tokens.access_token;
    if (!e.tokens.refresh_token) return force ? null : e.tokens.access_token;
    if (!this.renewing.has(url)) this.renewing.set(url, (async () => {
      try {
        const was = e.tokens.access_token;
        const tokens = await this.tokenCall(e.as, e.client, { grant_type: 'refresh_token', refresh_token: e.tokens.refresh_token, resource: url });
        const all = this.load();
        // another agent's bridge renewed it meanwhile: both tokens work until theirs is used
        if (all[url]) { all[url].tokens = { ...tokens, refresh_token: tokens.refresh_token || e.tokens.refresh_token }; this.save(all); }
        return tokens.access_token || was;
      } catch (err) {
        // another agent's bridge on this computer may have renewed it first (a refresh token works once)
        const now = this.load()[url]?.tokens;
        if (now?.access_token && now.access_token !== e.tokens.access_token) return now.access_token;
        // refused for good: signed out, so the page offers to sign in again; a network failure keeps the token
        if (err?.oauth === 'invalid_grant' || err?.status === 400 || err?.status === 401) { this.signOut(url); return null; }
        return force ? null : e.tokens.access_token;
      } finally { this.renewing.delete(url); }
    })());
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
    const go = (token) => this.fetch(url, { method: req.method, headers: { ...pass, 'user-agent': this.userAgent, authorization: `Bearer ${token}` }, body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body });
    try {
      let token = await this.token(url);
      if (!token) return say(401, `Not signed in to ${name}. Sign in to it in the workbench (MCP servers), then start a new session.`);
      let r = await go(token);
      if (r.status === 401) {
        try { await r.body?.cancel(); } catch { /* read already */ }
        token = await this.token(url, true);
        if (!token) return say(401, `The sign-in to ${name} ran out. Sign in to it again in the workbench (MCP servers).`);
        r = await go(token);
      }
      const out = {};
      r.headers.forEach((v, k) => { if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'www-authenticate', 'set-cookie'].includes(k)) out[k] = v; });
      res.writeHead(r.status, out);
      if (r.body) for await (const ch of r.body) res.write(ch);
      res.end();
    } catch (e) {
      if (res.headersSent) { res.destroy(); return; }
      say(502, `${name} is not reachable: ${e?.message || e}`);
    }
  }
}
