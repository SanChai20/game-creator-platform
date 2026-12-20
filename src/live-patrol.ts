// The daily patrol of what is live (review 2026-12-20 "补充持续巡检"). It changes nothing: it finds what a release or a
// decision should never have left standing and tells the admins, who decide. Each finding names the game, so an admin can
// re-check that version (POST /api/admin/games/{id}/release/{n}/check) or take it down.
//
//  - a live version whose verification report has a finding a review cannot override (content refused, conduct, a copy);
//  - a version the platform took down for a violation that is live again;
//  - a live version that never had a content review while the review is on (it gets one before it can be released again);
//  - releases that went live on an admin's waiver yesterday;
//  - a game jam entry with a price while the jam keeps it free;
//  - one page of the games bucket checked by the bucket audit (src/audit.ts), continuing where yesterday's run stopped;
//  - games shown as not games by the verification (nothing in them answers the player), for a person to look at.
import type { Env } from './env';
import { confirmedFindings } from './projects';
import { getSettings } from './settings';
import { auditFiles } from './audit';
import { notifyAdmins } from './mail';
import { gameKindReview } from './release-gate';
import { now, parseJson } from './util';

export interface PatrolFinding { kind: string; game: string; slug: string; version: number | null; detail: string }
const DAY = 86400000;

export async function livePatrol(env: Env, at = now(), opts: { filesPage?: number; notify?: boolean } = {}): Promise<{ findings: PatrolFinding[]; files_checked: number }> {
  const s = await getSettings(env), out: PatrolFinding[] = [];
  const live = (await env.DB.prepare(`SELECT p.id, p.slug, p.live_version, p.violation_version, v.report, v.review
      FROM projects p JOIN versions v ON v.project_id = p.id AND v.n = p.live_version
      WHERE p.status = 'live' OR (p.status = 'offline' AND p.owners_only = 1) LIMIT 5000`).all<{ id: string; slug: string; live_version: number; violation_version: number | null; report: string | null; review?: string | null }>()).results;
  for (const g of live) {
    const rep = parseJson<{ checks?: { id: string }[]; originality?: { game?: string } }>(g.report, {});
    const f = confirmedFindings(rep);
    if (f.length) out.push({ kind: 'finding_live', game: g.id, slug: g.slug, version: g.live_version, detail: f.map((x) => `${x.label}${x.detail ? ` (${x.detail})` : ''}`).join('; ') });
    if (g.violation_version != null && g.live_version <= g.violation_version) out.push({ kind: 'violation_live', game: g.id, slug: g.slug, version: g.live_version, detail: `version ${g.live_version} is live although the platform took version ${g.violation_version} down` });
    if (s.content_check && !(rep.checks || []).some((c) => c && c.id === 'content')) out.push({ kind: 'never_reviewed', game: g.id, slug: g.slug, version: g.live_version, detail: 'its report has no content review' });
    const notGame = g.review === 'approved' ? null : gameKindReview(g);
    if (notGame) out.push({ kind: 'not_a_game', game: g.id, slug: g.slug, version: g.live_version, detail: `the verification found no game in it (${notGame}) and no admin has confirmed it is one` });
  }
  const waived = (await env.DB.prepare(`SELECT e.project_id, p.slug, e.version, e.detail FROM events e JOIN projects p ON p.id = e.project_id
      WHERE e.kind = 'release_waived' AND e.created_at >= ? ORDER BY e.created_at DESC LIMIT 200`).bind(at - DAY).all<{ project_id: string; slug: string; version: number | null; detail: string }>()).results;
  for (const w of waived) out.push({ kind: 'waived_release', game: w.project_id, slug: w.slug, version: w.version, detail: String(w.detail || '').slice(0, 200) });
  const paidJam = (await env.DB.prepare(`SELECT DISTINCT p.id, p.slug, p.live_version, p.price_cents, j.title FROM jam_entries e JOIN jams j ON j.id = e.jam_id JOIN projects p ON p.id = e.project_id
      WHERE e.disqualified_at IS NULL AND j.kind = 'jam' AND j.status = 'active' AND j.results_status != 'frozen' AND (j.featured = 1 OR j.voting_ends_at > ?) AND p.price_cents > 0 LIMIT 200`).bind(at).all<{ id: string; slug: string; live_version: number | null; price_cents: number; title: string }>()).results;
  for (const g of paidJam) out.push({ kind: 'paid_jam_entry', game: g.id, slug: g.slug, version: g.live_version, detail: `priced at ${g.price_cents} pence while entered in the jam "${g.title}", which keeps it free` });

  // one page of the bucket audit a day, from where the last run stopped; back to the start once it reaches the end
  let checked = 0;
  if (opts.filesPage !== 0 && env.FILES) {
    const state = await env.DB.prepare("SELECT v FROM patrol_state WHERE k = 'files_cursor'").first<{ v: string | null }>();
    const page = await auditFiles(env, state?.v || undefined, opts.filesPage || 1000).catch((e) => { console.error('patrol: bucket audit failed', String(e)); return null; });
    if (page) {
      checked = page.checked;
      for (const fl of page.flags.slice(0, 50)) {
        const m = /^p?v\/([a-z0-9]{6,16})\/(\d+)\//.exec(fl.key) || /^ws\/([a-z0-9]{6,16})\//.exec(fl.key);
        out.push({ kind: 'file_changed', game: m?.[1] || '', slug: '', version: m?.[2] ? Number(m[2]) : null, detail: `${fl.key}: ${fl.problem}` });
      }
      await env.DB.prepare("INSERT INTO patrol_state (k, v, at) VALUES ('files_cursor', ?1, ?2) ON CONFLICT(k) DO UPDATE SET v = excluded.v, at = excluded.at").bind(page.cursor, at).run();
    }
  }
  if (opts.notify !== false && out.length) {
    const lines = out.slice(0, 60).map((f) => `${f.kind}: ${f.slug ? `/g/${f.slug}` : f.game}${f.version != null ? ` v${f.version}` : ''}: ${f.detail}`);
    if (out.length > 60) lines.push(`… and ${out.length - 60} more.`);
    lines.push('Check a version with POST /api/admin/games/{id}/release/{n}/check, and take it down from Admin > Games if it breaks the rules.');
    await notifyAdmins(env, { category: 'safety', kind: 'live_patrol', subject: `Daily patrol: ${out.length} finding${out.length === 1 ? '' : 's'} on live games`, lines, dedupeKey: `live_patrol:${new Date(at).toISOString().slice(0, 10)}`, cooldownMs: 20 * 3600_000, immediate: false }).catch(() => 0);
  }
  return { findings: out, files_checked: checked };
}
