// Reading the platform's documents for the assistant (the sources are listed in docs-core.ts).
import puppeteer from '@cloudflare/puppeteer';
import { PAGES, SUMMARY, guideSource, type DocSource } from './docs-core';
import type { AEnv, Origins } from './env';

const enc = new TextEncoder();
async function sha(s: string) { return [...new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 20); }

/** A GET on the platform Worker (service binding), never over the internet and without anyone's session. */
async function platformGet(env: AEnv, url: string): Promise<Response> {
  return env.PLATFORM.fetch(new Request(url, { headers: { accept: '*/*', 'user-agent': 'HearthCade-Assistant' } }));
}
const originOf = (o: Origins, s: DocSource) => (s.site === 'play' ? o.play : o.creator);

let memo: { key: string; at: number } | null = null;
/**
 * What the site is right now: its build (the script the page loads) and its public settings. A rendered page is kept
 * under this key, so a deploy or a settings change makes the assistant read the pages again.
 */
export async function siteVersion(env: AEnv, o: Origins): Promise<string> {
  if (memo && Date.now() - memo.at < 60_000) return memo.key;
  const [html, cfg] = await Promise.all([
    platformGet(env, o.creator + '/docs').then((r) => r.text()).catch(() => ''),
    platformGet(env, o.creator + '/api/config').then((r) => r.text()).catch(() => ''),
  ]);
  const build = (html.match(/\/assets\/[\w.-]+\.js/g) || []).sort().join(',');
  let settings = cfg;
  try { const j = JSON.parse(cfg); settings = JSON.stringify(j.settings ?? j); } catch { /* keep the text */ }
  const key = await sha(build + '|' + settings);
  memo = { key, at: Date.now() };
  return key;
}

/** Every document the assistant can read: the pages, the summary and the guides the site lists today. */
export async function listDocs(env: AEnv, o: Origins): Promise<DocSource[]> {
  let guides: DocSource[] = [];
  try {
    const r = await platformGet(env, o.creator + '/guides/index.json');
    const j = await r.json<{ guides?: { topic: string; title: string; summary?: string }[] }>();
    guides = (j.guides || []).filter((g) => /^[a-z0-9-]+$/.test(g.topic)).map(guideSource);
  } catch { /* the guides are listed again on the next call */ }
  return [SUMMARY, ...PAGES, ...guides];
}

async function renderPage(env: AEnv, browser: Awaited<ReturnType<typeof puppeteer.launch>>, url: string): Promise<string> {
  const page = await browser.newPage();
  try {
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(url, { waitUntil: 'networkidle0', timeout: 30000 });
    // runs in the page: the text of the page's main area, as a reader sees it
    await page.waitForFunction(() => (((globalThis as any).document.querySelector('main')?.innerText) || '').trim().length > 200, { timeout: 15000 }).catch(() => {});
    const text = await page.evaluate(() => { const d = (globalThis as any).document; return (d.querySelector('main') || d.body).innerText as string; });
    return String(text || '').replace(/\n{3,}/g, '\n\n').trim();
  } finally { await page.close().catch(() => {}); }
}

const cacheKey = (ver: string, id: string) => `assistant/docs/${ver}/${id}.txt`;
const latestKey = (id: string) => `assistant/docs/latest/${id}.txt`;

/** Pages not yet rendered for this version of the site are rendered now (one browser for all of them). */
export async function renderMissing(env: AEnv, o: Origins, only?: string[]): Promise<number> {
  if (!env.BROWSER) return 0;
  const ver = await siteVersion(env, o);
  const todo: DocSource[] = [];
  for (const p of PAGES) if ((!only || only.includes(p.id)) && !(await env.FILES.head(cacheKey(ver, p.id)))) todo.push(p);
  if (!todo.length) return 0;
  const browser = await puppeteer.launch(env.BROWSER as any, { keep_alive: 30000 });
  let n = 0;
  try {
    for (const p of todo) {
      try {
        const text = await renderPage(env, browser, `${originOf(o, p)}${p.path}${p.path.includes('?') ? '&' : '?'}lang=en`);
        if (text.length < 200) continue;
        await Promise.all([env.FILES.put(cacheKey(ver, p.id), text), env.FILES.put(latestKey(p.id), text, { customMetadata: { ver, at: String(Date.now()) } })]);
        n++;
      } catch (e) { console.error('assistant doc render failed', p.id, String((e as Error)?.message || e).slice(0, 200)); }
    }
  } finally { await browser.close().catch(() => {}); }
  return n;
}

export interface DocText { src: DocSource; text: string; note?: string }
/** One document's full text, or null when it cannot be read right now. `render`: render a page that is missing. */
export async function readDoc(env: AEnv, o: Origins, src: DocSource, render = true): Promise<DocText | null> {
  if (src.kind !== 'page') {
    const r = await platformGet(env, originOf(o, src) + src.path).catch(() => null);
    if (!r || !r.ok) return null;
    return { src, text: (await r.text()).trim() };
  }
  const ver = await siteVersion(env, o);
  let obj = await env.FILES.get(cacheKey(ver, src.id));
  if (!obj && render) { await renderMissing(env, o, [src.id]).catch(() => 0); obj = await env.FILES.get(cacheKey(ver, src.id)); }
  if (obj) return { src, text: await obj.text() };
  const old = await env.FILES.get(latestKey(src.id));
  if (old) return { src, text: await old.text(), note: 'This copy is from an earlier version of the site; the live page may have changed since. Link the page for the latest text.' };
  return null;
}

/** Every document that can be read now without opening a browser (for search). */
export async function allDocs(env: AEnv, o: Origins): Promise<DocText[]> {
  const srcs = await listDocs(env, o);
  const got = await Promise.all(srcs.map((s) => readDoc(env, o, s, false).catch(() => null)));
  return got.filter((d): d is DocText => !!d && !!d.text);
}

export const pageUrl = (o: Origins, s: DocSource) => s.kind === 'guide' ? `${o.creator}${s.path}` : `${originOf(o, s)}${s.path}`;
