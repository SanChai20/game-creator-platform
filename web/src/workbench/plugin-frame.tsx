// A plugin's own page in the isolated pane (design "plugin UI"; the frame is src/plugin-ui.ts).
//
// The HTML comes from the agent's computer, where the plugin's "ui" entry was confirmed (acp-bridge plugin_ui). This
// page never puts it in its own document: it opens the frame, sandboxed with scripts only (an opaque origin: no
// cookies, storage or access to this page), on the game site, with no network. It hands the frame the HTML, the
// theme and a port, and every message that comes back is checked against a short fixed list: put text in the message
// box (the creator still sends it), show a short notice, close the page. Nothing else is listened to.

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { t, useApp } from '../lib';
import { SLOT_TO_UI_PLACE } from '../../../src/plugin-ui';
import { pluginUi, pluginUiCall, readFile, uiStateGet, uiStateSet } from './store';
import { openPage, putInComposer, type PluginViewDecl } from './plugins';

/** The theme's tokens a plugin page gets, read from where the frame sits (so a plugin theme is in them). */
const TOKENS = [
  '--surface', '--sunk', '--paper', '--rise', '--high', '--text', '--text-2', '--text-3', '--text-rgb', '--line', '--line-2', '--fill', '--fill-2', '--fill-3',
  '--accent', '--accent-rgb', '--accent-text', '--on-accent', '--r-btn', '--accent-hi', '--accent-lo', '--accent-wash', '--focus-ring',
  '--r-xs', '--r-sm', '--r-md', '--r-lg', '--r-card', '--r-ctrl', '--font-sans', '--font-mono',
];
const SAFE = /^[^;{}<>\\]{0,200}$/;

// ----- what a page may read (permissions "ui:team", "ui:transcript", "ui:files"; step 3 of the design) ---------------
/** The workbench's data for the agent shown now, read only when a page asks (Workbench.tsx sets it on each render). */
export type FrameSource = { b: string; team: () => unknown; transcript: () => unknown };
const sources = new Map<string, FrameSource>();
let sourceRev = '';
const changeSubs = new Set<(what: string) => void>();
/** Releases the data closure kept for bridge `b` (or all bridges) when Workbench switches or unmounts. */
export function clearFrameSource(b?: string) {
  if (b) sources.delete(b);
  else { sources.clear(); sourceRev = ''; }
}
/** Sets where pages read from; `rev` says what changed (team, transcript), and pages that read it are told. */
export function setFrameSource(s: FrameSource | null, rev: { team: string; transcript: string }) {
  if (s) sources.set(s.b, s);
  const [team, tr] = sourceRev ? sourceRev.split('\n') : ['', ''];
  const next = rev.team + '\n' + rev.transcript;
  if (next === sourceRev) return;
  sourceRev = next;
  if (team !== rev.team) changeSubs.forEach((f) => f('team'));
  if (tr !== rev.transcript) changeSubs.forEach((f) => f('transcript'));
}
/** A path a page may read: relative to the workspace, no way up, nothing hidden (".env", ".git", ".ssh"…), no trailing dots, no keys. */
export function readablePath(raw: string): string | null {
  const p = String(raw || '').replace(/\\/g, '/').replace(/^\.\/+/, '').trim();
  if (!p || p.length > 400 || p.startsWith('/') || /^[a-z]:/i.test(p) || /[\u0000-\u001f]/.test(p)) return null;
  const parts = p.split('/').filter(Boolean);
  if (!parts.length) return null;
  for (let i = 0; i < parts.length; i++) {
    const rawPart = parts[i];
    if (rawPart === '..' || rawPart.startsWith('.') || /[.\s]$/.test(rawPart)) return null;
    if (/^(?:id_[^/]+|authorized_keys|known_hosts|credentials(?:\.[^/]+)?|secrets?(?:\.[^/]+)?)$/i.test(rawPart)) return null;
    if (/\.(?:pem|key|p12|pfx|keystore|jks)$/i.test(rawPart)) return null;
  }
  if (/secret|credential|password/i.test(p)) return null;
  return parts.join('/') || null;
}
const READ_NAME: Record<string, string> = { team: 'ui:team', transcript: 'ui:transcript', files: 'ui:files' };
function themeOf(el: Element) {
  const cs = getComputedStyle(el), vars: Record<string, string> = {};
  for (const k of TOKENS) { const v = cs.getPropertyValue(k).trim(); if (v && SAFE.test(v) && !/url\(/i.test(v)) vars[k] = v; }
  return { vars, night: document.documentElement.getAttribute('data-theme') === 'night' };
}

/** A plugin's own page. `onClose`: where it can close (a page, the drawer); in the rail and the strip it stays, and text
 *  it puts in the message box goes there without closing anything. */
export function PluginFrame({ b, v, onClose, context = {} }: { b: string; v: PluginViewDecl; onClose?: () => void; context?: Record<string, string> }) {
  const { toast } = useApp();
  const [page, setPage] = useState<{ html: string; hash: string; reads: string[]; connect: string[] } | null>(null);
  const [error, setError] = useState('');
  const frame = useRef<HTMLIFrameElement>(null);
  const close = useRef(onClose); close.current = onClose;
  const latest = useRef({ b, v, context, toast }); latest.current = { b, v, context, toast };

  useEffect(() => {
    let live = true;
    setPage(null); setError('');
    pluginUi(b, v.plugin, v.id).then((p) => { if (live) setPage(p); }, (e) => { if (live) setError(String(e?.message || e)); });
    return () => { live = false; };
  }, [b, v.key]);

  useLayoutEffect(() => {
    const el = frame.current;
    if (!page || !el) return;
    let port: MessagePort | null = null, started = false, loaded = false, last = '', unsub: (() => void) | null = null;
    // what the frame does to the rest of the workbench (fill the message box, open a page) needs the creator to be in it
    // now: they clicked or tabbed into it, so it is the page's focused element. A page in the rail or the strip that
    // nobody touched cannot type into the message box or take the conversation's place.
    const engaged = () => document.activeElement === el;
    // its toasts share the one toast line with the workbench's own: at most one every 3 s and 10 a minute, so a plugin
    // never hides the workbench's messages
    let toastAt: number[] = [];
    const toastOk = () => { const now = Date.now(); toastAt = toastAt.filter((x) => now - x < 60_000); if (toastAt.length >= 10 || (toastAt.length && now - toastAt[toastAt.length - 1] < 3000)) return false; toastAt.push(now); return true; };
    const closePort = () => {
      const p = port; port = null; p?.close();
      unsub?.(); unsub = null;
    };
    const sendTheme = () => {
      if (!port) return;
      const th = themeOf(el), k = JSON.stringify(th);
      if (k !== last) { last = k; port.postMessage({ type: 'theme', theme: th }); }
    };
    const onLoad = () => {
      if (!loaded) { loaded = true; return; }
      closePort();
    };
    const onMsg = (e: MessageEvent) => {
      // only the frame's first hello, from that frame itself (opaque sandbox origin 'null'), gets the page
      if (e.origin !== 'null') return;
      if (started || port || e.source !== el.contentWindow || e.data?.type !== 'hc-ready') return;
      started = true;
      const ch = new MessageChannel();
      port = ch.port1;
      const cur = latest.current;
      const uiPlace = SLOT_TO_UI_PLACE[cur.v.slot] || 'panel';
      // what it may read: asked for in the account (the view) and confirmed with the page on the computer
      const reads: string[] = (cur.v.reads || []).filter((k) => page.reads.includes(k));
      port.onmessage = (m) => {
        const x = m.data;
        if (!x || typeof x !== 'object') return;
        const cNow = latest.current;
        const nowUiPlace = SLOT_TO_UI_PLACE[cNow.v.slot] || 'panel';
        const nowDevPlace = typeof cNow.context?.devPlace === 'string' ? cNow.context.devPlace : null;
        const text = typeof x.text === 'string' ? x.text.slice(0, 8000) : '';
        const answer = (p: Promise<unknown>) => { const rid = x.rid; if (typeof rid !== 'number') return; p.then((value) => port?.postMessage({ type: 'reply', rid, ok: true, value }), (e) => port?.postMessage({ type: 'reply', rid, ok: false, error: String(e?.message || e).slice(0, 300) })); };
        if (x.type === 'compose' && text.trim()) { if (engaged()) { close.current?.(); putInComposer(text); } }
        else if (x.type === 'toast' && text.trim()) { if (toastOk()) cNow.toast(`${cNow.v.pluginName}: ${text.slice(0, 200)}`); }
        else if (x.type === 'close') close.current?.();
        // another page of the same plugin: by its view id. Only from a page the creator opened (the page or the drawer):
        // a page in the rail or the strip stays on all the time, and must not take the conversation's place unasked
        else if (x.type === 'open' && typeof x.view === 'string' && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(x.view) && (cNow.v.slot === 'page' || cNow.v.slot === 'side') && engaged()) openPage(`view:${cNow.v.plugin}.${x.view}`, 'frame');
        // its own plugin's tools, and its own small store in the account (isolated by pluginId + place): nothing of anyone else's
        else if (x.type === 'call' && typeof x.tool === 'string') answer(pluginUiCall(cNow.b, cNow.v.plugin, cNow.v.id, x.tool.slice(0, 110), x.args && typeof x.args === 'object' && !Array.isArray(x.args) ? x.args : {}));
        else if (x.type === 'state-get') answer(uiStateGet(cNow.v.plugin, nowUiPlace, nowDevPlace));
        else if (x.type === 'state-set') answer(uiStateSet(cNow.v.plugin, x.value ?? null, nowUiPlace, nowDevPlace).then(() => undefined));
        // the creator's data: only what the plugin asks for in the account and this computer confirmed with the page
        else if (x.type === 'read-team' || x.type === 'read-transcript' || x.type === 'read-file') {
          const what = x.type === 'read-team' ? 'team' : x.type === 'read-transcript' ? 'transcript' : 'files';
          const src = sources.get(cNow.b);
          if (!reads.includes(what)) answer(Promise.reject(new Error(`This page did not ask for the "${READ_NAME[what]}" permission, or this computer has not confirmed it.`)));
          else if (!src) answer(Promise.reject(new Error('This agent is not the one shown now.')));
          else if (what === 'team') answer(Promise.resolve(src.team()));
          else if (what === 'transcript') answer(Promise.resolve(src.transcript()));
          else {
            const path = readablePath(typeof x.path === 'string' ? x.path : '');
            answer(!path ? Promise.reject(new Error('Name a file of the workspace by its path inside it (hidden files and keys cannot be read).'))
              : readFile(cNow.b, path, true).then((f) => {
                  if (f.path && !readablePath(f.path)) throw new Error('Hidden files and keys cannot be read.');
                  if (f.kind === 'text') return { path: f.path, text: f.text, truncated: f.truncated };
                  if (f.kind === 'image') return { path: f.path, mime: f.mime, data: f.data };
                  if (f.kind === 'dir') return { path: f.path, entries: f.entries.filter((e) => readablePath(f.path ? f.path + '/' + e.name : e.name) !== null) };
                  throw new Error('That file is not text or an image.');
                }));
          }
        }
      };
      const off = reads.length ? (() => { const f = (what: string) => { if (reads.includes(what)) port?.postMessage({ type: 'changed', what }); }; changeSubs.add(f); return () => { changeSubs.delete(f); }; })() : null;
      unsub = off;
      const th = themeOf(el); last = JSON.stringify(th);
      el.contentWindow!.postMessage({ type: 'hc-init', html: page.html, theme: th, context: { ...cur.context, plugin: cur.v.plugin, view: cur.v.id, slot: cur.v.slot, place: uiPlace, lang: document.documentElement.lang || 'en', reads } }, '*', [ch.port2]);
    };
    el.addEventListener('load', onLoad);
    addEventListener('message', onMsg);
    // the theme follows: day/night on the root, a plugin theme on the body
    const mo = new MutationObserver(() => sendTheme());
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });
    mo.observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] });
    return () => { el.removeEventListener('load', onLoad); removeEventListener('message', onMsg); mo.disconnect(); closePort(); };
  }, [page]);

  if (error) return <p className="dim fs-sm">{error}</p>;
  if (!page) return <p className="dim fs-sm">{t('Loading…', '加载中…')}</p>;
  const allowedConnect = (v.connect || []).filter((o) => page.connect.includes(o));
  return (
    <iframe
      ref={frame}
      key={page.hash}
      className="wb-plg-frame"
      title={v.title}
      src={`/plugin-ui/frame${allowedConnect.length ? `?c=${encodeURIComponent(allowedConnect.join(' '))}` : ''}`}
      sandbox="allow-scripts"
      allow=""
      referrerPolicy="no-referrer"
    />
  );
}
