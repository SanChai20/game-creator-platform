// Where the workbench hub (AcpHub in src/acp.ts) keeps its state: teams, templates, plugins, plugin settings,
// per-place UI state, and R2 bundle upload checkpoints.
//
// In production (`storage.sql` present), AcpHub stores data in Durable Object SQLite tables (`kv_meta`,
// `acp_plugins`, `acp_plugin_settings`, `pending_uploads`) and performs a one-shot lazy KV -> SQLite migration on first
// access. In unit tests with KV-only storage mocks (`!storage.sql`), `createAcpStore` transparently falls back to a
// KV-backed implementation of the exact same `AcpStore` / `AcpStorageBackend` contract.
//
// No Cloudflare imports, so tests run it directly in Node.

/** The minimal KV part of Durable Object storage this module and its callers need. */
export interface KeyStore {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
}

export interface SqlStorageCursorLike {
  toArray?(): Record<string, unknown>[];
  [Symbol.iterator](): Iterator<Record<string, unknown>>;
}

export interface SqlStorageLike {
  exec(query: string, ...bindings: any[]): SqlStorageCursorLike;
}

export interface AcpStorageLike extends KeyStore {
  list?<T = unknown>(options?: { prefix?: string; limit?: number }): Promise<Map<string, T>>;
  deleteAll?(): Promise<void>;
  getAlarm?(): Promise<number | null>;
  setAlarm?(scheduledTime: number | Date): Promise<void>;
  deleteAlarm?(): Promise<void>;
  transactionSync?<T>(closure: () => T): T;
  sql?: SqlStorageLike;
}

/** One job at a time per key, in the order they were asked for; a job that fails does not stop the ones after it. */
export class KeyedLock {
  private tails = new Map<string, Promise<unknown>>();
  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tail: Promise<unknown> = next.catch(() => {}).finally(() => { if (this.tails.get(key) === tail) this.tails.delete(key); });
    this.tails.set(key, tail);
    return next;
  }
  get size() { return this.tails.size; }
  clear() { this.tails.clear(); }
}

/** A team record and the list of places. `max` places are remembered; past that, the oldest that `busy` says has no open
 *  tasks is forgotten (its record too, and `forget` tells the hub to drop its copy). */
export class TeamStore<T> {
  private locks = new KeyedLock();
  private list: string[] | null = null;
  constructor(private storage: KeyStore, private o: { max: number; busy: (place: string) => Promise<boolean>; forget: (place: string) => void }) {}

  private static readonly INDEX = '\u0000teams';   // the lock key of the list: no place can be named so
  private loaded(): Promise<string[]> {
    return this.list ? Promise.resolve(this.list) : this.storage.get<string[]>('teams').then((v) => (this.list ??= Array.isArray(v) ? [...v] : []));
  }

  /** The places with a record, as the list has them now. */
  places(): Promise<string[]> { return this.locks.run(TeamStore.INDEX, async () => [...await this.loaded()]); }

  /** Writes a place's record, then adds the place to the list if it is new there. */
  async save(place: string, team: T): Promise<void> {
    await this.locks.run(place, () => this.storage.put('team:' + place, team));
    await this.locks.run(TeamStore.INDEX, async () => {
      const list = await this.loaded();
      if (list.includes(place)) return;
      const next = [...list, place];
      for (let i = 0; next.length > this.o.max && i < next.length; ) {
        const g = next[i];
        if (g === place) { i++; continue; }
        const evicted = await this.locks.run(g, async () => {
          if (await this.o.busy(g)) return false;
          this.o.forget(g);
          await this.storage.delete('team:' + g);
          return true;
        });
        if (evicted) next.splice(i, 1);
        else i++;
      }
      await this.storage.put('teams', next);
      this.list = next;
    });
  }

  /** The account was deleted: the hub forgets everything (its storage is wiped by the caller). */
  reset() { this.list = null; this.locks.clear(); }
}

// ---------------------------------------------------------------------------------------------------------------------
// AcpStore: DO SQLite storage + one-shot lazy KV migration + transparent KV fallback for existing test mocks
// ---------------------------------------------------------------------------------------------------------------------

export const SQLITE_MIGRATED_KEY = '__sqlite_migrated_v1';
export const PENDING_UPLOAD_TTL_MS = 15 * 60_000;

export interface PendingUpload {
  upload_id: string;
  session_id: string;
  project_id: string;
  path: string;
  total_bytes: number;
  received_bytes: number;
  chunks_json: string;
  created_at: number;
  expires_at: number;
}

export interface AcpConnState {
  meta?: Record<string, unknown> | null;
  caps?: string[];
  boundCwd?: string;
  boundAgentId?: string;
  plugins?: { id: string; entries: string[] }[];
}

export interface AcpStorageBackend {
  readonly isSqlite: boolean;
  /** Key/value adapter for teams, templates, dev plugins, proposals, prefs, bundles, confirmations. */
  readonly kv: KeyStore;
  /** Key/value adapter passed to `PluginStore`: stores `plg:<id>` in `acp_plugins` when SQLite is active. */
  readonly pluginKv: KeyStore;
  ensureReady(): Promise<void>;
  getMeta<T = unknown>(key: string): Promise<T | undefined>;
  setMeta<T>(key: string, value: T): Promise<void>;
  deleteMeta(key: string): Promise<boolean>;

  getAllPluginSettings(): Promise<Record<string, Record<string, boolean | number | string>>>;
  getPluginSettings(pluginId: string): Promise<Record<string, boolean | number | string>>;
  setPluginSettings(pluginId: string, values: Record<string, boolean | number | string> | null): Promise<void>;

  getUiState(pluginId: string, place: string): Promise<unknown>;
  setUiState(pluginId: string, place: string, value: unknown): Promise<void>;
  deleteUiState(pluginId: string, place?: string): Promise<void>;

  getPendingUpload(uploadId: string): Promise<PendingUpload | null>;
  upsertPendingUpload(upload: PendingUpload): Promise<void>;
  deletePendingUpload(uploadId: string): Promise<boolean>;
  listPendingUploads(): Promise<PendingUpload[]>;
  listExpiredPendingUploads(nowMs: number): Promise<PendingUpload[]>;
  listBridgePendingUploads(bridgeId: string): Promise<PendingUpload[]>;

  getConnState(connId: string): Promise<AcpConnState | null>;
  setConnState(connId: string, state: AcpConnState): Promise<void>;
  deleteConnState(connId: string): Promise<void>;

  deleteAll(): Promise<void>;
}

export type AcpStore = AcpStorageBackend;

const LEGACY_STATIC_KEYS = [
  'uid',
  'teams',
  'templates',
  'tpls',
  'plgs',
  'plg-on',
  'plg-dev',
  'plg-props',
  'plg-prop-rejects',
  'plg-prefs',
  'plg-settings',
  'plg-bundles',
  'plg-confirm',
] as const;

const isMigratedKvKey = (k: string) =>
  (LEGACY_STATIC_KEYS as readonly string[]).includes(k) ||
  k.startsWith('team:') ||
  k.startsWith('tpl:') ||
  k.startsWith('plg:') ||
  k.startsWith('plg-ui-state:') ||
  k.startsWith('conn-state:');

function rowsOf(cursor: SqlStorageCursorLike): Record<string, unknown>[] {
  if (typeof cursor.toArray === 'function') return cursor.toArray();
  return [...cursor];
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function splitUiStateLegacyKey(key: string): { pluginId: string; place: string } {
  const rest = key.slice('plg-ui-state:'.length);
  const idx = rest.indexOf(':');
  if (idx > 0) return { pluginId: rest.slice(0, idx), place: rest.slice(idx + 1) || 'panel' };
  return { pluginId: rest, place: 'panel' };
}

function pluginEnabledFlag(switches: unknown, pluginId: string): number {
  if (!Array.isArray(switches)) return 1;
  const whole = switches.find(
    (s: any) => s && typeof s === 'object' && s.plugin === pluginId && (s.entry === null || s.entry === undefined) && (s.place === null || s.place === undefined),
  ) as { on?: unknown } | undefined;
  return whole && whole.on === false ? 0 : 1;
}

class SqliteAcpStore implements AcpStorageBackend {
  readonly isSqlite = true;
  private readyPromise: Promise<void> | null = null;
  private settingsLock = new KeyedLock();
  private uploadLock = new KeyedLock();

  constructor(private storage: AcpStorageLike, private sql: SqlStorageLike) {}

  readonly kv: KeyStore = {
    get: async <T = unknown>(key: string) => this.getMeta<T>(key),
    put: async <T>(key: string, value: T) => this.setMeta(key, value),
    delete: async (key: string) => this.deleteMeta(key),
  };

  readonly pluginKv: KeyStore = {
    get: async <T = unknown>(key: string): Promise<T | undefined> => {
      await this.ensureReady();
      if (key.startsWith('plg:')) {
        const id = key.slice(4);
        const rows = rowsOf(this.sql.exec('SELECT manifest_json FROM acp_plugins WHERE id = ?', id));
        if (!rows.length) return undefined;
        return parseJsonSafe<T | undefined>(rows[0].manifest_json, undefined);
      }
      return this.getMetaRaw<T>(key);
    },
    put: async <T>(key: string, value: T): Promise<void> => {
      await this.ensureReady();
      if (key.startsWith('plg:')) {
        const id = key.slice(4);
        const manifestJson = JSON.stringify(value);
        const sizeBytes = new TextEncoder().encode(manifestJson).byteLength;
        const obj = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
        const trust = typeof obj.source === 'string' ? obj.source : 'web';
        const installedAt = Number.isFinite(obj.installedAt) ? Number(obj.installedAt) : Date.now();
        const switches = await this.getMetaRaw<unknown>('plg-on');
        const enabled = pluginEnabledFlag(switches, id);
        this.sql.exec(
          `INSERT INTO acp_plugins (id, manifest_json, size_bytes, trust, enabled, installed_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             manifest_json = excluded.manifest_json,
             size_bytes = excluded.size_bytes,
             trust = excluded.trust,
             enabled = excluded.enabled,
             installed_at = excluded.installed_at`,
          id,
          manifestJson,
          sizeBytes,
          trust,
          enabled,
          installedAt,
        );
        return;
      }
      this.setMetaRaw(key, value);
      if (key === 'plg-on' && Array.isArray(value)) {
        const pluginRows = rowsOf(this.sql.exec('SELECT id FROM acp_plugins'));
        for (const r of pluginRows) {
          const pid = String(r.id || '');
          if (!pid) continue;
          this.sql.exec('UPDATE acp_plugins SET enabled = ? WHERE id = ?', pluginEnabledFlag(value, pid), pid);
        }
      }
    },
    delete: async (key: string): Promise<boolean> => {
      await this.ensureReady();
      if (key.startsWith('plg:')) {
        const id = key.slice(4);
        const had = rowsOf(this.sql.exec('SELECT 1 FROM acp_plugins WHERE id = ?', id)).length > 0;
        this.sql.exec('DELETE FROM acp_plugins WHERE id = ?', id);
        return had;
      }
      return this.deleteMetaRaw(key);
    },
  };

  private createTables() {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS acp_plugins (
        id TEXT PRIMARY KEY,
        manifest_json TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        trust TEXT NOT NULL,
        enabled INTEGER NOT NULL,
        installed_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS acp_plugin_settings (
        plugin_id TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        data_json TEXT NOT NULL,
        PRIMARY KEY (plugin_id, scope_key)
      );
      CREATE TABLE IF NOT EXISTS pending_uploads (
        upload_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        path TEXT NOT NULL,
        total_bytes INTEGER NOT NULL,
        received_bytes INTEGER NOT NULL,
        chunks_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pending_uploads_expires ON pending_uploads (expires_at);
      CREATE INDEX IF NOT EXISTS idx_pending_uploads_session ON pending_uploads (session_id);
    `);
  }

  private async collectLegacyKv(): Promise<Map<string, unknown>> {
    const found = new Map<string, unknown>();
    if (typeof this.storage.list === 'function') {
      const listed = await this.storage.list().catch(() => new Map<string, unknown>());
      for (const [k, v] of listed) {
        if (isMigratedKvKey(k) && v !== undefined) found.set(k, v);
      }
    }
    // Probe known static keys and derived dynamic keys in case storage.list is absent or partial in mocks
    for (const k of LEGACY_STATIC_KEYS) {
      if (found.has(k)) continue;
      const v = await this.storage.get(k).catch(() => undefined);
      if (v !== undefined) found.set(k, v);
    }
    const teams = found.get('teams');
    if (Array.isArray(teams)) {
      for (const p of teams) {
        if (typeof p !== 'string') continue;
        const k = 'team:' + p;
        if (!found.has(k)) {
          const v = await this.storage.get(k).catch(() => undefined);
          if (v !== undefined) found.set(k, v);
        }
      }
    }
    const tpls = found.get('tpls');
    if (Array.isArray(tpls)) {
      for (const id of tpls) {
        if (typeof id !== 'string') continue;
        const k = 'tpl:' + id;
        if (!found.has(k)) {
          const v = await this.storage.get(k).catch(() => undefined);
          if (v !== undefined) found.set(k, v);
        }
      }
    }
    const plgIds = new Set<string>();
    const plgs = found.get('plgs');
    if (Array.isArray(plgs)) for (const id of plgs) if (typeof id === 'string') plgIds.add(id);
    const dev = found.get('plg-dev');
    if (dev && typeof dev === 'object') {
      for (const list of Object.values(dev as Record<string, unknown>)) {
        if (Array.isArray(list)) for (const p of list) if (p && typeof (p as any).id === 'string') plgIds.add((p as any).id);
      }
    }
    for (const id of plgIds) {
      for (const k of ['plg:' + id, 'plg-ui-state:' + id]) {
        if (!found.has(k)) {
          const v = await this.storage.get(k).catch(() => undefined);
          if (v !== undefined) found.set(k, v);
        }
      }
    }
    return found;
  }

  ensureReady(): Promise<void> {
    if (!this.readyPromise) {
      this.readyPromise = this.init().catch((e) => {
        this.readyPromise = null;
        throw e;
      });
    }
    return this.readyPromise;
  }

  private async init(): Promise<void> {
    this.createTables();
    const flagRows = rowsOf(this.sql.exec('SELECT value FROM kv_meta WHERE key = ?', SQLITE_MIGRATED_KEY));
    if (flagRows.length && flagRows[0].value === '1') return;

    const legacy = await this.collectLegacyKv();
    const runTx = () => {
      const check = rowsOf(this.sql.exec('SELECT value FROM kv_meta WHERE key = ?', SQLITE_MIGRATED_KEY));
      if (check.length && check[0].value === '1') return false;
      const nowMs = Date.now();
      const plgOn = legacy.get('plg-on');
      for (const [k, val] of legacy) {
        if (k === 'plg-settings') {
          if (val && typeof val === 'object' && !Array.isArray(val)) {
            for (const [pid, settingsObj] of Object.entries(val as Record<string, unknown>)) {
              if (!pid || !settingsObj || typeof settingsObj !== 'object') continue;
              this.sql.exec(
                `INSERT INTO acp_plugin_settings (plugin_id, scope_key, data_json) VALUES (?, 'settings', ?)
                 ON CONFLICT(plugin_id, scope_key) DO UPDATE SET data_json = excluded.data_json`,
                pid,
                JSON.stringify(settingsObj),
              );
            }
          }
          continue;
        }
        if (k.startsWith('plg-ui-state:')) {
          const { pluginId, place } = splitUiStateLegacyKey(k);
          if (pluginId) {
            this.sql.exec(
              `INSERT INTO acp_plugin_settings (plugin_id, scope_key, data_json) VALUES (?, ?, ?)
               ON CONFLICT(plugin_id, scope_key) DO UPDATE SET data_json = excluded.data_json`,
              pluginId,
              'ui_state:' + place,
              JSON.stringify(val),
            );
          }
          continue;
        }
        if (k.startsWith('plg:')) {
          const pid = k.slice(4);
          const json = JSON.stringify(val);
          const sizeBytes = new TextEncoder().encode(json).byteLength;
          const obj = val && typeof val === 'object' ? (val as Record<string, unknown>) : {};
          const trust = typeof obj.source === 'string' ? obj.source : 'web';
          const installedAt = Number.isFinite(obj.installedAt) ? Number(obj.installedAt) : nowMs;
          const enabled = pluginEnabledFlag(plgOn, pid);
          this.sql.exec(
            `INSERT INTO acp_plugins (id, manifest_json, size_bytes, trust, enabled, installed_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
               manifest_json = excluded.manifest_json,
               size_bytes = excluded.size_bytes,
               trust = excluded.trust,
               enabled = excluded.enabled,
               installed_at = excluded.installed_at`,
            pid,
            json,
            sizeBytes,
            trust,
            enabled,
            installedAt,
          );
          continue;
        }
        this.sql.exec(
          `INSERT INTO kv_meta (key, value, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
          k,
          JSON.stringify(val),
          nowMs,
        );
      }
      this.sql.exec(
        `INSERT INTO kv_meta (key, value, updated_at) VALUES (?, '1', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        SQLITE_MIGRATED_KEY,
        nowMs,
      );
      return true;
    };

    const migrated = typeof this.storage.transactionSync === 'function' ? this.storage.transactionSync(runTx) : runTx();
    if (migrated) {
      for (const k of legacy.keys()) {
        await this.storage.delete(k).catch(() => {});
      }
    }
  }

  private getMetaRaw<T = unknown>(key: string): T | undefined {
    const rows = rowsOf(this.sql.exec('SELECT value FROM kv_meta WHERE key = ?', key));
    if (!rows.length) return undefined;
    return parseJsonSafe<T | undefined>(rows[0].value, undefined);
  }

  private setMetaRaw<T>(key: string, value: T): void {
    this.sql.exec(
      `INSERT INTO kv_meta (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      key,
      JSON.stringify(value),
      Date.now(),
    );
  }

  private deleteMetaRaw(key: string): boolean {
    const had = rowsOf(this.sql.exec('SELECT 1 FROM kv_meta WHERE key = ?', key)).length > 0;
    this.sql.exec('DELETE FROM kv_meta WHERE key = ?', key);
    return had;
  }

  async getMeta<T = unknown>(key: string): Promise<T | undefined> {
    await this.ensureReady();
    return this.getMetaRaw<T>(key);
  }

  async setMeta<T>(key: string, value: T): Promise<void> {
    await this.ensureReady();
    this.setMetaRaw(key, value);
  }

  async deleteMeta(key: string): Promise<boolean> {
    await this.ensureReady();
    return this.deleteMetaRaw(key);
  }

  async getAllPluginSettings(): Promise<Record<string, Record<string, boolean | number | string>>> {
    await this.ensureReady();
    const rows = rowsOf(this.sql.exec("SELECT plugin_id, data_json FROM acp_plugin_settings WHERE scope_key = 'settings'"));
    const out: Record<string, Record<string, boolean | number | string>> = {};
    for (const r of rows) {
      const pid = String(r.plugin_id || '');
      const parsed = parseJsonSafe<Record<string, boolean | number | string> | null>(r.data_json, null);
      if (pid && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) out[pid] = parsed;
    }
    return out;
  }

  async getPluginSettings(pluginId: string): Promise<Record<string, boolean | number | string>> {
    await this.ensureReady();
    const rows = rowsOf(this.sql.exec("SELECT data_json FROM acp_plugin_settings WHERE plugin_id = ? AND scope_key = 'settings'", pluginId));
    if (!rows.length) return {};
    return parseJsonSafe<Record<string, boolean | number | string>>(rows[0].data_json, {});
  }

  async setPluginSettings(pluginId: string, values: Record<string, boolean | number | string> | null): Promise<void> {
    await this.ensureReady();
    if (!values || !Object.keys(values).length) {
      this.sql.exec("DELETE FROM acp_plugin_settings WHERE plugin_id = ? AND scope_key = 'settings'", pluginId);
      return;
    }
    this.sql.exec(
      `INSERT INTO acp_plugin_settings (plugin_id, scope_key, data_json) VALUES (?, 'settings', ?)
       ON CONFLICT(plugin_id, scope_key) DO UPDATE SET data_json = excluded.data_json`,
      pluginId,
      JSON.stringify(values),
    );
  }

  async getUiState(pluginId: string, place: string): Promise<unknown> {
    await this.ensureReady();
    const rows = rowsOf(this.sql.exec('SELECT data_json FROM acp_plugin_settings WHERE plugin_id = ? AND scope_key = ?', pluginId, 'ui_state:' + place));
    if (!rows.length) return null;
    return parseJsonSafe(rows[0].data_json, null);
  }

  async setUiState(pluginId: string, place: string, value: unknown): Promise<void> {
    await this.ensureReady();
    if (value === null || value === undefined) {
      this.sql.exec('DELETE FROM acp_plugin_settings WHERE plugin_id = ? AND scope_key = ?', pluginId, 'ui_state:' + place);
      return;
    }
    this.sql.exec(
      `INSERT INTO acp_plugin_settings (plugin_id, scope_key, data_json) VALUES (?, ?, ?)
       ON CONFLICT(plugin_id, scope_key) DO UPDATE SET data_json = excluded.data_json`,
      pluginId,
      'ui_state:' + place,
      JSON.stringify(value),
    );
  }

  async deleteUiState(pluginId: string, place?: string): Promise<void> {
    await this.ensureReady();
    if (place) {
      this.sql.exec('DELETE FROM acp_plugin_settings WHERE plugin_id = ? AND scope_key = ?', pluginId, 'ui_state:' + place);
    } else {
      this.sql.exec("DELETE FROM acp_plugin_settings WHERE plugin_id = ? AND scope_key LIKE 'ui_state:%'", pluginId);
    }
    await this.storage.delete('plg-ui-state:' + pluginId).catch(() => {});
  }

  private rowToUpload(r: Record<string, unknown>): PendingUpload {
    return {
      upload_id: String(r.upload_id),
      session_id: String(r.session_id),
      project_id: String(r.project_id),
      path: String(r.path),
      total_bytes: Number(r.total_bytes) || 0,
      received_bytes: Number(r.received_bytes) || 0,
      chunks_json: String(r.chunks_json || '{}'),
      created_at: Number(r.created_at) || 0,
      expires_at: Number(r.expires_at) || 0,
    };
  }

  async getPendingUpload(uploadId: string): Promise<PendingUpload | null> {
    await this.ensureReady();
    const rows = rowsOf(this.sql.exec('SELECT * FROM pending_uploads WHERE upload_id = ?', uploadId));
    return rows.length ? this.rowToUpload(rows[0]) : null;
  }

  async upsertPendingUpload(u: PendingUpload): Promise<void> {
    await this.ensureReady();
    this.sql.exec(
      `INSERT INTO pending_uploads (upload_id, session_id, project_id, path, total_bytes, received_bytes, chunks_json, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(upload_id) DO UPDATE SET
         session_id = excluded.session_id,
         project_id = excluded.project_id,
         path = excluded.path,
         total_bytes = excluded.total_bytes,
         received_bytes = excluded.received_bytes,
         chunks_json = excluded.chunks_json,
         created_at = excluded.created_at,
         expires_at = excluded.expires_at`,
      u.upload_id,
      u.session_id,
      u.project_id,
      u.path,
      u.total_bytes,
      u.received_bytes,
      u.chunks_json,
      u.created_at,
      u.expires_at,
    );
  }

  async deletePendingUpload(uploadId: string): Promise<boolean> {
    await this.ensureReady();
    const had = rowsOf(this.sql.exec('SELECT 1 FROM pending_uploads WHERE upload_id = ?', uploadId)).length > 0;
    this.sql.exec('DELETE FROM pending_uploads WHERE upload_id = ?', uploadId);
    return had;
  }

  async listPendingUploads(): Promise<PendingUpload[]> {
    await this.ensureReady();
    return rowsOf(this.sql.exec('SELECT * FROM pending_uploads')).map((r) => this.rowToUpload(r));
  }

  async listExpiredPendingUploads(nowMs: number): Promise<PendingUpload[]> {
    await this.ensureReady();
    return rowsOf(this.sql.exec('SELECT * FROM pending_uploads WHERE expires_at <= ?', nowMs)).map((r) => this.rowToUpload(r));
  }

  async listBridgePendingUploads(bridgeId: string): Promise<PendingUpload[]> {
    await this.ensureReady();
    return rowsOf(this.sql.exec('SELECT * FROM pending_uploads WHERE session_id = ?', bridgeId)).map((r) => this.rowToUpload(r));
  }

  async getConnState(connId: string): Promise<AcpConnState | null> {
    const val = await this.getMeta<AcpConnState>('conn-state:' + connId);
    return val && typeof val === 'object' ? val : null;
  }

  async setConnState(connId: string, state: AcpConnState): Promise<void> {
    await this.setMeta('conn-state:' + connId, state);
  }

  async deleteConnState(connId: string): Promise<void> {
    await this.deleteMeta('conn-state:' + connId);
  }

  async deleteAll(): Promise<void> {
    await this.ensureReady();
    this.sql.exec(`
      DELETE FROM pending_uploads;
      DELETE FROM acp_plugin_settings;
      DELETE FROM acp_plugins;
      DELETE FROM kv_meta;
      INSERT INTO kv_meta (key, value, updated_at) VALUES ('__sqlite_migrated_v1', '1', ${Date.now()});
    `);
    await this.storage.deleteAll?.().catch(() => {});
    // On a SQLite-backed Durable Object, storage.deleteAll() drops the whole database, the tables and the migration flag
    // written above included. The next call builds them again instead of failing with "no such table" until the object
    // is evicted (review 2026-12-19 F2).
    this.readyPromise = null;
  }
}

class KvAcpStore implements AcpStorageBackend {
  readonly isSqlite = false;
  private uploadLock = new KeyedLock();

  constructor(private storage: AcpStorageLike) {}

  readonly kv: KeyStore = {
    get: <T = unknown>(key: string) => this.storage.get<T>(key),
    put: <T>(key: string, value: T) => this.storage.put(key, value),
    delete: (key: string) => this.storage.delete(key),
  };

  readonly pluginKv: KeyStore = this.kv;

  async ensureReady(): Promise<void> {}

  getMeta<T = unknown>(key: string): Promise<T | undefined> {
    return this.storage.get<T>(key);
  }

  setMeta<T>(key: string, value: T): Promise<void> {
    return this.storage.put(key, value);
  }

  deleteMeta(key: string): Promise<boolean> {
    return this.storage.delete(key);
  }

  async getAllPluginSettings(): Promise<Record<string, Record<string, boolean | number | string>>> {
    return (await this.storage.get<Record<string, Record<string, boolean | number | string>>>('plg-settings')) || {};
  }

  async getPluginSettings(pluginId: string): Promise<Record<string, boolean | number | string>> {
    const all = await this.getAllPluginSettings();
    return all[pluginId] || {};
  }

  async setPluginSettings(pluginId: string, values: Record<string, boolean | number | string> | null): Promise<void> {
    const all = { ...(await this.getAllPluginSettings()) };
    if (!values || !Object.keys(values).length) delete all[pluginId];
    else all[pluginId] = values;
    await this.storage.put('plg-settings', all);
  }

  private uiKey(pluginId: string, place: string): string {
    return `plg-ui-state:${pluginId}:${place}`;
  }

  async getUiState(pluginId: string, place: string): Promise<unknown> {
    const scoped = await this.storage.get(this.uiKey(pluginId, place));
    if (scoped !== undefined) return scoped ?? null;
    if (place === 'panel') return (await this.storage.get('plg-ui-state:' + pluginId)) ?? null;
    return null;
  }

  async setUiState(pluginId: string, place: string, value: unknown): Promise<void> {
    const key = this.uiKey(pluginId, place);
    if (value === null || value === undefined) {
      await this.storage.delete(key);
      if (place === 'panel') await this.storage.delete('plg-ui-state:' + pluginId);
      return;
    }
    await this.storage.put(key, value);
  }

  async deleteUiState(pluginId: string, place?: string): Promise<void> {
    if (place) {
      await this.storage.delete(this.uiKey(pluginId, place));
      if (place === 'panel') await this.storage.delete('plg-ui-state:' + pluginId);
      return;
    }
    await this.storage.delete('plg-ui-state:' + pluginId);
    const prefix = `plg-ui-state:${pluginId}:`;
    if (typeof this.storage.list === 'function') {
      const listed = await this.storage.list({ prefix }).catch(() => new Map<string, unknown>());
      for (const k of listed.keys()) await this.storage.delete(k).catch(() => {});
    } else {
      for (const p of ['panel', 'modal', 'drawer', 'tab']) await this.storage.delete(prefix + p).catch(() => {});
    }
  }

  private async readUploads(): Promise<Record<string, PendingUpload>> {
    return (await this.storage.get<Record<string, PendingUpload>>('pending-uploads')) || {};
  }

  async getPendingUpload(uploadId: string): Promise<PendingUpload | null> {
    const all = await this.readUploads();
    return all[uploadId] || null;
  }

  async upsertPendingUpload(upload: PendingUpload): Promise<void> {
    await this.uploadLock.run('uploads', async () => {
      const all = await this.readUploads();
      all[upload.upload_id] = upload;
      await this.storage.put('pending-uploads', all);
    });
  }

  async deletePendingUpload(uploadId: string): Promise<boolean> {
    return this.uploadLock.run('uploads', async () => {
      const all = await this.readUploads();
      if (!(uploadId in all)) return false;
      delete all[uploadId];
      if (Object.keys(all).length) await this.storage.put('pending-uploads', all);
      else await this.storage.delete('pending-uploads');
      return true;
    });
  }

  async listPendingUploads(): Promise<PendingUpload[]> {
    return Object.values(await this.readUploads());
  }

  async listExpiredPendingUploads(nowMs: number): Promise<PendingUpload[]> {
    return (await this.listPendingUploads()).filter((u) => u.expires_at <= nowMs);
  }

  async listBridgePendingUploads(bridgeId: string): Promise<PendingUpload[]> {
    return (await this.listPendingUploads()).filter((u) => u.session_id === bridgeId);
  }

  async getConnState(connId: string): Promise<AcpConnState | null> {
    const val = await this.storage.get<AcpConnState>('conn-state:' + connId);
    return val && typeof val === 'object' ? val : null;
  }

  async setConnState(connId: string, state: AcpConnState): Promise<void> {
    await this.storage.put('conn-state:' + connId, state);
  }

  async deleteConnState(connId: string): Promise<void> {
    await this.storage.delete('conn-state:' + connId);
  }

  async deleteAll(): Promise<void> {
    await this.storage.deleteAll?.();
  }
}

export function createAcpStore(storage: AcpStorageLike): AcpStore {
  if (storage && storage.sql && typeof storage.sql.exec === 'function') {
    return new SqliteAcpStore(storage, storage.sql);
  }
  return new KvAcpStore(storage);
}
