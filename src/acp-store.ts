// Where the workbench hub (AcpHub in src/acp.ts) keeps its teams: one record per place (`team:<place>`) and the list of
// places (`teams`), which the alarm walks to end tasks past their deadline. Writes are serialised: one at a time per
// place, and the list is changed in one place only, against a copy kept in memory, so two folders that connect at the
// same moment can never drop each other from the list (P0-3). No Cloudflare imports, so tests run it in Node.

/** The part of Durable Object storage this needs. */
export interface KeyStore {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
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
      const gone: string[] = [];
      while (next.length > this.o.max) {
        let i = 0;
        for (; i < next.length - 1; i++) if (next[i] !== place && !(await this.o.busy(next[i]))) break;
        if (next[i] === place) break;   // only the new one is free: it stays, the list is one over for now
        gone.push(...next.splice(i, 1));
      }
      await this.storage.put('teams', next);
      this.list = next;
      for (const g of gone) { this.o.forget(g); await this.locks.run(g, () => this.storage.delete('team:' + g)); }
    });
  }

  /** The account was deleted: the hub forgets everything (its storage is wiped by the caller). */
  reset() { this.list = null; this.locks.clear(); }
}
