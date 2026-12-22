// The platform's documents as the creator assistant reads them. Pure module (tests/assistant.mjs loads it).
//
// There is no copy of any document here. Each one is read from where the sites publish it, so an edit to a guide, the
// docs page, a policy or a setting the text quotes (a fee, a refund window) reaches the assistant with the next deploy
// or settings change:
//   - the guides: web/public/guides/*.md as the sites serve them (/guides/index.json lists them);
//   - the platform summary: /llms.txt, written by the Worker from the live settings;
//   - pages drawn by the web app (the creator docs, the license page, the terms, creator distribution agreement,
//     selling and payout policy, privacy, cookies and refund policies, help and support): rendered in a real
//     browser from the live site, and kept until the site or its settings change (assistant/src/docs.ts keys the copy
//     by the site's build and settings).

export interface DocSource { id: string; title: string; kind: 'page' | 'text' | 'guide'; site: 'play' | 'creator'; path: string }

/** Pages the web app draws, read from the live site. */
export const PAGES: DocSource[] = [
  { id: 'creator-docs', title: 'Creator docs (connecting an agent, rules, engines, command line, features, progress, metadata, services, storage, money)', kind: 'page', site: 'creator', path: '/docs' },
  { id: 'creators', title: 'HearthCade Creator: what creators get and how it works (the creator site home page)', kind: 'page', site: 'creator', path: '/' },
  { id: 'license', title: 'Creator license: kinds, prices and what it includes', kind: 'page', site: 'creator', path: '/license' },
  { id: 'terms', title: 'Terms of service', kind: 'page', site: 'play', path: '/legal/terms' },
  { id: 'legal-creators', title: 'Creator distribution agreement', kind: 'page', site: 'play', path: '/legal/creators' },
  { id: 'legal-payouts', title: 'Selling and payout policy (the selling account, commission, payouts, refunds, disputes, taxes)', kind: 'page', site: 'play', path: '/legal/payouts' },
  { id: 'privacy', title: 'Privacy policy', kind: 'page', site: 'play', path: '/legal/privacy' },
  { id: 'cookies', title: 'Cookies and storage', kind: 'page', site: 'play', path: '/legal/cookies' },
  { id: 'refunds', title: 'Refund policy', kind: 'page', site: 'play', path: '/legal/refunds' },
  { id: 'support', title: 'Help and support', kind: 'page', site: 'play', path: '/support' },
];
export const SUMMARY: DocSource = { id: 'platform-summary', title: 'HearthCade in short: the platform, prices and fees, links (llms.txt)', kind: 'text', site: 'play', path: '/llms.txt' };

/** A guide from /guides/index.json. */
export const guideSource = (g: { topic: string; title: string; summary?: string }): DocSource => ({
  id: 'guide-' + g.topic, title: `Guide: ${g.title}${g.summary ? ` (${g.summary.slice(0, 160)})` : ''}`, kind: 'guide', site: 'creator', path: `/guides/${g.topic}.md`,
});

export const PART_CHARS = 10000;
/** A document cut into parts at paragraph breaks, each at most PART_CHARS long. */
export function parts(text: string, size = PART_CHARS): string[] {
  const out: string[] = [];
  let cur = '';
  for (const para of text.split(/\n{2,}/)) {
    const p = para.length > size ? para.match(new RegExp(`[\\s\\S]{1,${size}}`, 'g'))! : [para];
    for (const piece of p) {
      if (cur && cur.length + piece.length + 2 > size) { out.push(cur); cur = ''; }
      cur = cur ? cur + '\n\n' + piece : piece;
    }
  }
  if (cur) out.push(cur);
  return out.length ? out : [''];
}

/** Words to look for: latin words of 2+ letters, and pairs of CJK characters. */
export function terms(q: string): string[] {
  const s = q.toLowerCase();
  const words = s.match(/[a-z0-9][a-z0-9_-]+/g) || [];
  const cjk = (s.match(/[぀-ヿ㐀-鿿가-힯]+/g) || []).flatMap((run) => run.length < 2 ? [run] : Array.from({ length: run.length - 1 }, (_, i) => run.slice(i, i + 2)));
  const stop = new Set(['the', 'and', 'for', 'how', 'what', 'can', 'does', 'do', 'is', 'are', 'my', 'to', 'of', 'in', 'on', 'a', 'an', 'it', 'be', 'with', 'or']);
  return [...new Set([...words.filter((w) => !stop.has(w)), ...cjk])].slice(0, 24);
}

export interface Hit { id: string; title: string; part: number; score: number; snippet: string }
/** The passages that best match a query, across the documents given. */
export function search(docs: { src: DocSource; text: string }[], query: string, limit = 6): Hit[] {
  const ts = terms(query);
  if (!ts.length) return [];
  const hits: Hit[] = [];
  for (const { src, text } of docs) {
    const ps = parts(text);
    ps.forEach((p, pi) => {
      const paras = p.split(/\n{2,}/);
      for (let i = 0; i < paras.length; i++) {
        const win = paras.slice(i, i + 3).join('\n\n'), low = win.toLowerCase();
        let score = 0;
        for (const t of ts) { const n = low.split(t).length - 1; if (n) score += 1 + Math.log(n); }
        if (src.title.toLowerCase().split(/\W+/).some((w) => ts.includes(w))) score += 0.5;
        if (score > 0) hits.push({ id: src.id, title: src.title, part: pi + 1, score, snippet: win.length > 1400 ? win.slice(0, 1400) + '…' : win });
      }
    });
  }
  hits.sort((a, b) => b.score - a.score);
  const seen = new Set<string>(), out: Hit[] = [];
  for (const h of hits) {
    const k = h.id + ':' + h.snippet.slice(0, 80);
    if (seen.has(k) || out.some((o) => o.id === h.id && o.part === h.part && o.snippet.includes(h.snippet.slice(0, 200)))) continue;
    seen.add(k); out.push(h);
    if (out.length >= limit) break;
  }
  return out;
}
