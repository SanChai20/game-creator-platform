// The isolated pane for plugins' own pages (design "plugin UI", 2026-12-07).
//
// A plugin may bring a page of its own: one HTML file of its folder (a "ui" entry), confirmed on the creator's
// computer like any code. The workbench never runs that HTML in its own document. It opens this frame instead, in an
// <iframe sandbox="allow-scripts"> (an opaque origin: no cookies, no storage, no access to the page), served from a
// host of its own on the game site (plugin-ui.<GAME_HOST>), with a CSP that allows no network at all. The page hands
// the frame the plugin's HTML, the theme and a MessagePort; the frame puts the HTML in its own document and gives its
// scripts `window.hc`, whose every call is a message the page checks against a fixed list.

/** The host label of the frame on the game site: games are "gcp-<pid>-<env>", so it is never a game's. */
export const PLUGIN_UI_LABEL = 'plugin-ui';
export const PLUGIN_UI_PATH = '/plugin-ui/frame';

/** Valid UI state places for `(pluginId, place)` isolation: fixed shell surfaces or plugin-declared `views[].id`. */
export const UI_STATE_PLACES = ['panel', 'modal', 'drawer', 'tab'] as const;
export type UiStatePlace = typeof UI_STATE_PLACES[number];
export const SLOT_TO_UI_PLACE: Record<string, UiStatePlace> = {
  rail: 'panel', env: 'panel', board: 'panel', status: 'panel', bottom: 'panel',
  side: 'drawer', page: 'tab', modal: 'modal',
};
const VIEW_ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** Validates and normalizes `place` for `ui_state` isolation against `UI_STATE_PLACES` or plugin-declared `views[].id`. */
export function normalizeUiPlace(place: unknown, viewIds: readonly string[] = []): string | null {
  if (place === undefined || place === null || place === '') return 'panel';
  if (typeof place !== 'string') return null;
  const p = place.trim();
  if ((UI_STATE_PLACES as readonly string[]).includes(p)) return p;
  if (VIEW_ID_RE.test(p) && viewIds.includes(p)) return p;
  if (p in SLOT_TO_UI_PLACE) return SLOT_TO_UI_PLACE[p];
  return null;
}

/** Canonical `(pluginId, place)` storage key for isolated `ui_state`. */
export function uiStateScopeKey(pluginId: string, uiPlace: string): string {
  return `plg-ui-state:${pluginId}:${uiPlace}`;
}

/** The styles every plugin page starts from: the workbench's compact look, in the theme's colours. */
const HC_UI_CSS = `
:root{color-scheme:light}
:root[data-night]{color-scheme:dark}
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;background:var(--surface,#fff);color:var(--text,#1d1d1f);font:13px/1.5 var(--font-sans,system-ui,sans-serif)}
body{padding:14px 16px}
h1{font-size:16px;margin:0 0 10px}h2{font-size:14px;margin:14px 0 8px}h3{font-size:13px;margin:12px 0 6px}
p{margin:0 0 8px}
a{color:var(--accent,#2f6bff)}
code,pre,kbd{font-family:var(--font-mono,ui-monospace,monospace);font-size:12px}
pre{background:var(--sunk,#f3f3f5);border-radius:var(--r-md,8px);padding:8px 10px;overflow:auto}
.surface{background:var(--sunk,#f3f3f5);border-radius:var(--r-card,10px);padding:12px}
.surface-sub{background:var(--surface,#fff);border-radius:var(--r-md,8px);padding:8px 10px}
.row{display:flex;align-items:center;gap:8px}
.stack{display:flex;flex-direction:column;gap:8px}
.grow{flex:1;min-width:0}
.dim{color:var(--text-2,#6e6e73)}
.small{font-size:12px}
button,.btn{font:inherit;display:inline-flex;align-items:center;justify-content:center;gap:6px;height:28px;padding:0 12px;border:0;border-radius:var(--r-btn,4px);background:var(--fill,rgb(0 0 0 / .06));color:var(--text,#1d1d1f);cursor:pointer;white-space:nowrap}
button:hover,.btn:hover{background:var(--fill-2,rgb(0 0 0 / .1))}
button:disabled{opacity:.5;cursor:default}
.btn-primary{background:var(--accent,#2f6bff);color:var(--on-accent,#fff)}
.btn-primary:hover{background:var(--accent-hi,var(--accent,#2f6bff))}
input,select,textarea{font:inherit;height:28px;padding:0 10px;border:0;border-radius:var(--r-ctrl,8px);background:var(--sunk,#f3f3f5);color:var(--text,#1d1d1f);min-width:0}
textarea{height:auto;padding:6px 10px;resize:vertical}
input:focus,select:focus,textarea:focus,button:focus-visible{outline:2px solid rgb(var(--accent-rgb,47 107 255) / .45);outline-offset:1px}
.pill{display:inline-flex;align-items:center;height:20px;padding:0 8px;border-radius:var(--r-xs,3px);background:var(--fill,rgb(0 0 0 / .06));font-size:11px}
.pill.on{background:rgb(var(--accent-rgb,47 107 255) / .14);color:var(--accent,#2f6bff)}
table{border-collapse:collapse;width:100%}
th,td{text-align:left;padding:5px 8px}
tr+tr td{border-top:1px solid var(--line,rgb(0 0 0 / .08))}
hr{border:0;height:1px;background:var(--line,rgb(0 0 0 / .08));margin:12px 0}
`;

// The frame's own script. It waits for the page (its parent) to hand it a port with the plugin's HTML, then builds
// the document from it and runs the plugin's scripts, in order, with `window.hc` in place. Only the first hand-over
// counts. Everything the plugin asks for goes through the port; the page decides.
const BOOT = String.raw`(() => {
  let started = false, retry = 0, activePort = null;
  const HAS_NET = /*__HC_NET__*/ false;
  const MAX = 8000;
  const curUrl = new URL(location.href);
  const killPort = () => {
    const p = activePort;
    activePort = null;
    if (p) { try { p.close(); } catch {} }
  };
  const noopNull = () => null;
  try { Object.defineProperty(window, 'open', { value: noopNull, configurable: false }); } catch { try { window.open = noopNull; } catch {} }
  try { Object.defineProperty(Window.prototype, 'open', { value: noopNull, configurable: false }); } catch {}
  try {
    const locProto = Object.getPrototypeOf(location);
    if (locProto) {
      for (const m of ['assign', 'replace']) {
        try { Object.defineProperty(locProto, m, { value: () => { killPort(); }, configurable: false }); } catch {}
      }
    }
  } catch {}
  try {
    const origClick = HTMLElement.prototype.click;
    HTMLElement.prototype.click = function () {
      const tag = typeof this?.tagName === 'string' ? this.tagName.toUpperCase() : '';
      if (tag === 'A' || tag === 'AREA') {
        const href = (this.getAttribute('href') ?? this.getAttribute('xlink:href') ?? '').trim();
        const target = (this.getAttribute('target') || '').trim().toLowerCase();
        if (href && (!href.startsWith('#') || (target && target !== '_self'))) {
          if (!/^javascript:/i.test(href)) killPort();
          return;
        }
      }
      return origClick.apply(this, arguments);
    };
  } catch {}
  try {
    HTMLFormElement.prototype.submit = () => { killPort(); };
    if (HTMLFormElement.prototype.requestSubmit) HTMLFormElement.prototype.requestSubmit = () => { killPort(); };
  } catch {}
  const isSameDoc = (raw) => {
    try {
      const u = new URL(String(raw || ''), curUrl);
      return u.href.split('#')[0] === curUrl.href.split('#')[0];
    } catch { return false; }
  };
  addEventListener('click', (ev) => {
    const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [ev.target];
    for (const el of path) {
      if (!el || typeof el.tagName !== 'string') continue;
      const tag = el.tagName.toUpperCase();
      if (tag === 'A' || tag === 'AREA') {
        if (typeof el.hasAttribute === 'function' && el.hasAttribute('ping')) el.removeAttribute('ping');
        const hasHref = typeof el.hasAttribute === 'function' && (el.hasAttribute('href') || el.hasAttribute('xlink:href'));
        if (!hasHref) return;
        const href = (el.getAttribute('href') ?? el.getAttribute('xlink:href') ?? '').trim();
        const target = (el.getAttribute('target') || '').trim().toLowerCase();
        const hashOnly = href.startsWith('#');
        if (!hashOnly || (target && target !== '_self')) {
          ev.preventDefault();
          ev.stopImmediatePropagation();
          if (!hashOnly && !/^javascript:/i.test(href)) killPort();
        }
        return;
      }
    }
  }, true);
  addEventListener('submit', (ev) => {
    ev.preventDefault();
    const f = ev.target;
    const action = f && typeof f.getAttribute === 'function' ? (f.getAttribute('action') || '').trim() : '';
    const subAction = ev.submitter && typeof ev.submitter.getAttribute === 'function' ? (ev.submitter.getAttribute('formaction') || '').trim() : '';
    const dest = subAction || action;
    if (dest && !dest.startsWith('#') && !/^javascript:/i.test(dest)) killPort();
  }, true);
  window.navigation?.addEventListener('navigate', (ev) => {
    if (ev.destination?.sameDocument) return;
    const dest = ev.destination?.url || '';
    if (ev.canIntercept || !isSameDoc(dest)) {
      if (ev.cancelable) ev.preventDefault();
      killPort();
    }
  });
  addEventListener('pagehide', killPort);
  addEventListener('beforeunload', killPort);
  addEventListener('unload', killPort);
  addEventListener('message', (e) => {
    if (started || e.source !== parent || !e.data || e.data.type !== 'hc-init' || !e.ports || !e.ports[0]) return;
    started = true;
    clearInterval(retry);
    const port = e.ports[0], d = e.data, subs = { theme: new Set(), change: new Set() };
    activePort = port;
    const root = document.documentElement;
    const apply = (th) => {
      if (!th || typeof th !== 'object') return;
      for (const [k, v] of Object.entries(th.vars || {})) if (/^--[a-z0-9-]{1,40}$/.test(k) && typeof v === 'string') root.style.setProperty(k, v);
      if (th.night) root.setAttribute('data-night', ''); else root.removeAttribute('data-night');
    };
    let theme = d.theme || { vars: {}, night: false };
    apply(theme);
    port.onmessage = (m) => {
      const x = m.data;
      if (x && x.type === 'theme') { theme = x.theme; apply(theme); subs.theme.forEach((f) => { try { f(theme); } catch (err) { console.error(err); } }); }
      if (x && x.type === 'changed') subs.change.forEach((f) => { try { f(String(x.what || '')); } catch (err) { console.error(err); } });
      if (x && x.type === 'reply' && waiting.has(x.rid)) { const w = waiting.get(x.rid); waiting.delete(x.rid); x.ok ? w.resolve(x.value) : w.reject(new Error(String(x.error || 'It did not work.'))); }
    };
    const say = (type, text) => port.postMessage({ type, text: String(text == null ? '' : text).slice(0, MAX) });
    // a request the page answers (a tool call, the store): by a number of its own
    let seq = 0;
    const waiting = new Map();
    const ask = (msg) => new Promise((resolve, reject) => { const rid = ++seq; waiting.set(rid, { resolve, reject }); port.postMessage({ ...msg, rid }); });
    const hc = Object.freeze({
      get theme() { return theme; },
      context: Object.freeze({ ...(d.context || {}), place: String((d.context && d.context.place) || 'panel'), slot: String((d.context && d.context.slot) || '') }),
      on(ev, f) { if (subs[ev] && typeof f === 'function') { subs[ev].add(f); return () => subs[ev].delete(f); } return () => {}; },
      compose(text) { say('compose', text); },
      toast(text) { say('toast', text); },
      close() { port.postMessage({ type: 'close' }); },
      openPage(view) { port.postMessage({ type: 'open', view: String(view || '').slice(0, 40) }); },
      call(tool, args) { return ask({ type: 'call', tool: String(tool || ''), args: args && typeof args === 'object' ? args : {} }); },
      state: Object.freeze({ get() { return ask({ type: 'state-get', place: String((d.context && d.context.place) || 'panel') }); }, set(value) { return ask({ type: 'state-set', place: String((d.context && d.context.place) || 'panel'), value: value === undefined ? null : value }); } }),
      // what it may read, each with its own permission, confirmed on the computer (none: these refuse)
      reads: Object.freeze([...((d.context && Array.isArray(d.context.reads)) ? d.context.reads : [])]),
      team() { return ask({ type: 'read-team' }); },
      transcript() { return ask({ type: 'read-transcript' }); },
      files: Object.freeze({ read(path) { return ask({ type: 'read-file', path: String(path || '').slice(0, 500) }); } }),
    });
    Object.defineProperty(window, 'hc', { value: hc, enumerable: true });
    port.start();
    // the plugin's document: its styles and body, then its inline scripts in order (a script with src cannot load:
    // the pane has no network)
    const doc = new DOMParser().parseFromString(String(d.html || ''), 'text/html');
    if (doc.documentElement.lang) root.lang = doc.documentElement.lang;
    const scripts = [];
    const cleanCss = (css) => {
      if (HAS_NET) return String(css || '');
      const decoded = String(css || '')
        .replace(/\\([0-9a-f]{1,6})\s?/gi, (_, h) => {
          const cp = parseInt(h, 16);
          return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '\ufffd';
        })
        .replace(/\\([^\da-fA-F\r\n"'])/g, '$1')
        .replace(/\/\*[\s\S]*?\*\//g, '');
      return decoded
        .replace(/@import\b(?:\s)*(?:url\s*\((?:"[^"]*"|'[^']*'|[^)]*)\)|"[^"]*"|'[^']*')[^;{}\r\n]*(?:;|\r?\n|(?=\{)|$)/gi, '')
        .replace(/@import\b[^;{}\r\n]*(?:;|\r?\n|(?=\{)|$)/gi, '')
        .replace(/\burl\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*))\s*\)/gi, (m, q1, q2, uq) => {
          const u = String(q1 ?? q2 ?? uq ?? '').replace(/[\s\u0000-\u001f]+/g, '');
          return /^(?:data:|blob:|#|$)/i.test(u) ? m : 'url(about:invalid)';
        })
        .replace(/\b(?:-webkit-)?image-set\s*\(([^)]*)\)/gi, (m, inner) =>
          m.slice(0, m.indexOf('(') + 1) + inner.replace(/(url\s*\([^)]*\))|"([^"]*)"|'([^']*)'/gi, (seg, uFn, q1, q2) => {
            if (uFn) return uFn;
            const u = String(q1 ?? q2 ?? '').replace(/[\s\u0000-\u001f]+/g, '');
            return /^(?:data:|blob:|#|$)/i.test(u) ? seg : '"about:invalid"';
          }) + ')'
        );
    };
    const take = (n) => {
      for (const s of n.querySelectorAll('script')) { scripts.push(s); s.remove(); }
      for (const m of n.querySelectorAll('meta,base,link')) m.remove();
      return n;
    };
    for (const n of [...take(doc.head).childNodes]) {
      if (n.nodeName === 'STYLE') {
        const st = document.importNode(n, true);
        if (!HAS_NET) st.textContent = cleanCss(st.textContent);
        document.head.appendChild(st);
      }
    }
    for (const n of [...take(doc.body).childNodes]) {
      const imp = document.importNode(n, true);
      if (!HAS_NET && imp.nodeType === 1) {
        const el = imp;
        if (el.nodeName === 'STYLE') el.textContent = cleanCss(el.textContent);
        for (const st of el.querySelectorAll('style')) st.textContent = cleanCss(st.textContent);
        if (el.hasAttribute('style')) el.setAttribute('style', cleanCss(el.getAttribute('style')));
        for (const se of el.querySelectorAll('[style]')) se.setAttribute('style', cleanCss(se.getAttribute('style')));
      }
      document.body.appendChild(imp);
    }
    for (const a of doc.body.attributes) if (a.name === 'class' || a.name === 'style' || a.name.startsWith('data-')) document.body.setAttribute(a.name, a.name === 'style' && !HAS_NET ? cleanCss(a.value) : a.value);
    for (const s of scripts) {
      if (s.src) { console.warn('hc: a plugin page cannot load scripts from an address: put the script in the page.'); continue; }
      const t = (s.getAttribute('type') || '').trim().toLowerCase();
      if (t && t !== 'module' && t !== 'text/javascript' && t !== 'application/javascript') continue;
      const x = document.createElement('script');
      if (t === 'module') x.type = 'module';
      x.textContent = s.textContent;
      document.body.appendChild(x);
    }
    port.postMessage({ type: 'ready' });
  });
  const ping = () => { if (!started) parent.postMessage({ type: 'hc-ready' }, '*'); };
  ping();
  retry = setInterval(() => { if (started) clearInterval(retry); else ping(); }, 60);
  setTimeout(() => clearInterval(retry), 10000);
})();`;

const FRAME = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><style>${HC_UI_CSS}</style><script>${BOOT}</script></head><body></body></html>`;

/**
 * The frame, with a CSP that lets it run inline scripts and styles and reach nothing: no address to fetch, load, post a
 * form to or open as a frame. Only the workbench's own sites may hold it.
 */
/** The https addresses a page may reach, as the frame's address carries them (?c=<origin> <origin>): the ones its
 *  manifest names, which the creator confirmed with the page. Anything else in it is dropped. */
/** Whether `raw` is a public https origin safe for a sandboxed plugin frame to connect to (rejects loopback, private IPs, and IP literals). */
export function isSafeConnectOrigin(raw: unknown): string | null {
  let u: URL | null = null;
  try { u = new URL(String(raw)); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || u.origin === 'null') return null;
  const h = u.hostname.toLowerCase();
  if (!h.includes('.') || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return null;
  if (/^\d+(?:\.\d+){3}$/.test(h) || h.startsWith('[')) return null;
  if (!/^https:\/\/[a-z0-9-]+(\.[a-z0-9-]+)+(:\d{1,5})?$/i.test(u.origin)) return null;
  return u.origin.toLowerCase();
}
export function connectOrigins(raw: string | null): string[] {
  // only bare origins: the frame's address carries origins, so an entry with a path (or anything else) is dropped rather
  // than widened to its origin (the manifest check, isSafeConnectOrigin on its own, does the normalising)
  return [...new Set(String(raw || '').split(/\s+/).map((x) => { const o = isSafeConnectOrigin(x); return o && o === x.toLowerCase() ? o : null; }).filter((o): o is string => !!o))].slice(0, 8);
}
export function pluginUiFrame(ancestors: string[], connect: string[] = []): Response {
  const anc = [...new Set(ancestors.filter((o) => /^https?:\/\/[a-z0-9.:-]+$/i.test(o)))];
  const net = connectOrigins(connect.join(' ')).join(' ');
  const csp = [
    "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'", `img-src data: blob:${net ? ' ' + net : ''}`, 'font-src data:', 'media-src data: blob:',
    net ? `connect-src ${net}` : "connect-src 'none'", "frame-src 'none'", "worker-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'none'", "navigate-to 'none'", "manifest-src 'none'",
    `frame-ancestors ${anc.length ? anc.join(' ') : "'none'"}`,
  ].join('; ');
  return new Response(FRAME.replace('/*__HC_NET__*/ false', net ? 'true' : 'false'), {
    headers: {
      'content-type': 'text/html; charset=utf-8', 'content-security-policy': csp, 'cache-control': 'public, max-age=300', 'vary': 'accept-encoding',
      'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cross-origin-resource-policy': 'cross-origin',
      'permissions-policy': 'camera=(), microphone=(), geolocation=(), usb=(), serial=(), bluetooth=(), payment=(), clipboard-read=()',
      'x-robots-tag': 'noindex, nofollow',
    },
  });
}
