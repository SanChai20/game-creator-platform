// Realtime rooms for multiplayer games: a WebSocket relay with presence, a host, and a small shared
// snapshot. One Durable Object per (game, environment, room code). Uses WebSocket hibernation, so an
// idle room costs nothing. The first player in is the host; if the host leaves, the oldest peer takes over.
// Messages are JSON text frames, or binary frames in a small envelope (src/room-wire.ts) for games that pack their own
// data. Every socket has a message and byte budget, so one player (or one buggy loop) cannot flood the others.
// Spectators (w): friends watching a match. They get everything sent to the whole room and the snapshot, but they are not
// players: they never host, do not count toward the room's size, are not announced as peers, and cannot send. Players
// hear how many are watching ('watchers'). When the last player leaves, spectators are told the match ended.
import { DurableObject } from 'cloudflare:workers';
import type { Env } from './env';
// @ts-ignore plain JS module
import { bindingProblem } from './session-binding.js';
import { chargeTrialUse } from './trials';
import { RateBudget, decodeClientFrame, encodeRelayFrame } from './room-wire';
import { hmacHex, safeEqual } from './util';

interface Peer { id: string; name: string; at: number; w?: boolean; g?: string; e?: string; r?: string; uid?: string; s?: string; k?: string; x?: number; tr?: boolean; mr?: number }
const RECHECK_MS = 10_000;   // how often open sockets are checked against their play session (sign-out, trial end)
const MAX_MSG = 64 * 1024, MAX_STATE = 256 * 1024;
const DEFAULT_RATE = 60;          // messages per second per socket, sustained; bursts of twice that are allowed
const BYTES_PER_SECOND = 256 * 1024;
const MAX_WATCHERS = 50;

export class GameRoom extends DurableObject<Env> {
  // Per-socket budgets. In memory only: a room that hibernates has been idle, so a fresh budget on wake is right.
  private budgets = new Map<WebSocket, RateBudget>();
  private budget(ws: WebSocket, p: Peer): RateBudget {
    let b = this.budgets.get(ws);
    if (!b) this.budgets.set(ws, (b = new RateBudget(p.mr || DEFAULT_RATE, BYTES_PER_SECOND)));
    return b;
  }
  private peers(): { ws: WebSocket; p: Peer }[] {
    return this.all().filter((x) => !x.p.w);
  }
  private all(): { ws: WebSocket; p: Peer }[] {
    return this.ctx.getWebSockets().map((ws) => ({ ws, p: ws.deserializeAttachment() as Peer })).filter((x) => x.p).sort((a, b) => a.p.at - b.p.at);
  }
  private watchers(): { ws: WebSocket; p: Peer }[] { return this.all().filter((x) => x.p.w); }
  private host(): string | null { return this.peers()[0]?.p.id ?? null; }
  /** Players hear how many are watching. */
  private watching() { const n = this.watchers().length; for (const e of this.peers()) this.send(e.ws, { t: 'watchers', n }); }
  private send(ws: WebSocket, m: unknown) { try { ws.send(JSON.stringify(m)); } catch { /* closing */ } }
  /** Keeps room_presence in step with who is connected, so the console can show room occupancy. Never fails a join or leave.
      A room opening or emptying is written at once; joins and leaves in between are caught up by the next alarm (at most
      RECHECK_MS later), so a busy room does not write to the database on every join. */
  private written = -1;   // the player count room_presence last got from this instance (-1: not known, e.g. after waking)
  private async presence(p: Peer | null | undefined, players: number, catchUp = false) {
    if (!p?.g || !p.e || !p.r) return;
    if (!catchUp && players > 0 && this.written > 0) return;
    this.written = players;
    try {
      if (players > 0) await this.env.DB.prepare('INSERT INTO room_presence (project_id, env, room, players, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(project_id, env, room) DO UPDATE SET players = excluded.players, updated_at = excluded.updated_at').bind(p.g, p.e, p.r, players, Date.now()).run();
      else await this.env.DB.prepare('DELETE FROM room_presence WHERE project_id = ? AND env = ? AND room = ?').bind(p.g, p.e, p.r).run();
    } catch (e) { console.error('room presence', e); }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.headers.get('upgrade') !== 'websocket') return new Response('Expected a WebSocket', { status: 426 });
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    const q = url.searchParams, g = q.get('g') || undefined, e = q.get('e') || undefined, r = q.get('r') || undefined;
    const uid = q.get('uid') || undefined, s = q.get('s') || undefined, k = q.get('k') || undefined, x = Number(q.get('x')) || undefined, tr = q.get('tr') === '1';
    if (s && g && e && uid) {
      const nowMs = Date.now();
      if (tr && x && nowMs / 1000 > x) { this.send(pair[1], { t: 'error', code: 'session_ended', message: 'The free trial is over.' }); pair[1].close(4001, 'Session ended'); return new Response(null, { status: 101, webSocket: pair[0] }); }
      if (this.env.DB) {
        const problem = await bindingProblem(this.env.DB, { g, e, u: uid, k: k || 'player', s, tr: tr ? 1 : 0 }, nowMs).catch(() => null);
        if (problem) { this.send(pair[1], { t: 'error', code: 'session_ended', message: problem.message }); pair[1].close(4001, 'Session ended'); return new Response(null, { status: 101, webSocket: pair[0] }); }
      }
    }
    const watch = q.get('w') === '1';
    if (watch) {
      if (this.env.SESSION_SECRET) {
        const wts = Number(q.get('wts') || 0), wsig = q.get('wsig') || '';
        const fresh = Number.isFinite(wts) && Math.abs(Date.now() - wts) <= 60_000;
        const expected = g && e && r && uid && fresh ? await hmacHex(this.env.SESSION_SECRET, `room-watch|${g}|${e}|${r}|${uid}|${wts}`) : '';
        let ok = !!(expected && wsig && safeEqual(wsig, expected));
        if (!ok && this.env.DB) {
          const wt = q.get('watch_ticket') || q.get('ticket') || '';
          if (wt && g) {
            const row = await this.env.DB.prepare('UPDATE watch_tickets SET used_at = ?1 WHERE ticket = ?2 AND game_id = ?3 AND expires_at > ?1 AND used_at IS NULL AND (user_id IS NULL OR user_id = ?4) RETURNING scope').bind(Date.now(), wt, g, uid || '').first<{ scope: string }>().catch(() => null);
            if (row && (row.scope === `watch:${r}` || row.scope === r || row.scope === 'watch' || row.scope === '*')) ok = true;
          }
        }
        if (!ok) { pair[1].close(4003, 'Watch ticket required'); return new Response(null, { status: 101, webSocket: pair[0] }); }
      }
    }
    // Who is here is read only now: the checks above ask the database, and other players join while they wait (review
    // 2026-12-22, finding 19: two players joining together were both told they host, neither saw the other, and the room
    // went over its size). From here to the attachment only this object's own storage is waited for, which holds back
    // every other event. The room's size is fixed by whoever opens it, so a later joiner cannot raise it.
    const asked = Math.max(2, Math.min(Number(q.get('cap')) || 16, 64));
    let max = await this.ctx.storage.get<number>('cap');
    if (!max || !this.peers().length) { max = asked; await this.ctx.storage.put('cap', max); }
    if (g && e && r) {
      const acl = await this.ctx.storage.get<{ g: string; e: string; r: string }>('room_acl');
      if (!acl || !this.peers().length) await this.ctx.storage.put('room_acl', { g, e, r });
      else if (acl.g !== g || acl.e !== e || acl.r !== r) { pair[1].close(4003, 'Wrong room'); return new Response(null, { status: 101, webSocket: pair[0] }); }
    }
    const existing = this.peers();
    if (watch) {
      // a spectator: only into a room where a match is on, and only so many
      if (!existing.length) { pair[1].close(4004, 'No match to watch'); return new Response(null, { status: 101, webSocket: pair[0] }); }
      if (this.watchers().length >= MAX_WATCHERS) { pair[1].close(4003, 'Too many watching'); return new Response(null, { status: 101, webSocket: pair[0] }); }
      const wid = `w:${uid || 'p'}:${this.watchers().length + 1}:${Date.now() % 100000}`;
      pair[1].serializeAttachment({ id: wid, name: (q.get('name') || 'Player').slice(0, 40), at: Date.now(), w: true, g, e, r,
        uid, s, k, x, tr, mr: 5 } as Peer);
      const state = await this.ctx.storage.get<string>('state');
      this.send(pair[1], { t: 'welcome', id: wid, host: existing[0].p.id, peers: existing.map((e) => ({ id: e.p.id, name: e.p.name })), state: state ? JSON.parse(state) : null, spectator: true, watchers: this.watchers().length });
      this.watching();
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (existing.length >= max) { pair[1].close(4003, 'Room is full'); return new Response(null, { status: 101, webSocket: pair[0] }); }
    const base = uid || 'p';
    // The same account may join from two tabs; give each connection its own peer id.
    let id = base, i = 2;
    while (existing.some((e) => e.p.id === id)) id = `${base}#${i++}`;
    const peer: Peer = { id, name: (q.get('name') || 'Player').slice(0, 40), at: Date.now() + existing.length / 1000, g, e, r,
      uid, s, k, x, tr,
      mr: Math.max(5, Math.min(Number(q.get('mr')) || DEFAULT_RATE, 240)) };
    pair[1].serializeAttachment(peer);
    for (const e of existing) this.send(e.ws, { t: 'join', peer: { id: peer.id, name: peer.name } });
    const state = await this.ctx.storage.get<string>('state');
    this.send(pair[1], { t: 'welcome', id: peer.id, host: existing[0]?.p.id ?? peer.id, peers: existing.map((e) => ({ id: e.p.id, name: e.p.name })), state: state ? JSON.parse(state) : null, watchers: this.watchers().length });
    // spectators see the new player too
    for (const e of this.watchers()) this.send(e.ws, { t: 'join', peer: { id: peer.id, name: peer.name } });
    await this.presence(peer, existing.length + 1);
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(Date.now() + RECHECK_MS);
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  /** Closes sockets whose play session ended after they joined: signed out, switched account, suspended, a claimed
      guest, or a free trial that ran out. The check at join time alone would let them keep relaying for hours. */
  async alarm(): Promise<void> {
    const peers = this.all(), t = Date.now();
    for (const { ws, p } of peers) {
      if (!p.s || !p.g || !p.e || !p.uid) continue;
      let reason: string | null = null;
      if (p.tr && p.x && t / 1000 > p.x) reason = 'The free trial is over.';
      else {
        const problem = await bindingProblem(this.env.DB, { g: p.g, e: p.e, u: p.uid, k: p.k || 'player', s: p.s, tr: p.tr ? 1 : 0 }, t).catch(() => null);
        // a closed free-trial session still in the room was played until now (review 2026-12-20 F1)
        if (problem?.reason === 'trial_closed') await chargeTrialUse(this.env.DB, p.s, p.g, t).catch(() => null);
        if (problem) reason = problem.message;
      }
      if (reason) { this.send(ws, { t: 'error', code: 'session_ended', message: reason }); try { ws.close(4001, 'Session ended'); } catch { /* closing */ } await this.left(ws); }
    }
    const open = this.peers();
    if (open.length && open.length !== this.written) await this.presence(open[0].p, open.length, true);
    if (open.length || this.watchers().length) await this.ctx.storage.setAlarm(Date.now() + RECHECK_MS);
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    const me = ws.deserializeAttachment() as Peer;
    if (!me) return;
    if (me.w) {
      // a spectator only measures its delay; everything else it sends is ignored
      if (typeof raw === 'string' && raw.length < 200) { try { const m = JSON.parse(raw); if (m?.t === 'ping') this.send(ws, typeof m.n === 'number' && Number.isFinite(m.n) ? { t: 'pong', now: Date.now(), n: m.n } : { t: 'pong', now: Date.now() }); } catch { /* not JSON */ } }
      return;
    }
    const size = typeof raw === 'string' ? raw.length : raw.byteLength;
    const verdict = this.budget(ws, me).take(size, Date.now());
    if (verdict !== 'ok') {
      if (verdict === 'close') { this.send(ws, { t: 'error', code: 'rate_limited', message: 'Too many messages: the room closed this connection.' }); try { ws.close(4008, 'Too many messages'); } catch { /* closing */ } await this.left(ws); }
      else if (verdict === 'warn') this.send(ws, { t: 'error', code: 'rate_limited', message: `Too many messages: at most ${me.mr || DEFAULT_RATE} a second (and ${BYTES_PER_SECOND / 1024} KB a second) per player. Extra messages are dropped.` });
      return;
    }
    if (typeof raw !== 'string') return this.relayBinary(ws, me, raw);
    if (raw.length > MAX_STATE + 64) return;
    let m: { t?: string; to?: string; d?: unknown; at?: unknown; n?: unknown };
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'msg') {
      if (raw.length > MAX_MSG) return this.send(ws, { t: 'error', message: 'Message too large (64 KB max).' });
      // `at` is the sender's clock when it sent the message; receivers use it to play movement back smoothly (GCP.smooth)
      const out = JSON.stringify(typeof m.at === 'number' && Number.isFinite(m.at) ? { t: 'msg', from: me.id, d: m.d, at: m.at } : { t: 'msg', from: me.id, d: m.d });
      const to = m.to === 'host' ? this.host() : typeof m.to === 'string' ? m.to : null;
      for (const e of to ? this.peers() : this.all()) { if (e.ws !== ws && (!to || e.p.id === to)) { try { e.ws.send(out); } catch { /* closing */ } } }
    } else if (m.t === 'state') {
      if (this.host() !== me.id) return this.send(ws, { t: 'error', message: 'Only the host can set room state.' });
      const s = JSON.stringify(m.d ?? null);
      if (s.length > MAX_STATE) return this.send(ws, { t: 'error', message: 'Room state too large (256 KB max).' });
      // allowUnconfirmed: without it the Durable Object's output gate holds every outgoing message, the realtime relay
      // included, until the write is durable, so each setState put a hitch into everyone's movement stream.
      // The snapshot is only for late joiners; losing the last one in a crash is harmless.
      await this.ctx.storage.put('state', s, { allowUnconfirmed: true });
      for (const e of this.all()) if (e.ws !== ws) this.send(e.ws, { t: 'state', d: m.d });
    } else if (m.t === 'ping') this.send(ws, typeof m.n === 'number' && Number.isFinite(m.n) ? { t: 'pong', now: Date.now(), n: m.n } : { t: 'pong', now: Date.now() });
  }

  /** A binary frame: the envelope names the target and the send time; receivers get the sender's id in front of the payload. */
  private relayBinary(ws: WebSocket, me: Peer, raw: ArrayBuffer): void {
    if (raw.byteLength > MAX_MSG) return this.send(ws, { t: 'error', message: 'Message too large (64 KB max).' });
    const f = decodeClientFrame(raw);
    if (!f) return this.send(ws, { t: 'error', message: 'Malformed binary message: send binary data with room.send(arrayBuffer).' });
    const to = f.to === 'host' ? this.host() : f.to;
    const out = encodeRelayFrame(me.id, f.at, f.payload);
    for (const e of to ? this.peers() : this.all()) { if (e.ws !== ws && (!to || e.p.id === to)) { try { e.ws.send(out); } catch { /* closing */ } } }
  }

  /** For the game's creator (MCP game_room): who is here, who hosts, and the stored snapshot. Called over RPC only, never from a player's request. */
  async inspect(): Promise<{ players: { id: string; name: string; host: boolean; joined_at: string }[]; host: string | null; state_json: string | null }> {
    const peers = this.peers(), raw = await this.ctx.storage.get<string>('state');
    return { players: peers.map((e, i) => ({ id: e.p.id, name: e.p.name, host: i === 0, joined_at: new Date(Math.floor(e.p.at)).toISOString() })), host: peers[0]?.p.id ?? null, state_json: raw ?? null };
  }

  /** Clears a stuck room: drops the snapshot and, with kick, disconnects everyone (they can rejoin at once). */
  async reset(kick: boolean): Promise<{ cleared: boolean; disconnected: number }> {
    await this.ctx.storage.deleteAll();
    const peers = this.all();
    for (const e of peers) { this.send(e.ws, { t: 'state', d: null }); if (kick) try { e.ws.close(4000, 'Room reset by the game creator'); } catch { /* closing */ } }
    if (kick && peers.length) await this.presence(peers[0].p, 0);
    return { cleared: true, disconnected: kick ? peers.filter((e) => !e.p.w).length : 0 };
  }

  async webSocketClose(ws: WebSocket): Promise<void> { await this.left(ws); }
  async webSocketError(ws: WebSocket): Promise<void> { await this.left(ws); }

  private async left(ws: WebSocket): Promise<void> {
    this.budgets.delete(ws);
    const me = ws.deserializeAttachment() as Peer | null;
    // Once only per socket: a socket the room closed itself (session ended, flooding) also gets webSocketClose later,
    // and announcing the same leave twice would make clients see a second, wrong host change.
    if (!me) return;
    try { ws.serializeAttachment(null); } catch { /* closed */ }
    try { ws.close(1000); } catch { /* already closed */ }
    if (me.w) { this.watching(); return; }   // a spectator left: players only hear the new count
    const rest = this.peers().filter((e) => e.ws !== ws), watchers = this.watchers();
    for (const e of [...rest, ...watchers]) this.send(e.ws, { t: 'leave', id: me.id, host: rest[0]?.p.id ?? null });
    await this.presence(me, rest.length);
    if (!rest.length) {
      // the match is over for spectators too
      for (const e of watchers) { try { e.ws.serializeAttachment(null); e.ws.close(4004, 'The match ended'); } catch { /* closing */ } }
      await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll();   // empty rooms keep nothing
    }
  }
}
