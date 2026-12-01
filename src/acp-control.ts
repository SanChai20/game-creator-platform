// What the rest of the site asks of an account's workbench relay (AcpHub in src/acp.ts) when the account changes: a
// sign-in ended, the account was suspended or lost its license, or was deleted. Kept apart from src/acp.ts so the
// account and admin routes do not load the workbench itself.
import type { Env } from './env';

export interface AcpHubControl {
  /** Closes the workbench pages of one sign-in (sessions.id). */
  closeLogin(login: string): Promise<number>;
  /** Closes every workbench page but those of this sign-in. */
  endOtherLogins(keep: string | null): Promise<number>;
  /** The account may not use the workbench now: its pages and agents stop. */
  closeAccount(): Promise<void>;
  /** The account was deleted: everything closes and the relay forgets its teams. */
  purge(): Promise<void>;
}
export const acpControl = (env: Env, uid: string): AcpHubControl | null =>
  env.ACP ? (env.ACP.get(env.ACP.idFromName(uid)) as unknown as AcpHubControl) : null;
