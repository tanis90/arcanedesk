export class UnifiedHostController {
  #registry;
  #generation = 0;
  #startPromise = null;
  #started = false;
  #host = null;

  constructor({ registry }) {
    if (!registry) throw new TypeError("A unified session registry is required");
    this.#registry = registry;
  }

  snapshot() {
    return Object.freeze({ mode: "prep", generation: this.#generation, host: this.#registry.activeHost ?? this.#registry });
  }

  publicSnapshot(_context = this.snapshot()) {
    return { mode: "prep", generation: this.#generation };
  }

  matches(context) {
    return Boolean(context && context.mode === "prep" && context.generation === this.#generation
      && context.host === (this.#registry.activeHost ?? this.#registry));
  }

  activate(host = this.#registry.activeHost) {
    if (!host) return;
    if (host !== this.#host) {
      this.#host = host;
      this.#generation += 1;
    }
    host.generation = this.#generation;
  }

  validateRequest(request) {
    const current = this.snapshot();
    if (request?.mode != null && !["prep", "combat"].includes(request.mode)) {
      return { ok: false, code: "INVALID_MODE_CONTEXT", error: "Invalid session context", ...this.publicSnapshot(current) };
    }
    if (Number.isInteger(request?.generation) && request.generation !== current.generation) {
      return { ok: false, code: "STALE_MODE_CONTEXT", error: "Session context changed; retry with the current session", ...this.publicSnapshot(current) };
    }
    return { ok: true, context: current };
  }

  ensureStarted() {
    if (this.#started && this.#registry.activeHost) {
      this.activate(this.#registry.activeHost);
      return Promise.resolve(this.#registry);
    }
    this.#started = false;
    if (this.#startPromise) return this.#startPromise;
    this.#startPromise = Promise.resolve().then(() => this.#registry.start()).then(host => {
      if (!this.#registry.activeHost) throw Object.assign(new Error("Session initialization produced no active host"), { code: "SESSION_NOT_READY" });
      this.activate(host);
      this.#started = true;
      this.#startPromise = null;
      return this.#registry;
    }).catch(error => {
      this.#startPromise = null;
      throw error;
    });
    return this.#startPromise;
  }

  async switchTo() {
    await this.ensureStarted();
    return { ...this.snapshot(), requestedMode: "prep", stale: false };
  }

  async readySnapshot() {
    await this.ensureStarted();
    return this.snapshot();
  }
}
