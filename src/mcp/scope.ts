// Project-scoped authorization for MCP grants.
// A grant has either unrestricted access to all projects in the account (`allowedProjects === null`),
// or access limited to a specific set of project IDs chosen during OAuth or device authorization (`string[]`).
import { bad, forbidden, type Env, type Project, type User } from '../env';
import { accessProject } from '../collab';
import { type Access, type Action } from '../collab-core';

export interface McpAuthProps {
  userId?: string;
  client?: string;
  projectIds?: string[] | null;
}

export interface SelectableProject {
  id: string;
  slug: string;
  title: string;
  status: string;
  updated_at: number;
  role?: string;
}

export interface ScopedCtx {
  env: Env;
  user: User;
  allowedProjects: string[] | null;
  /** The tool being called: it decides the permission a member needs (TOOL_NEEDS). */
  tool?: string;
  /** Each project's access for this call, filled by scopedProject. */
  access?: Map<string, Access>;
}

/**
 * The permission each tool needs on a project (src/collab-core.ts NEEDS), the same table the console's routes check.
 * A tool not listed needs the owner, so a tool added later stays the owner's until someone decides otherwise. Tools that
 * write a workspace check main's protection or the branch themselves (src/collab.ts target), and tools with parts that
 * need more (prices on update_project, listing fields on game_metadata) check those parts.
 */
export const TOOL_NEEDS: Record<string, Action> = {
  list_projects: 'view', collaborators: 'view',
  list_files: 'dev_read', list_versions: 'dev_read', pull_version: 'dev_read', diff_versions: 'dev_read', game_standards: 'dev_read', engine_kit: 'dev_read',
  game_storage: 'dev_read', upload_files: 'dev_read', delete_files: 'dev_read', create_upload_url: 'dev_read', checkout_version: 'dev_read', deploy_preview: 'dev_read',
  game_metadata: 'dev_read', compatibility: 'dev_read', branches: 'dev_read', change_requests: 'dev_read',
  debug_preview: 'debug',
  update_project: 'edit_listing', game_data: 'game_data', game_room: 'game_data', build_skill: 'pricing',
  publish: 'publish', rollback: 'publish', unpublish: 'publish',
  jam: 'publish', // non-prize community jams and festivals only; official prize events are blocked from MCP
  playtest: 'playtest', // opens the preview to outside players
  coupons: 'pricing', // discounts and free copies of a paid game
  bundles: 'bundles', // sets prices across the owner's games: the owner's account, not one project
  community: 'community', // speaks for the game in public
  buyer_messages: 'buyers_read', // the game's buyers' conversations; drafts only, never sent (drafting checks buyers_reply)
  devlog: 'devlog', // posts news to the game's players
};

const MAX_SELECTED_PROJECTS = 500;

/** Normalizes `projectIds` from OAuth grant props. `null`/`undefined` means all projects; an array restricts access. */
export function normalizeProjectIds(raw: unknown): string[] | null {
  if (raw === null || raw === undefined) return null;
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** Parses `device_codes.project_ids` (NULL -> all projects; invalid JSON fails closed to `[]`). */
export function parseStoredProjectIds(raw: string | null | undefined): string[] | null {
  if (raw === null || raw === undefined || raw === '') return null;
  try {
    return normalizeProjectIds(JSON.parse(raw));
  } catch {
    return [];
  }
}

export function isProjectAllowed(allowedProjects: string[] | null, projectId: string): boolean {
  return allowedProjects === null || allowedProjects.includes(projectId);
}

/** Validates a user's project selection during consent: must be non-empty and owned by `userId`. */
export async function resolveAllowedProjects(env: Env, userId: string, requestedIds: unknown): Promise<string[]> {
  const ids = normalizeProjectIds(Array.isArray(requestedIds) ? requestedIds : []);
  if (!ids || !ids.length) {
    throw bad('Select at least one project, or choose "All projects".');
  }
  if (ids.length > MAX_SELECTED_PROJECTS) {
    throw bad(`At most ${MAX_SELECTED_PROJECTS} projects can be selected individually. Choose "All projects" instead.`);
  }
  const rows = await env.DB.prepare(
    `SELECT id FROM projects WHERE status != 'removed' AND id IN (SELECT value FROM json_each(?2))
       AND (owner_id = ?1 OR id IN (SELECT project_id FROM project_members WHERE user_id = ?1))`
  ).bind(userId, JSON.stringify(ids)).all<{ id: string }>();
  const owned = new Set(rows.results.map((r) => r.id));
  if (owned.size !== ids.length) {
    throw forbidden('One or more selected projects are not yours or shared with you.');
  }
  return ids;
}

/** Lists the projects `userId` owns or collaborates on (not removed) for OAuth/device consent project pickers. */
export async function listSelectableProjects(env: Env, userId: string): Promise<SelectableProject[]> {
  const rows = await env.DB.prepare(
    `SELECT p.id, p.slug, p.title, p.status, p.updated_at, CASE WHEN p.owner_id = ?1 THEN 'owner' ELSE m.role END AS role
       FROM projects p LEFT JOIN project_members m ON m.project_id = p.id AND m.user_id = ?1
      WHERE (p.owner_id = ?1 OR m.user_id IS NOT NULL) AND p.status != 'removed' ORDER BY p.updated_at DESC`
  ).bind(userId).all<SelectableProject>();
  return rows.results;
}

/**
 * Resolves a project by id or slug and enforces the user's access on it (the permission the tool needs, TOOL_NEEDS) and
 * the grant's project scope.
 */
export async function scopedProject(c: ScopedCtx, idOrSlug: string, need?: Action): Promise<Project> {
  const { p, access } = await accessProject(c.env, c.user, idOrSlug, need ?? (c.tool ? TOOL_NEEDS[c.tool] ?? 'owner_only' : 'owner_only'), c.tool ? `calling ${c.tool}` : 'this');
  // a platform admin's connection has only the access the person holds on the project, like anyone's (src/collab.ts accessFor)
  c.access?.set(p.id, access);
  if (c.allowedProjects !== null) {
    // Even if the authorizing user is an admin, a project-scoped agent may only touch the explicitly authorized projects.
    if (!c.allowedProjects.includes(p.id)) {
      throw forbidden(
        `This agent connection does not have access to project "${p.title}" (${p.id}).`,
        'Call list_projects to see which projects this connection can access, or ask the creator to reconnect and include this project.',
      );
    }
  }
  return p;
}

/** Refuses `create_project` when the MCP grant is restricted to specific existing projects. */
export function assertCanCreateProject(allowedProjects: string[] | null): void {
  if (allowedProjects !== null) {
    throw forbidden(
      'This agent connection is limited to selected projects and cannot create new projects.',
      'Ask the creator to reconnect this agent with "All projects" access if you need to create a new project.',
    );
  }
}

export const MCP_JAM_READ_ACTIONS = ['list', 'get'] as const;
export const MCP_JAM_MUTATE_ACTIONS = ['enter', 'withdraw'] as const;
export const MCP_BLOCKED_JAM_ACTIONS = ['configure_prizes', 'set_prizes', 'judge', 'score_jury', 'freeze', 'freeze_results', 'claim_award', 'claim_prize', 'payout', 'tax'] as const;

/**
 * Enforces the MCP boundary for jams and festivals (AGENTS.md):
 * - Read-only queries (`list`, `get`) are allowed for all jams and festivals.
 * - `enter` and `withdraw` are allowed ONLY for non-prize community jams and festivals.
 * - Entering or withdrawing from official prize events, configuring prizes, judging, freezing results,
 *   claiming awards, or touching any money, payout or tax data is strictly forbidden via MCP.
 */
export function assertMcpJamActionAllowed(action: string, isOfficialPrize: boolean, page?: string): void {
  if ((MCP_JAM_READ_ACTIONS as readonly string[]).includes(action)) return;
  if ((MCP_JAM_MUTATE_ACTIONS as readonly string[]).includes(action)) {
    if (isOfficialPrize) {
      const msg = action === 'enter'
        ? 'Official prize jams cannot be entered through MCP because entering requires accepting the Official Rules and eligibility terms directly.'
        : 'Official prize jam entries cannot be withdrawn through MCP.';
      const hint = page
        ? `Ask the project owner to manage this official entry directly on the web at ${page}.`
        : 'Ask the project owner to manage this official entry directly on the web.';
      throw forbidden(msg, hint);
    }
    return;
  }
  throw forbidden(
    'Prize configuration, judging, freezing results, claiming awards, and payout or tax actions are never available through MCP.',
    'Perform official prize, judging, award claim, and payout or tax actions directly on the web.',
  );
}
