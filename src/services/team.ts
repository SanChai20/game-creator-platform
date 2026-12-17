// Layer 2 Team & Collaboration Domain Service.
// Delegates authorization and membership rules to src/collab-core.ts (NEEDS) and src/collab.ts.
import type { Env, Project, User } from '../env';
import { accessFor, accessProject, accessView, listMembers } from '../collab';
import {
  AREAS,
  NEEDS,
  PRESETS,
  accessText,
  can,
  isAction,
  needText,
  type Access,
  type Action,
  type Perms,
} from '../collab-core';

export {
  AREAS,
  NEEDS,
  PRESETS,
  accessFor,
  accessProject,
  accessText,
  accessView,
  can,
  isAction,
  listMembers,
  needText,
  type Access,
  type Action,
  type Perms,
};

/** Whether the user can moderate community features (review replies, board, clips, levels) via NEEDS.community. */
export async function canModerateCommunity(
  env: Env,
  user: Pick<User, 'id' | 'role'> | null | undefined,
  project: Pick<Project, 'id' | 'owner_id'>,
): Promise<boolean> {
  if (!user) return false;
  if (user.id === project.owner_id || user.role === 'admin') return true;
  const access = await accessFor(env, user, project);
  return can(access, 'community');
}

/** Whether the user has project read access (NEEDS.view / collaborator / owner / admin) to view unpublished project media. */
export async function canViewProjectMedia(
  env: Env,
  user: Pick<User, 'id' | 'role'> | null | undefined,
  project: Pick<Project, 'id' | 'owner_id'>,
): Promise<boolean> {
  if (!user) return false;
  if (user.id === project.owner_id || user.role === 'admin') return true;
  const access = await accessFor(env, user, project);
  return can(access, 'view');
}
