// A plugin's own page in the isolated pane (design "plugin UI"; the frame is src/plugin-ui.ts).
//
// The HTML comes from the agent's computer, where the plugin's "ui" entry was confirmed (acp-bridge plugin_ui). This
// page never puts it in its own document: it opens the frame, sandboxed with scripts only (an opaque origin: no
// cookies, storage or access to this page), on the game site, with no network. It hands the frame the HTML, the
// theme and a port, and every message that comes back is checked against a short fixed list: put text in the message
// box (the creator still sends it), show a short notice, close the page. Nothing else is listened to.

import { useEffect, useRef, useState } from 'react';
import { t, useApp } from '../lib';
import { pluginUi, pluginUiCall, uiStateGet, uiStateSet } from './store';
import { openPage, putInComposer, type PluginViewDecl } from './plugins';

/** The theme's tokens a plugin page gets, read from where the frame sits (so a plugin theme is in them). */
const TOKENS = [
  '--surface', '--sunk', '--paper', '--rise', '--high', '--text', '--text-2', '--text-3', '--text-rgb', '--line', '--line-2', '--fill', '--fill-2', '--fill-3',
  '--accent', '--accent-rgb', '--accent-text', '--on-accent', '--r-btn', '--accent-hi', '--accent-lo', '--accent-wash', '--focus-ring',
  '--r-xs', '--r-sm', '--r-md', '--r-lg', '--r-card', '--r-ctrl', '--font-sans', '--font-mono',
];
const SAFE = /^[^;{}<>\\]{0,200}$/;
function themeOf(el: Element) {
  const cs = getComputedStyle(el), vars: Record<string, string> = {};
  for (const k of TOKENS) { const v = cs.getPropertyValue(k).trim(); if (v && SAFE.test(v) && !/url\(/i.test(v)) vars[k] = v; }
  return { vars, night: document.documentElement.getAttribute('data-theme') === 'night' };
}

/** A plugin's own page. `onClose`: where it can close (a page, the drawer); in the rail and the strip it stays, and text
 *  it puts in the message box goes there without closing anything. */
export function PluginFrame({ b, v, onClose, context = {} }: { b: string; v: PluginViewDecl; onClose?: () => void; context?: Record<string, string> }) {
  const { toast } = useApp();
  const [page, setPage] = useState<{ html: string; hash: string } | null>(null);
  const [error, setError] = useState('');
  const frame = useRef<HTMLIFrameElement>(null);
  const close = useRef(onClose); close.current = onClose;

  useEffect(() => {
    let live = true;
    setPage(null); setError('');
    pluginUi(b, v.plugin, v.id).then((p) => { if (live) setPage(p); }, (e) => { if (live) setError(String(e?.message || e)); });
    return () => { live = false; };
  }, [b, v.key]);

  useEffect(() => {
    const el = frame.current;
    if (!page || !el) return;
    let port: MessagePort | null = null, last = '';
    const sendTheme = () => {
      if (!port) return;
      const th = themeOf(el), k = JSON.stringify(th);
      if (k !== last) { last = k; port.postMessage({ type: 'theme', theme: th }); }
    };
    const onMsg = (e: MessageEvent) => {
      // only the frame's first hello, from that frame itself, gets the page
      if (port || e.source !== el.contentWindow || e.data?.type !== 'hc-ready') return;
      const ch = new MessageChannel();
      port = ch.port1;
      port.onmessage = (m) => {
        const x = m.data;
        if (!x || typeof x !== 'object') return;
        const text = typeof x.text === 'string' ? x.text.slice(0, 8000) : '';
        const answer = (p: Promise<unknown>) => { const rid = x.rid; if (typeof rid !== 'number') return; p.then((value) => port?.postMessage({ type: 'reply', rid, ok: true, value }), (e) => port?.postMessage({ type: 'reply', rid, ok: false, error: String(e?.message || e).slice(0, 300) })); };
        if (x.type === 'compose' && text.trim()) { close.current?.(); putInComposer(text); }
        else if (x.type === 'toast' && text.trim()) toast(`${v.pluginName}: ${text.slice(0, 200)}`);
        else if (x.type === 'close') close.current?.();
        // another page of the same plugin: by its view id
        else if (x.type === 'open' && typeof x.view === 'string' && /^[a-z0-9][a-z0-9_-]{0,39}$/.test(x.view)) openPage(`view:${v.plugin}.${x.view}`);
        // its own plugin's tools, and its own small store in the account: nothing of anyone else's
        else if (x.type === 'call' && typeof x.tool === 'string') answer(pluginUiCall(b, v.plugin, v.id, x.tool.slice(0, 110), x.args && typeof x.args === 'object' && !Array.isArray(x.args) ? x.args : {}));
        else if (x.type === 'state-get') answer(uiStateGet(v.plugin));
        else if (x.type === 'state-set') answer(uiStateSet(v.plugin, x.value ?? null).then(() => undefined));
      };
      const th = themeOf(el); last = JSON.stringify(th);
      el.contentWindow!.postMessage({ type: 'hc-init', html: page.html, theme: th, context: { ...context, plugin: v.plugin, view: v.id, lang: document.documentElement.lang || 'en' } }, '*', [ch.port2]);
    };
    addEventListener('message', onMsg);
    // the theme follows: day/night on the root, a plugin theme on the body
    const mo = new MutationObserver(() => sendTheme());
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });
    mo.observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] });
    return () => { removeEventListener('message', onMsg); mo.disconnect(); port?.close(); };
  }, [page]);

  if (error) return <p className="dim fs-sm">{error}</p>;
  if (!page) return <p className="dim fs-sm">{t('Loading…', '加载中…')}</p>;
  return (
    <iframe
      ref={frame}
      key={page.hash}
      className="wb-plg-frame"
      title={v.title}
      src={`/plugin-ui/frame${v.connect?.length ? `?c=${encodeURIComponent(v.connect.join(' '))}` : ''}`}
      sandbox="allow-scripts"
      allow=""
      referrerPolicy="no-referrer"
    />
  );
}
