// Routes one host event stream to the full Chat window and (optionally) the
// bound Pet window. ActivityCenter observes each original event exactly once;
// its derived activity_update events are emitted through publishActivity().

export const PET_EVENT_WHITELIST = Object.freeze([
  "agent_start",
  "agent_end",
  "agent_settled",
  "auto_retry_start",
  "auto_retry_end",
  "message",
  "message_delta",
  "tool_start",
  "tool_end",
  "task_state",
  "attention",
  "input_state",
  "approval_request",
  "approval_resolved",
  "compaction_start",
  "compaction_end",
]);

const PET_EVENT_SET = new Set(PET_EVENT_WHITELIST);
const DERIVED_ACTIVITY_TYPES = new Set(["activity_update", "activity_removed", "activity_notice"]);

export class RendererEventRouter {
  /**
   * @param {{
   *   boundSessionId?: string | (() => string | null) | null,
   *   emitMain?: (event: any) => void,
   *   emitPet?: (event: any) => void,
   *   activityCenter?: { observe: (event: any) => void } | null,
   *   deltaMs?: number,
   *   setTimeout?: (fn: () => void, ms: number) => any,
   *   clearTimeout?: (timer: any) => void,
   *   log?: (...args: any[]) => void,
   * }} options
   */
  constructor(options = {}) {
    this.emitMain = options.emitMain ?? (() => {});
    this.emitPet = options.emitPet ?? (() => {});
    this.activityCenter = options.activityCenter ?? null;
    this.deltaMs = Number.isFinite(options.deltaMs) ? Math.max(1, options.deltaMs) : 100;
    this.setTimeout = options.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeout = options.clearTimeout ?? ((timer) => clearTimeout(timer));
    this.getBound = typeof options.boundSessionId === "function"
      ? options.boundSessionId
      : () => options.boundSessionId ?? null;
    this.boundOverride = null;
    this.pendingDeltas = new Map();
    this.timer = null;
    this.log = options.log ?? (() => {});
  }

  boundSessionId() {
    return this.boundOverride ?? this.getBound() ?? null;
  }

  setBoundSession(sessionId) {
    this.boundOverride = sessionId ?? null;
    for (const [key, entry] of this.pendingDeltas) {
      if (entry.sessionId !== this.boundOverride) this.pendingDeltas.delete(key);
    }
    if (!this.pendingDeltas.size && this.timer != null) {
      try { this.clearTimeout(this.timer); } catch { /* ignore */ }
      this.timer = null;
    }
    return this.boundOverride;
  }

  #isPetEligible(event) {
    if (!event || typeof event.type !== "string" || typeof event.sessionId !== "string") return false;
    if (!PET_EVENT_SET.has(event.type)) return false;
    const bound = this.boundSessionId();
    return Boolean(bound && bound === event.sessionId);
  }

  #observeOnce(event) {
    if (!event?.runtimeEpoch || !this.activityCenter) return;
    try { this.activityCenter.observe(event); }
    catch (error) { this.log("[event-router] activity observe failed:", error?.message ?? error); }
  }

  #scheduleFlush() {
    if (this.timer != null) return;
    this.timer = this.setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.deltaMs);
    if (this.timer && typeof this.timer.unref === "function") this.timer.unref();
  }

  #queueDelta(event) {
    const key = `${event.sessionId}\u0000${event.key ?? "default"}`;
    const existing = this.pendingDeltas.get(key);
    const entry = existing ?? {
      sessionId: event.sessionId,
      type: "message_delta",
      key: event.key ?? null,
      text: "",
      thinking: "",
      ...(event.mode != null ? { mode: event.mode } : {}),
      ...(event.taskId != null ? { taskId: event.taskId } : {}),
    };
    entry.text = typeof event.text === "string" ? event.text : "";
    entry.thinking = typeof event.thinking === "string" ? event.thinking : "";
    this.pendingDeltas.set(key, entry);
    this.#scheduleFlush();
  }

  /** Flush all coalesced Pet deltas immediately (also called before any non-delta event). */
  flush() {
    if (this.timer != null) {
      try { this.clearTimeout(this.timer); } catch { /* ignore */ }
      this.timer = null;
    }
    if (!this.pendingDeltas.size) return 0;
    const entries = [...this.pendingDeltas.values()];
    this.pendingDeltas.clear();
    const bound = this.boundSessionId();
    let emitted = 0;
    for (const entry of entries) {
      if (!bound || entry.sessionId !== bound) continue;
      try {
        this.emitPet({ ...entry });
        emitted += 1;
      } catch (error) {
        this.log("[event-router] pet delta emit failed:", error?.message ?? error);
      }
    }
    return emitted;
  }

  pendingDeltaCount() {
    return this.pendingDeltas.size;
  }

  /** Derived ActivityCenter output goes only to the main renderer and is never observed again. */
  publishActivity(event) {
    if (!event || typeof event !== "object") return;
    try { this.emitMain(event); }
    catch (error) { this.log("[event-router] main emit failed:", error?.message ?? error); }
  }

  route(event) {
    if (!event || typeof event !== "object" || typeof event.type !== "string") return;

    if (DERIVED_ACTIVITY_TYPES.has(event.type)) {
      this.publishActivity(event);
      return;
    }

    if (event.type === "message_delta") {
      // Main gets live deltas; Pet receives coalesced deltas on the 100ms timer.
      try { this.emitMain(event); }
      catch (error) { this.log("[event-router] main emit failed:", error?.message ?? error); }
      if (this.#isPetEligible(event)) this.#queueDelta(event);
      this.#observeOnce(event);
      return;
    }

    // Keep ordering: any pending Pet delta must land before a non-delta event.
    this.flush();
    try { this.emitMain(event); }
    catch (error) { this.log("[event-router] main emit failed:", error?.message ?? error); }
    if (this.#isPetEligible(event)) {
      try { this.emitPet({ ...event }); }
      catch (error) { this.log("[event-router] pet emit failed:", error?.message ?? error); }
    }
    this.#observeOnce(event);
  }

  dispose() {
    if (this.timer != null) {
      try { this.clearTimeout(this.timer); } catch { /* ignore */ }
      this.timer = null;
    }
    this.pendingDeltas.clear();
  }
}
