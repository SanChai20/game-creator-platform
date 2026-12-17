// The console's side of working together on a game (cookie sign-in): invitations, the people on a game, branches,
// change requests, reviews and merges. Every rule is in src/collab.ts and src/collab-core.ts, shared with the MCP
// tools (src/mcp/collab-tools.ts), so an agent and a person in the console are held to exactly the same checks.
import { Hono } from 'hono';
import { bad, type Env, type User } from '../env';
import { rateLimit, requireUser } from '../auth';
import {
  accessProject, branchView, changeDetail, createBranch, deleteBranch, dismissReview, getBranch, getChange, invite, listBranches, listChanges,
  listMembers, mergeChange, myInvites, openChange, removeMember, resolveConflict, respondInvite, review, revokeInvite,
  setChangeStatus, setProtection, setAccess, sharedProjects, accessView, updateBranch, branchWs, targetState, stopInvites, verifyStopInvites,
} from '../collab';
import { AREAS, LIMITS, PRESETS, can, type Action } from '../collab-core';
import { getVersion, logEvent } from '../projects';
import { auditList } from '../project-audit';
import { enqueue } from '../pipeline';
import { readSourceFile } from '../version-store';
import { diffFiles, diffLine, isSame, textDiff, type FileSig } from '../version-sync';
import { isText, parseJson } from '../util';

import type { AppVariables } from '../auth';
type App = { Bindings: Env; Variables: AppVariables };
export const collab = new Hono<App>();
const VIA = 'console';
const media = (origin: string, key: string | null) => (key ? `${origin}/api/media/${key}` : null);
async function body(c: any): Promise<Record<string, any>> { return c.req.json().catch(() => ({})); }
/** Writes are capped per person, so a stuck page or a script cannot hammer merges or reviews. */
const writeCap = (c: any, u: User) => rateLimit(c.env, 'collab_w:' + u.id, 240, 600);

// The "no more invitations to this address" link of an invitation email (audit 2026-12-06 F-09): signed for that address,
// so it works without signing in and stops only invitation emails to it. GET only verifies and renders a confirmation
// form so link-scanner prefetches cannot silently suppress invites; POST performs the mutation.
const escHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]!));
collab.get('/stop-invites', async (c) => {
  const e = c.req.query('e') || '', s = c.req.query('s') || '';
  const email = await verifyStopInvites(c.env, e, s);
  c.header('cache-control', 'no-store');
  if (!email) {
    return c.html('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Invitations</title><p style="font:16px system-ui;max-width:32em;margin:3em auto;padding:0 1em">This link is not valid.</p>', 400);
  }
  return c.html(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Invitations</title><main style="font:16px/1.5 system-ui;max-width:32em;margin:3em auto;padding:0 1em"><h1 style="font-size:20px;margin:0 0 12px">Stop invitation emails?</h1><p>Confirm to stop receiving project invitation emails at <b>${escHtml(email)}</b> from HearthCade.</p><form method="post" action="/api/collab/stop-invites"><input type="hidden" name="e" value="${escHtml(email)}"><input type="hidden" name="s" value="${escHtml(s)}"><button type="submit" style="font:inherit;padding:10px 18px;border-radius:6px;border:0;background:#17151c;color:#fff;cursor:pointer">Stop invitation emails</button></form></main>`, 200);
});
collab.post('/stop-invites', async (c) => {
  const ct = (c.req.header('content-type') || '').toLowerCase();
  let e: unknown = c.req.query('e'), s: unknown = c.req.query('s');
  if (ct.includes('application/json')) {
    const b = await body(c);
    e = b.e ?? e; s = b.s ?? s;
  } else if (ct.includes('application/x-www-form-urlencoded') || ct.includes('multipart/form-data')) {
    const f = await c.req.parseBody().catch(() => ({} as Record<string, any>));
    e = f.e ?? e; s = f.s ?? s;
  }
  const ok = await stopInvites(c.env, e, s);
  c.header('cache-control', 'no-store');
  return c.html(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Invitations</title><p style="font:16px system-ui;max-width:32em;margin:3em auto;padding:0 1em">${ok ? 'Done. This address gets no more invitation emails from HearthCade.' : 'This link is not valid.'}</p>`, ok ? 200 : 400);
});

collab.get('/mine', async (c) => {
  const u = requireUser(c), origin = c.get('reqOrigin') || c.get('origin');
  const [inv, shared] = await Promise.all([myInvites(c.env, u), sharedProjects(c.env, u.id)]);
  c.header('cache-control', 'private, no-store');
  return c.json({
    invitations: inv.map((r) => ({ id: r.id, kind: r.kind, perms: r.perms, summary: r.summary, title: r.member_title, created_at: r.created_at, expires_at: r.expires_at, project: { id: r.project_id, title: r.title, slug: r.slug, cover: media(origin, r.cover_key) }, invited_by: r.invited_by })),
    shared: shared.map((r) => ({ id: r.id, slug: r.slug, title: r.title, tagline: r.tagline, status: r.status, cover: media(origin, r.cover_key), kind: r.kind, perms: r.perms, areas: r.areas, summary: r.summary, member_title: r.member_title, owner: r.owner_name, open_changes: r.open_changes, updated_at: r.updated_at })),
  });
});

collab.post('/invites/:id/:answer{accept|decline}', async (c) => {
  const u = requireUser(c); await writeCap(c, u);
  return c.json(await respondInvite(c.env, u, c.req.param('id'), c.req.param('answer') === 'accept', VIA));
});

// ---- one project ----------------------------------------------------------------------------------------------------
/** The project and the caller's access. Branches and change requests need development read; the team needs membership. */
async function proj(c: any, need: Action = 'dev_read') {
  const u = requireUser(c);
  const { p, access } = await accessProject(c.env, u, c.req.param('id'), need);
  return { u, p, role: access };
}

// The project's activity log (src/project-audit.ts): the owner and admins. Entries about payout and tax details show their
// summary only to those with finance read.
collab.get('/projects/:id/audit', async (c) => {
  const { p, role } = await proj(c, 'audit_log');
  c.header('cache-control', 'private, no-store');
  const page = Math.max(1, Math.round(Number(c.req.query('page')) || 1)), per = Math.min(100, Math.max(5, Math.round(Number(c.req.query('per_page')) || 25)));
  const r = await auditList(c.env, p.id, { limit: per, offset: (page - 1) * per, details: can(role, 'finance_read') });
  return c.json({ ...r, page, per_page: per, pages: Math.max(1, Math.ceil(r.total / per)) });
});

collab.get('/projects/:id', async (c) => {
  const { p, role } = await proj(c, 'view'), origin = c.get('reqOrigin') || c.get('origin');
  const dev = can(role, 'dev_read');
  const [people, br, changes] = await Promise.all([listMembers(c.env, p, role), dev ? listBranches(c.env, p) : null, dev ? listChanges(c.env, p, 'open') : []]);
  c.header('cache-control', 'private, no-store');
  return c.json({
    project: { id: p.id, slug: p.slug, title: p.title, status: p.status, cover: media(origin, p.cover_key), preview_version: p.preview_version, live_version: p.status === 'live' ? p.live_version : null },
    access: accessView(role), areas: AREAS, presets: PRESETS, limits: { members: LIMITS.members, branches: LIMITS.branches },
    ...people, main: br?.main ?? null, branches: br?.branches ?? [], changes,
  });
});

collab.post('/projects/:id/invites', async (c) => {
  const { u, p, role } = await proj(c, 'view'), b = await body(c); await writeCap(c, u);
  return c.json(await invite(c.env, u, role, p, b.email, { admin: b.admin, perms: b.perms, title: b.title }, c.get('sites')?.creator || c.get('origin'), VIA));
});
collab.delete('/projects/:id/invites/:inv', async (c) => {
  const { u, p, role } = await proj(c, 'view'); await writeCap(c, u);
  const r = await revokeInvite(c.env, u, role, p, c.req.param('inv'));
  await logEvent(c.env, p.id, 'invite_revoked', `${u.name} revoked invitation ${c.req.param('inv')}`, null, VIA);
  return c.json(r);
});
collab.post('/projects/:id/members/:uid', async (c) => {
  const { u, p, role } = await proj(c, 'view'), b = await body(c); await writeCap(c, u);
  return c.json(await setAccess(c.env, u, role, p, c.req.param('uid'), { admin: b.admin, perms: b.perms, title: b.title }, VIA));
});
collab.delete('/projects/:id/members/:uid', async (c) => {
  const { u, p, role } = await proj(c, 'view'); await writeCap(c, u);
  return c.json(await removeMember(c.env, u, role, p, c.req.param('uid'), VIA));
});
collab.post('/projects/:id/protection', async (c) => {
  const { u, p, role } = await proj(c, 'view'), b = await body(c); await writeCap(c, u);
  return c.json(await setProtection(c.env, u, role, p, b, VIA));
});

// branches: a name may hold "/", so it travels in the body or the query, never the path
collab.get('/projects/:id/branch', async (c) => {
  const { p } = await proj(c), b = await getBranch(c.env, p, String(c.req.query('name') || ''));
  const st = await targetState(c.env, p, { ws: branchWs(p.id, b.id), branch: b, label: b.name });
  return c.json({ ...(await branchView(c.env, p, b)), workspace: { files: st.files.length, based_on_version: st.base, changed_since: st.diff ? (isSame(st.diff) ? null : diffLine(st.diff)) : null } });
});
collab.post('/projects/:id/branches', async (c) => {
  const { u, p, role } = await proj(c), b = await body(c); await writeCap(c, u);
  return c.json(await createBranch(c.env, u, role, p, b.name, b.from, VIA));
});
collab.post('/projects/:id/branches/:op{update|delete|resolve}', async (c) => {
  const { u, p, role } = await proj(c), b = await body(c); await writeCap(c, u);
  const name = String(b.name || ''), op = c.req.param('op');
  if (!name) throw bad('name is needed.');
  if (op === 'update') return c.json(await updateBranch(c.env, u, role, p, name, VIA));
  if (op === 'resolve') {
    const r = await resolveConflict(c.env, role, p, name, String(b.path || ''), b.take);
    await logEvent(c.env, p.id, 'conflict_resolved', `${u.name} resolved ${b.path} on ${name} (${b.take})`, null, VIA);
    return c.json(r);
  }
  return c.json(await deleteBranch(c.env, u, role, p, name, VIA));
});

// change requests
collab.get('/projects/:id/changes', async (c) => {
  const { p } = await proj(c);
  return c.json({ changes: await listChanges(c.env, p, c.req.query('status')) });
});
collab.post('/projects/:id/changes', async (c) => {
  const { u, p, role } = await proj(c), b = await body(c); await writeCap(c, u);
  return c.json(await openChange(c.env, u, role, p, String(b.branch || ''), b.title, b.body, VIA));
});
collab.get('/projects/:id/changes/:n', async (c) => {
  const { u, p, role } = await proj(c);
  c.header('cache-control', 'private, no-store');
  return c.json(await changeDetail(c.env, p, u, role, c.req.param('n')));
});
/** The line diffs of what a change request changes (its merge base against its newest version), capped. */
collab.get('/projects/:id/changes/:n/diff', async (c) => {
  const { p } = await proj(c), ch = await getChange(c.env, p, c.req.param('n'));
  const br = await c.env.DB.prepare('SELECT base_version, head_version FROM branches WHERE id = ?').bind(ch.branch_id).first<{ base_version: number | null; head_version: number | null }>();
  const head = ch.status === 'merged' ? ch.merged_head : br?.head_version;
  if (!head) return c.json({ files: [] });
  const [baseV, headV] = await Promise.all([br?.base_version ? getVersion(c.env, p.id, br.base_version) : null, getVersion(c.env, p.id, head)]);
  const A = parseJson<FileSig[]>(baseV?.files, []), B = parseJson<FileSig[]>(headV?.files, []), d = diffFiles(A, B);
  const out: { path: string; kind: string; diff?: string; truncated?: boolean; binary?: boolean }[] = [];
  let budget = 400_000;
  const text = async (n: number | null | undefined, path: string) => (n ? (await readSourceFile(c.env, p, { version: n }, path))?.text() ?? '' : '');
  for (const [kind, list] of [['changed', d.changed], ['added', d.added], ['removed', d.removed]] as const) for (const f of list) {
    if (!isText(f.path) || (f.bytes_before || 0) > 1_000_000 || (f.bytes_after || 0) > 1_000_000 || budget <= 0) { out.push({ path: f.path, kind, binary: !isText(f.path) }); continue; }
    const r = textDiff(kind === 'added' ? '' : await text(br?.base_version, f.path), kind === 'removed' ? '' : await text(head, f.path), f.path, { maxLines: 600 });
    if (!r) { out.push({ path: f.path, kind, truncated: true }); continue; }
    budget -= r.diff.length; out.push({ path: f.path, kind, diff: r.diff, ...(r.truncated ? { truncated: true } : {}) });
  }
  return c.json({ base: br?.base_version ?? null, head, summary: diffLine(d), files: out });
});
collab.post('/projects/:id/changes/:n/review', async (c) => {
  const { u, p, role } = await proj(c), b = await body(c); await writeCap(c, u);
  return c.json(await review(c.env, u, role, p, c.req.param('n'), b.verdict, b.body, b.path, b.line, VIA));
});
collab.post('/projects/:id/changes/:n/reviews/:rid/dismiss', async (c) => {
  const { u, p, role } = await proj(c); await writeCap(c, u);
  const r = await dismissReview(c.env, u, role, p, c.req.param('n'), c.req.param('rid'));
  await logEvent(c.env, p.id, 'review_dismissed', `#${c.req.param('n')} review ${c.req.param('rid')} dismissed by ${u.name}`, null, VIA);
  return c.json(r);
});
collab.post('/projects/:id/changes/:n/:op{close|reopen}', async (c) => {
  const { u, p, role } = await proj(c); await writeCap(c, u);
  return c.json(await setChangeStatus(c.env, u, role, p, c.req.param('n'), c.req.param('op') === 'close' ? 'closed' : 'open', VIA));
});
collab.post('/projects/:id/changes/:n/merge', async (c) => {
  const { u, p, role } = await proj(c), b = await body(c); await writeCap(c, u);
  const origin = c.get('origin');
  return c.json(await mergeChange(c.env, u, role, p, c.req.param('n'), {
    bypass: b.bypass === true, delete_branch: b.delete_branch === true, via: VIA, origin,
    enqueue: (n) => enqueue(c.env, { kind: 'preview', pid: p.id, n, origin, actor: VIA }),
  }));
});


