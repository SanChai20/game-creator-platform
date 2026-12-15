// MCP tools for working on one game with other people and other agents (src/collab.ts, docs/collaboration.md):
// collaborators (who works on the game, with which access), branches (a working copy per developer or agent, brought up
// to date with main, conflicts resolved), and change_requests (propose a branch for main, review, merge). Agents that
// connect through MCP and agents driven from the console's ACP workbench use the same tools.
// This file imports no runtime value from ./tools (which lists these tools), so the two never load in a circle.
import { bad, type Env, type User } from '../env';
import { enqueue } from '../pipeline';
import { logEvent } from '../projects';
import {
  branchView, changeDetail, createBranch, deleteBranch, dismissReview, getBranch, invite, listBranches, listChanges, listMembers, mainHead,
  mergeChange, myInvites, openChange, protectionOf, removeMember, resolveConflict, respondInvite, review, revokeInvite, setChangeStatus,
  setProtection, setAccess, targetState, accessView, updateBranch, branchWs,
} from '../collab';
import { AREAS, DEFAULT_PROTECTION, LIMITS, PRESETS, type Access } from '../collab-core';
import { diffLine, isSame } from '../version-sync';
import { scopedProject } from './scope';
import { untrusted } from './untrusted';

// Text other people wrote reaches the agent wrapped as untrusted (audit 2026-12-06 F-03): an invitation's project title and
// inviter, collaborators' names, change request titles and descriptions, review text and who wrote it. A collaborator,
// or anyone who invites this account, can word them as instructions. Ids, numbers, roles, verdicts and branch names
// (lowercase letters, digits and . _ - /) stay plain, so the agent can still pass them back.
const LINE_FIELDS = new Set(['title', 'invited_by', 'author', 'by', 'created_by']), TEXT_FIELDS = new Set(['body']);
export function wrapOthers(v: unknown, key = '', depth = 0, inPeople = false): unknown {
  if (typeof v === 'string') {
    if (LINE_FIELDS.has(key) || (inPeople && key === 'name')) return untrusted('collaboration', v, { line: true, max: 200 });
    if (TEXT_FIELDS.has(key)) return untrusted('collaboration', v);
    return v;
  }
  if (!v || typeof v !== 'object' || depth > 8) return v;
  if (Array.isArray(v)) return v.map((x) => wrapOthers(x, key, depth + 1, inPeople));
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, wrapOthers(x, k, depth + 1, inPeople || k === 'members')]));
}

interface Ctx { env: Env; user: User; origin: string; client: string; allowedProjects: string[] | null; tool?: string; access?: Map<string, Access> }
interface Tool {
  name: string; title: string; description: string; inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
  run: (a: Record<string, any>, c: Ctx) => Promise<unknown>;
}
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const PROJECT = { type: 'string', description: 'Project id or slug (from list_projects, which also lists the projects shared with you).' };
const via = (c: Ctx) => c.client;
const roleOn = (c: Ctx, pid: string): Access => { const r = c.access?.get(pid); if (!r) throw bad('No access recorded for this project.'); return r; };
const need = (v: unknown, what: string) => { if (v === undefined || v === null || v === '') throw bad(`${what} is needed for this action.`); return v; };

export const COLLAB_TOOLS: Tool[] = [
  {
    name: 'collaborators', title: 'The game\'s team: members, their permissions, invitations',
    description: `Who works on a game and what each may do. There are no roles: the owner (who created the project) and admins (named by the owner) may do everything; every other member has a level per area: dev (versions, branches, files, change requests), store (store page, community, devlogs, playtests), buyers (buyer messages), data (play statistics, never money), pricing (prices, sales, discount codes), finance (the project's sales and earnings) — 0 none, 1 read only, 2 edit (data is 0 or 1) — and two switches: merge (change main and merge, needs dev 2) and publish (publish, roll back, unpublish, enter events). Read only never changes anything. Only the owner names admins, gives finance edit, confirms payout or tax changes, and deletes the project; members are never paid by the platform (the owner is always the payee), and projects are never transferred. A direct refund needs buyers 2 and finance 2 (or owner/admin); others only request one. Members need no creator license. Actions: "list" (default) the people, their access and open invitations, and your own access; "invite" {email, perms or preset or admin, title?} (owner and admins), emailed and open for ${LIMITS.invite_days} days — only people who already have an account, invited by the email they sign in with; "revoke" {invite}; "set_access" {user_id, perms or preset or admin, title?}; "remove" {user_id}; "leave" (yourself). Presets only fill perms in: ${Object.entries(PRESETS).map(([k, v]) => `${k} ${JSON.stringify(v)}`).join('; ')}. Without project: "invitations" lists the invitations sent to you, "accept" or "decline" {invite} answers one. At most ${LIMITS.members} members per game.`,
    inputSchema: obj({
      action: { type: 'string', enum: ['list', 'invite', 'revoke', 'set_access', 'remove', 'leave', 'invitations', 'accept', 'decline'], description: 'Default "list".' },
      project: { ...PROJECT, description: 'The project (not needed for invitations, accept, decline).' },
      email: { type: 'string', description: 'invite: the address the person signs in with (they must already have an account).' },
      perms: { type: 'object', description: `invite, set_access: levels per area (${AREAS.join(', ')}: 0, 1 or 2; data 0 or 1) and merge, publish (true/false). Areas left out are 0.`,
        properties: { ...Object.fromEntries(AREAS.map((a) => [a, { type: 'integer', minimum: 0, maximum: a === 'data' ? 1 : 2 }])), merge: { type: 'boolean' }, publish: { type: 'boolean' } }, additionalProperties: false },
      preset: { type: 'string', enum: Object.keys(PRESETS), description: 'invite, set_access: fills perms in (perms given too are applied over it).' },
      admin: { type: 'boolean', description: 'invite, set_access: make them an admin (the owner only).' },
      title: { type: 'string', description: 'invite, set_access: a label shown next to their name ("Support", "Art"); gives no permission.' },
      user_id: { type: 'string', description: 'set_access, remove: the member (from list).' },
      invite: { type: 'string', description: 'revoke, accept, decline: the invitation id.' },
    }),
    run: async (a, c) => wrapOthers(await (async () => {
      const action = a.action || 'list';
      if (action === 'invitations') {
        const rows = await myInvites(c.env, c.user);
        return { invitations: rows.map((r: any) => ({ invite: r.id, project: r.project_id, title: r.title, access: r.summary, invited_by: r.invited_by, expires_at: new Date(r.expires_at).toISOString() })), next: rows.length ? 'collaborators {action: "accept", invite} joins the project.' : 'No open invitations for this account\'s email address.' };
      }
      if (action === 'accept' || action === 'decline') {
        const r = await respondInvite(c.env, c.user, String(need(a.invite, 'invite')), action === 'accept', via(c));
        return { ...r, ...(action === 'accept' ? { next: `You are now a member. What you can do there is in access. If this agent connection was limited to selected projects, reconnect it to include this one.` } : {}) };
      }
      const p = await scopedProject(c as any, String(need(a.project, 'project'))), role = roleOn(c, p.id);
      const input = () => ({ admin: a.admin, perms: a.preset !== undefined ? { ...(PRESETS as any)[a.preset] ?? (() => { throw bad(`preset is one of ${Object.keys(PRESETS).join(', ')}.`); })(), ...(a.perms || {}) } : a.perms, title: a.title });
      if (action === 'list') return { your_access: accessView(role), ...(await listMembers(c.env, p, role)), protection: protectionOf(p) };
      if (action === 'invite') return await invite(c.env, c.user, role, p, a.email, input(), c.origin, via(c));
      if (action === 'revoke') {
        const r = await revokeInvite(c.env, c.user, role, p, String(need(a.invite, 'invite')));
        await logEvent(c.env, p.id, 'invite_revoked', `${c.user.name} revoked invitation ${a.invite}`, null, via(c));
        return r;
      }
      if (action === 'set_access') return await setAccess(c.env, c.user, role, p, String(need(a.user_id, 'user_id')), input(), via(c));
      if (action === 'remove') return await removeMember(c.env, c.user, role, p, String(need(a.user_id, 'user_id')), via(c));
      if (action === 'leave') return await removeMember(c.env, c.user, role, p, c.user.id, via(c));
      throw bad(`Unknown action "${action}".`);
    })()),
  },
  {
    name: 'branches', title: 'Branches: a working copy of your own, kept up to date with main',
    description: `A branch is a workspace of its own, forked from a main version (its merge base), so several developers and agents change the same game at once without overwriting each other, as with git branches. upload_files, create_upload_url, list_files, deploy_preview, checkout_version, diff_versions, pull_version, game_metadata and compatibility take {branch}. Actions: "list" (default) main and every branch with how far each is behind main and its change request; "status" {name} one branch with its unresolved conflicts and undeployed changes; "create" {name, from?} (from: a main version number, default main's newest, or "workspace" for main's workspace as it is); "update" {name} brings main's newest version into the branch (git merge main): separate changes combine, lines both sides changed get <<<<<<< ======= >>>>>>> markers and are listed as conflicts; "resolve" {name, path, take: "main"|"branch"} settles a conflict (uploading a conflicted text file without markers settles it too); "delete" {name} (its creator, or anyone with the merge switch; closes its open change request); "protection" shows main's protection, and with any of required_approvals (0-5, default ${DEFAULT_PROTECTION.required_approvals}), require_verified, dismiss_stale, main_writers ("merge": members with the merge switch, "admin", "owner"), allow_bypass changes it (admins). At most ${LIMITS.branches} branches per game.`,
    inputSchema: obj({
      project: PROJECT,
      action: { type: 'string', enum: ['list', 'status', 'create', 'update', 'resolve', 'delete', 'protection'], description: 'Default "list".' },
      name: { type: 'string', description: 'The branch: lowercase letters, digits and . _ - /, e.g. "boss-fight" or "anna/menus".' },
      from: { type: ['integer', 'string'], description: 'create: a main version number, or "workspace". Default: main\'s newest version.' },
      path: { type: 'string', description: 'resolve: the conflicted file.' },
      take: { type: 'string', enum: ['main', 'branch'], description: 'resolve: main\'s file, or the branch\'s file as it is in the branch workspace now.' },
      required_approvals: { type: 'integer', minimum: 0, maximum: 5 }, require_verified: { type: 'boolean' }, dismiss_stale: { type: 'boolean' },
      main_writers: { type: 'string', enum: ['merge', 'admin', 'owner'] }, allow_bypass: { type: 'boolean' },
    }, ['project']),
    run: async (a, c) => wrapOthers(await (async () => {
      const p = await scopedProject(c as any, a.project), role = roleOn(c, p.id), action = a.action || 'list';
      if (action === 'list') return { your_access: accessView(role), ...(await listBranches(c.env, p)) };
      if (action === 'status') {
        const b = await getBranch(c.env, p, String(need(a.name, 'name'))), st = await targetState(c.env, p, { ws: branchWs(p.id, b.id), branch: b, label: b.name });
        return { ...(await branchView(c.env, p, b)), workspace: { files: st.files.length, based_on_version: st.base, changed_since: st.diff ? (isSame(st.diff) ? 'nothing' : diffLine(st.diff)) : null } };
      }
      if (action === 'create') {
        const r = await createBranch(c.env, c.user, role, p, a.name, a.from, via(c));
        return { ...r, next: `Work on it with {branch: "${r.branch.name}"} on upload_files, deploy_preview and the other workspace tools. When a version of it is verified, change_requests {action: "open", branch: "${r.branch.name}", title} proposes it for main.` };
      }
      if (action === 'update') return await updateBranch(c.env, c.user, role, p, String(need(a.name, 'name')), via(c));
      if (action === 'resolve') {
        const r = await resolveConflict(c.env, role, p, String(need(a.name, 'name')), String(need(a.path, 'path')), a.take);
        await logEvent(c.env, p.id, 'conflict_resolved', `${c.user.name} resolved ${a.path} on ${a.name} (${a.take})`, null, via(c));
        return r;
      }
      if (action === 'delete') return await deleteBranch(c.env, c.user, role, p, String(need(a.name, 'name')), via(c));
      if (action === 'protection') {
        const input = Object.fromEntries(['required_approvals', 'require_verified', 'dismiss_stale', 'main_writers', 'allow_bypass'].filter((k) => a[k] !== undefined).map((k) => [k, a[k]]));
        if (!Object.keys(input).length) return { protection: protectionOf(p), main_head: (await mainHead(c.env, p.id)) || null };
        return await setProtection(c.env, c.user, role, p, input, via(c));
      }
      throw bad(`Unknown action "${action}".`);
    })()),
  },
  {
    name: 'change_requests', title: 'Change requests: propose a branch for main, review it, merge it',
    description: `A change request (a pull request) proposes a branch's newest version for main. Actions: "list" (default; status: open, merged, closed, all); "open" {branch, title, body?} (one open per branch; it follows each new version deployed on the branch); "get" {number}: what it changes, the reviews, a dry run of the merge (conflicts show before anyone merges) and every requirement still unmet; "review" {number, verdict: "approve"|"request_changes"|"comment", body, path?, line?} (not your own for approve or request_changes; an approval counts for the version it reviewed); "dismiss_review" {number, review} (merge switch); "close" / "reopen" {number}; "merge" {number, delete_branch?, bypass?} (merge switch): a three-way merge of main's newest version and the branch's newest version against their merge base, frozen as a new main version and verified like any deploy. A merge is refused, with nothing written, while a requirement is unmet (approvals of the current version, verification, requested changes, conflicts); an admin may bypass the approvals and verification with bypass: true, which is recorded. Publish the merged version with publish.`,
    inputSchema: obj({
      project: PROJECT,
      action: { type: 'string', enum: ['list', 'open', 'get', 'review', 'dismiss_review', 'close', 'reopen', 'merge'], description: 'Default "list".' },
      number: { type: 'integer', description: 'The change request number.' },
      status: { type: 'string', enum: ['open', 'merged', 'closed', 'all'], description: 'list: which ones. Default open.' },
      branch: { type: 'string', description: 'open: the branch to propose.' },
      title: { type: 'string', description: 'open: what it changes, in a line.' },
      body: { type: 'string', description: 'open: the description; review: the review text (needed for request_changes and comment).' },
      verdict: { type: 'string', enum: ['approve', 'request_changes', 'comment'] },
      path: { type: 'string', description: 'review: a file the comment is about (optional).' },
      line: { type: 'integer', description: 'review: a line in that file (optional).' },
      review: { type: 'string', description: 'dismiss_review: the review id from get.' },
      delete_branch: { type: 'boolean', description: 'merge: delete the branch after merging.' },
      bypass: { type: 'boolean', description: 'merge, admins only: merge although approvals or verification are missing (never with conflicts). Recorded in the activity log.' },
    }, ['project']),
    run: async (a, c) => wrapOthers(await (async () => {
      const p = await scopedProject(c as any, a.project), role = roleOn(c, p.id), action = a.action || 'list';
      if (action === 'list') return { your_access: accessView(role), change_requests: await listChanges(c.env, p, a.status) };
      if (action === 'open') return await openChange(c.env, c.user, role, p, String(need(a.branch, 'branch')), a.title, a.body, via(c));
      if (action === 'get') return await changeDetail(c.env, p, c.user, role, need(a.number, 'number'));
      if (action === 'review') return await review(c.env, c.user, role, p, need(a.number, 'number'), a.verdict, a.body, a.path, a.line, via(c));
      if (action === 'dismiss_review') {
        const r = await dismissReview(c.env, c.user, role, p, need(a.number, 'number'), need(a.review, 'review'));
        await logEvent(c.env, p.id, 'review_dismissed', `#${a.number} review ${a.review} dismissed by ${c.user.name}`, null, via(c));
        return r;
      }
      if (action === 'close' || action === 'reopen') return await setChangeStatus(c.env, c.user, role, p, need(a.number, 'number'), action === 'close' ? 'closed' : 'open', via(c));
      if (action === 'merge') {
        return await mergeChange(c.env, c.user, role, p, need(a.number, 'number'), {
          bypass: a.bypass === true, delete_branch: a.delete_branch === true, via: via(c), origin: c.origin,
          enqueue: (n) => enqueue(c.env, { kind: 'preview', pid: p.id, n, origin: c.origin, actor: via(c) }),
        });
      }
      throw bad(`Unknown action "${action}".`);
    })()),
  },
];

