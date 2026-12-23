const cancelled = () => Object.assign(new Error("Execution cancelled"), { name: "AbortError" });
const ownerSession = owner => (typeof owner?.sessionId === "string" && owner.sessionId ? owner.sessionId : null);

/**
 * FIFO execution capacity with a per-process interactive reserve slot.
 *
 * When an active session is set, one slot is held for that session so background work can
 * never occupy the whole process. Background work keeps the remaining slots (at least one),
 * which bounds background starvation without ever preempting a stopping task.
 * Session owners are serialized regardless of priority.
 */
export class ExecutionScheduler {
  constructor({ capacity = 2, activeSession = null } = {}) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError("Invalid execution capacity");
    this.capacity = capacity;
    this.active = new Map();
    this.activeSessions = new Map();
    this.queue = [];
    this.sequence = 0;
    this.activeSession = typeof activeSession === "string" && activeSession ? activeSession : null;
  }

  /** Foreground chat or Pet-bound session; null disables the reserve for legacy callers. */
  setActiveSession(sessionId) {
    const next = typeof sessionId === "string" && sessionId ? sessionId : null;
    if (next !== this.activeSession) {
      this.activeSession = next;
      this.drain();
      this.notify();
    }
    return this.snapshot();
  }

  get reserved() { return this.capacity > 1 && this.activeSession !== null; }
  get backgroundLimit() { return this.reserved ? this.capacity - 1 : this.capacity; }
  isInteractive(owner) { return this.activeSession !== null && ownerSession(owner) === this.activeSession; }
  activeBackground() {
    let count = 0;
    for (const owner of this.active.values()) if (!this.isInteractive(owner)) count++;
    return count;
  }

  acquire(owner, signal, onQueued = () => {}) {
    if (signal?.aborted) return Promise.reject(cancelled());
    return new Promise((resolve, reject) => {
      const entry = { owner, resolve, reject, signal, onQueued, key: null, seq: ++this.sequence,
        session: ownerSession(owner), cancel: null };
      entry.cancel = () => {
        const index = this.queue.indexOf(entry);
        if (index < 0) return;
        this.queue.splice(index, 1);
        signal?.removeEventListener("abort", entry.cancel);
        reject(cancelled());
        this.drain();
        this.notify();
      };
      signal?.addEventListener("abort", entry.cancel, { once: true });
      this.queue.push(entry);
      this.drain();
      this.notify();
    });
  }

  pickEligible() {
    const backgroundLimit = this.backgroundLimit;
    const backgroundRoom = this.activeBackground() < backgroundLimit;
    let background = -1;
    for (let index = 0; index < this.queue.length; index++) {
      const entry = this.queue[index];
      if (entry.session && this.activeSessions.has(entry.session)) continue;
      if (this.isInteractive(entry.owner)) return index;
      if (background < 0 && backgroundRoom) background = index;
    }
    return background;
  }

  drain() {
    let changed = false;
    for (let index = this.queue.length - 1; index >= 0; index--) {
      const entry = this.queue[index];
      if (!entry.signal?.aborted) continue;
      this.queue.splice(index, 1);
      entry.signal?.removeEventListener("abort", entry.cancel);
      entry.reject(cancelled());
      changed = true;
    }
    while (this.active.size < this.capacity) {
      const index = this.pickEligible();
      if (index < 0) break;
      const [entry] = this.queue.splice(index, 1);
      entry.signal?.removeEventListener("abort", entry.cancel);
      if (entry.signal?.aborted) { entry.reject(cancelled()); changed = true; continue; }
      const token = Symbol("lease");
      this.active.set(token, entry.owner);
      if (entry.session) this.activeSessions.set(entry.session, (this.activeSessions.get(entry.session) ?? 0) + 1);
      entry.resolve({ release: () => {
        if (!this.active.delete(token)) return;
        const count = (this.activeSessions.get(entry.session) ?? 1) - 1;
        if (entry.session) {
          if (count > 0) this.activeSessions.set(entry.session, count);
          else this.activeSessions.delete(entry.session);
        }
        this.drain();
        this.notify();
      } });
      changed = true;
    }
    return changed;
  }

  /** Queue order visible to waiters: interactive sessions first, FIFO within each priority. */
  orderedQueue() {
    return this.queue
      .map((entry, index) => ({ entry, index }))
      .sort((left, right) => {
        const rank = Number(this.isInteractive(right.entry.owner)) - Number(this.isInteractive(left.entry.owner));
        return rank || left.entry.seq - right.entry.seq || left.index - right.index;
      })
      .map(item => item.entry);
  }

  describe(entry, position, total) {
    const interactive = this.isInteractive(entry.owner);
    let reason = "capacity";
    if (entry.session && this.activeSessions.has(entry.session)) reason = "session";
    else if (this.active.size < this.capacity && !interactive && this.activeBackground() >= this.backgroundLimit) reason = "reserved";
    return {
      sessionId: entry.session,
      taskId: entry.owner?.taskId ?? null,
      priority: interactive ? "interactive" : "background",
      interactive,
      reason,
      position,
      total,
      capacity: this.capacity,
      active: this.active.size,
      backgroundLimit: this.backgroundLimit,
      activeSession: this.activeSession,
    };
  }

  notify() {
    const ordered = this.orderedQueue();
    let failed = false;
    for (let index = 0; index < ordered.length; index++) {
      const entry = ordered[index];
      if (this.queue.indexOf(entry) < 0) continue;
      const info = this.describe(entry, index + 1, ordered.length);
      const key = JSON.stringify(info);
      if (entry.key === key) continue;
      entry.key = key;
      try { entry.onQueued(info); }
      catch (error) {
        const at = this.queue.indexOf(entry);
        if (at >= 0) this.queue.splice(at, 1);
        entry.signal?.removeEventListener("abort", entry.cancel);
        entry.reject(error);
        failed = true;
      }
    }
    if (failed) { this.drain(); this.notify(); }
  }

  snapshot() {
    return structuredClone({
      capacity: this.capacity,
      activeSession: this.activeSession,
      backgroundLimit: this.backgroundLimit,
      active: [...this.active.values()],
      activeSessions: [...this.activeSessions.keys()],
      queued: this.orderedQueue().map(entry => entry.owner),
      queuedDetails: this.orderedQueue().map((entry, index) => this.describe(entry, index + 1, this.queue.length)),
    });
  }
}

/** A task can suspend for user input and reacquire one shared slot before resuming. */
export class TaskAdmission {
  constructor(scheduler, owner, state) {
    this.scheduler = scheduler; this.owner = owner; this.state = state;
    this.controller = new AbortController(); this.lease = null; this.acquiring = null;
    this.started = false; this.users = 0; this.userWaiters = [];
  }

  async acquire() {
    if (this.users) await new Promise(resolve => this.userWaiters.push(resolve));
    if (this.controller.signal.aborted) throw cancelled();
    if (this.lease) return;
    if (!this.acquiring) {
      this.acquiring = this.scheduler.acquire(this.owner, this.controller.signal, info => this.state("queued", info))
        .then(lease => {
          if (this.controller.signal.aborted) { lease.release(); throw cancelled(); }
          this.lease = lease; this.state("running");
        }).finally(() => { this.acquiring = null; });
    }
    await this.acquiring;
  }

  release() { this.lease?.release(); this.lease = null; }
  cancel() { this.controller.abort(); }

  async waitForUser(promise) {
    this.users++; this.state("waiting_user"); this.release();
    let result;
    try { result = await promise; }
    finally {
      this.users--;
      if (!this.users) for (const resume of this.userWaiters.splice(0)) resume();
    }
    await this.acquire();
    return result;
  }
}
