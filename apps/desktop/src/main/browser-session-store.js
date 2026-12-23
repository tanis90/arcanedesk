// Per-session browser state that outlives an individual AgentHost / page
// instance: generation-bound read credentials (staticSnapshot / readRefs) and
// the shared Foundry login cookie memory with per-origin serialized
// transactions and monotonic versions. No Electron imports so node:test can
// cover the race rules directly.

function cloneValue(value) {
  if (value == null || typeof value !== "object") return value;
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value));
  }
}

function exactOrigin(value) {
  try {
    const url = new URL(String(value ?? ""));
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

function cookieShape(cookie) {
  if (!cookie || typeof cookie.name !== "string" || typeof cookie.value !== "string") return null;
  return {
    name: cookie.name,
    value: cookie.value,
    expirationDate: Number.isFinite(cookie.expirationDate) ? cookie.expirationDate : null,
  };
}

function sameEntry(a, b) {
  return Boolean(a && b) && a.name === b.name && a.value === b.value;
}

/**
 * Read credentials that belong to a specific page generation. Whenever a
 * caller presents a different generation for an existing session slot, the
 * stale slot is discarded before anything is returned or mutated.
 */
export class BrowserCredentialStore {
  constructor() {
    this.slots = new Map();
  }

  #slot(sessionId, generation) {
    const slot = this.slots.get(sessionId);
    if (!slot) return null;
    if (slot.generation !== generation) {
      this.slots.delete(sessionId);
      return null;
    }
    return slot;
  }

  #ensure(sessionId, generation) {
    let slot = this.#slot(sessionId, generation);
    if (!slot) {
      slot = {
        sessionId,
        generation,
        staticSnapshot: null,
        turnSnapshot: null,
        readRefs: new Map(),
      };
      this.slots.set(sessionId, slot);
    }
    return slot;
  }

  update(sessionId, generation, updater) {
    const slot = this.#ensure(sessionId, generation);
    const result = updater(slot);
    return result === undefined ? slot : result;
  }

  get(sessionId, generation) {
    return this.#slot(sessionId, generation);
  }

  setStaticSnapshot(sessionId, generation, snapshot) {
    return this.update(sessionId, generation, (slot) => {
      slot.staticSnapshot = snapshot == null ? null : cloneValue(snapshot);
      slot.turnSnapshot = null;
      return slot.staticSnapshot;
    });
  }

  getStaticSnapshot(sessionId, generation) {
    return this.#slot(sessionId, generation)?.staticSnapshot ?? null;
  }

  setTurnSnapshot(sessionId, generation, snapshot) {
    return this.update(sessionId, generation, (slot) => {
      slot.turnSnapshot = snapshot == null ? null : cloneValue(snapshot);
      return slot.turnSnapshot;
    });
  }

  getTurnSnapshot(sessionId, generation) {
    return this.#slot(sessionId, generation)?.turnSnapshot ?? null;
  }

  putReadRef(sessionId, generation, readRef, state) {
    return this.update(sessionId, generation, (slot) => {
      slot.readRefs.set(readRef, cloneValue(state));
      return readRef;
    });
  }

  getReadRef(sessionId, generation, readRef) {
    return this.#slot(sessionId, generation)?.readRefs.get(readRef) ?? null;
  }

  deleteReadRef(sessionId, generation, readRef) {
    const slot = this.#slot(sessionId, generation);
    if (!slot) return false;
    return slot.readRefs.delete(readRef);
  }

  readRefs(sessionId, generation) {
    const slot = this.#slot(sessionId, generation);
    return slot ? new Map(slot.readRefs) : null;
  }

  /** Fail-closed snapshot for a tool invocation bound to {sessionId, generation}. */
  snapshot(sessionId, generation) {
    const slot = this.#slot(sessionId, generation);
    if (!slot) return null;
    return {
      sessionId,
      generation,
      staticSnapshot: slot.staticSnapshot,
      turnSnapshot: slot.turnSnapshot,
      readRefs: slot.readRefs,
    };
  }

  clear(sessionId) {
    return this.slots.delete(sessionId);
  }

  clearAll() {
    this.slots.clear();
  }
}

/**
 * Shared Foundry login cookie memory. Multiple sessions share one Chromium
 * cookie jar, so capture/restore/drop run in a per-origin serialized
 * transaction and each remembered entry carries a monotonic version:
 *  - restore never overwrites a cookie that is newer in the jar; it adopts it;
 *  - drop only applies when origin, restored version and entry content all
 *    still match the current memory (a re-capture by another session wins).
 */
export class BrowserCookieMemory {
  /**
   * @param {{
   *   load?: () => any,
   *   save?: (data: any) => void,
   *   log?: (message: string) => void,
   * }} [options]
   */
  constructor({
    load = () => null,
    save = () => {},
    log = () => {},
  } = {}) {
    this.load = load;
    this.save = save;
    this.log = log;
    this.entries = new Map();
    this.queues = new Map();
    this.seq = 0;
    this.#hydrate();
  }

  #hydrate() {
    let data = null;
    try {
      data = this.load();
    } catch (error) {
      this.log(`[browser-cookies] load failed: ${error?.message ?? error}`);
    }
    if (!data || typeof data !== "object") return;
    for (const [rawOrigin, rawEntry] of Object.entries(data)) {
      const origin = exactOrigin(rawOrigin);
      const entry = cookieShape(rawEntry?.entry ?? rawEntry);
      if (!origin || !entry) continue;
      const version = Number.isFinite(rawEntry?.version) ? rawEntry.version : ++this.seq;
      this.entries.set(origin, { entry, version });
      this.seq = Math.max(this.seq, version);
    }
  }

  #persist() {
    const data = {};
    for (const [origin, memory] of this.entries) {
      data[origin] = { version: memory.version, entry: { ...memory.entry } };
    }
    try {
      this.save(data);
    } catch (error) {
      this.log(`[browser-cookies] persist failed: ${error?.message ?? error}`);
    }
  }

  #serial(origin, task) {
    const previous = this.queues.get(origin) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(task);
    const tail = run.then(() => {}, () => {});
    this.queues.set(origin, tail);
    tail.finally(() => {
      if (this.queues.get(origin) === tail) this.queues.delete(origin);
    });
    return run;
  }

  /** Remember the current jar cookie under a fresh monotonic version. */
  capture(originValue, cookie) {
    const origin = exactOrigin(originValue);
    const entry = cookieShape(cookie);
    if (!origin || !entry) {
      return Promise.resolve({ ok: false, error: "invalid cookie capture" });
    }
    return this.#serial(origin, () => {
      this.seq += 1;
      const memory = { entry, version: this.seq };
      this.entries.set(origin, memory);
      this.#persist();
      return { ok: true, origin, version: memory.version, entry: { ...entry } };
    });
  }

  /**
   * Restore a remembered cookie into the shared jar only when the jar has no
   * newer value. Returns a token tied to the restored version for later drop.
   * @param {string} originValue
   * @param {{
   *   readJar?: (origin: string) => any | Promise<any>,
   *   writeJar?: (origin: string, entry: any) => any | Promise<any>,
   * }} [jar]
   */
  restore(originValue, { readJar, writeJar } = {}) {
    const origin = exactOrigin(originValue);
    if (!origin) return Promise.resolve({ ok: false, error: "invalid origin" });
    return this.#serial(origin, async () => {
      const memory = this.entries.get(origin);
      if (!memory) return { ok: true, restored: false, reason: "no-memory" };
      let current = null;
      try {
        current = typeof readJar === "function" ? cookieShape(await readJar(origin)) : null;
      } catch (error) {
        this.log(`[browser-cookies] read jar failed: ${error?.message ?? error}`);
        return { ok: false, error: "jar-read-failed" };
      }
      if (current && !sameEntry(current, memory.entry)) {
        // Another session already wrote/refreshed a different cookie into the
        // shared jar. Treat it as newer and never overwrite it.
        this.seq += 1;
        const adopted = { entry: current, version: this.seq };
        this.entries.set(origin, adopted);
        this.#persist();
        return {
          ok: true,
          restored: false,
          adopted: true,
          version: adopted.version,
          entry: { ...adopted.entry },
          token: { origin, version: adopted.version, entry: { ...adopted.entry } },
        };
      }
      if (!current) {
        try {
          if (typeof writeJar === "function") await writeJar(origin, memory.entry);
        } catch (error) {
          this.log(`[browser-cookies] write jar failed: ${error?.message ?? error}`);
          return { ok: false, error: "jar-write-failed" };
        }
      }
      return {
        ok: true,
        restored: !current,
        already: Boolean(current),
        version: memory.version,
        entry: { ...memory.entry },
        token: { origin, version: memory.version, entry: { ...memory.entry } },
      };
    });
  }

  /**
   * Drop a remembered cookie only when the caller's restore token still
   * matches the current memory (origin, version and entry content).
   * @param {string} originValue
   * @param {any} token
   * @param {{ dropJar?: (origin: string, entry: any) => any | Promise<any> }} [jar]
   */
  drop(originValue, token, { dropJar } = {}) {
    const origin = exactOrigin(originValue);
    if (!origin) return Promise.resolve({ ok: false, error: "invalid origin" });
    return this.#serial(origin, async () => {
      const memory = this.entries.get(origin);
      if (!memory) return { ok: true, dropped: false, reason: "missing" };
      const provided = cookieShape(token?.entry ?? token);
      if (
        !token
        || exactOrigin(token.origin ?? origin) !== origin
        || token.version !== memory.version
        || !sameEntry(provided, memory.entry)
      ) {
        return { ok: true, dropped: false, reason: "stale", version: memory.version };
      }
      this.entries.delete(origin);
      this.#persist();
      if (typeof dropJar === "function") {
        try {
          await dropJar(origin, memory.entry);
        } catch (error) {
          this.log(`[browser-cookies] drop jar failed: ${error?.message ?? error}`);
        }
      }
      return { ok: true, dropped: true, version: memory.version };
    });
  }

  get(originValue) {
    const origin = exactOrigin(originValue);
    const memory = origin ? this.entries.get(origin) : null;
    return memory ? { version: memory.version, entry: { ...memory.entry } } : null;
  }

  snapshot() {
    const result = {};
    for (const [origin, memory] of this.entries) {
      result[origin] = { version: memory.version, entry: { ...memory.entry } };
    }
    return result;
  }

  clear() {
    this.entries.clear();
    this.#persist();
  }
}
