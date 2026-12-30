// The single owner of per-session Foundry browser spaces: view, runtime,
// lobby client, profile/origin/temporary permissions, pending requests,
// navigation/world state, leases and reclamation. Electron objects are only
// created through injected factory hooks, so the isolation and race rules are
// exercised directly in node:test.

import {
  BrowserCookieMemory,
  BrowserCredentialStore,
} from "./browser-session-store.js";

export const LEASE_KINDS = Object.freeze([
  "tool",
  "screenshot",
  "load",
  "download",
  "media",
]);

export const DEFAULT_WATERLINE = 4;
export const DEFAULT_IDLE_MS = 30 * 60 * 1000;
export const DEFAULT_CRASH_COOLDOWN_MS = 60 * 1000;
export const DEFAULT_VIEW_BOUNDS = Object.freeze({ x: 0, y: 0, width: 1280, height: 800 });

const TASK_PROTECTED = new Set(["running", "queued", "waiting_user", "waitingUser", "stopping"]);
const NON_ACTIVITY_REASONS = new Set(["layout", "timer", "heartbeat", "noop", "idle", "tick"]);

function exactHttpUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    // Persist only the target identity (origin + path + campaign query), never
    // embedded credentials or fragments.
    url.username = "";
    url.password = "";
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

function originOfUrl(value) {
  try {
    const url = new URL(String(value ?? ""));
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

function normalizeBounds(bounds) {
  if (!bounds || typeof bounds !== "object") return { ...DEFAULT_VIEW_BOUNDS };
  const x = Number.isFinite(bounds.x) ? bounds.x : 0;
  const y = Number.isFinite(bounds.y) ? bounds.y : 0;
  const width = Number.isFinite(bounds.width) && bounds.width > 0 ? bounds.width : DEFAULT_VIEW_BOUNDS.width;
  const height = Number.isFinite(bounds.height) && bounds.height > 0 ? bounds.height : DEFAULT_VIEW_BOUNDS.height;
  return { x, y, width, height };
}

function normalizeReaderSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return null;
  const payload = snapshot.payload && typeof snapshot.payload === "object" ? snapshot.payload : null;
  return {
    rawPath: typeof snapshot.rawPath === "string" ? snapshot.rawPath : null,
    absolute: typeof snapshot.absolute === "string" ? snapshot.absolute : null,
    baseDir: typeof snapshot.baseDir === "string" ? snapshot.baseDir : null,
    payload: payload ? { ...payload } : null,
    scrollTop: Number.isFinite(snapshot.scrollTop) && snapshot.scrollTop > 0 ? snapshot.scrollTop : 0,
  };
}

function profileIdOf(profile) {
  if (!profile) return null;
  return typeof profile === "string" ? profile : (typeof profile.id === "string" ? profile.id : null);
}

function viewUsable(view) {
  if (!view) return false;
  const contents = view.webContents;
  if (!contents) return false;
  try {
    if (typeof contents.isDestroyed === "function" && contents.isDestroyed()) return false;
    if (typeof contents.isCrashed === "function" && contents.isCrashed()) return false;
  } catch {
    return false;
  }
  return true;
}

/**
 * @typedef {object} BrowserSessionHooks
 * @property {(input: {sessionId: string, generation: number, profileId: string, defaultBounds: object}) => any} [createView]
 * @property {(view: any, reason: string, context: any) => any} [destroyView]
 * @property {(input: any) => any} [createRuntime]
 * @property {(runtime: any, context: any) => any} [disposeRuntime]
 * @property {(input: any) => any} [createLobbyClient]
 * @property {(client: any, context: any) => any} [disposeLobbyClient]
 * @property {(input: {sessionId: string, generation: number, context: any, url: string, profileId: string, crashRebuild?: boolean, reuse?: boolean}) => Promise<any>|any} [loadPage]
 * @property {(input: {sessionId: string, generation: number, context: any, url: string, profileId: string}) => boolean|Promise<boolean>} [shouldReusePage]
 * @property {(url: string) => string} [normalizeUrl]
 * @property {(url: string) => any} [resolveProfile]
 * @property {(context: any, profileId: string) => any} [onProfileEnter]
 * @property {() => {x:number,y:number,width:number,height:number}|null} [computeDefaultBounds]
 * @property {() => boolean} [getWindowVisible]
 * @property {(event: any) => void} [emitEvent]
 * @property {(previous: string|null, next: string|null) => void} [onProjectionChange]
 * @property {(info: {sessionId: string, generation: number, reason: string, tombstone: boolean}) => void} [onSessionDestroyed]
 * @property {(context: any, info: any) => void} [onSessionNavigation]
 * @property {(sessionId: string) => any} [getTaskState]
 * @property {(sessionId: string) => boolean} [isPetBound]
 * @property {(sessionId: string) => boolean} [isSessionAlive]
 * @property {(sessionId: string) => string|null} [readFallbackUrl]
 * @property {(sessionId: string) => string|null} [readPersistedPanelUrl]
 * @property {(sessionId: string, url: string) => void} [persistPanelUrl]
 * @property {(sessionId: string) => any[]} [getPendingPermissions]
 * @property {(sessionId: string) => any[]} [getPendingDisplayRequests]
 * @property {(view: any, muted: boolean) => void} [setAudioMuted]
 * @property {(view: any, backgroundThrottling: boolean) => void} [setBackgroundThrottling]
 */

export class BrowserSessionManager {
  /**
   * @param {BrowserSessionHooks & Record<string, any>} hooks
   */
  constructor(hooks = {}) {
    this.hooks = hooks;
    this.now = typeof hooks.now === "function" ? hooks.now : Date.now;
    this.waterline = Number.isFinite(hooks.waterline) && hooks.waterline >= 0
      ? hooks.waterline
      : DEFAULT_WATERLINE;
    this.idleMs = Number.isFinite(hooks.idleMs) && hooks.idleMs >= 0
      ? hooks.idleMs
      : DEFAULT_IDLE_MS;
    this.crashRebuildCooldownMs = Number.isFinite(hooks.crashRebuildCooldownMs)
      ? hooks.crashRebuildCooldownMs
      : DEFAULT_CRASH_COOLDOWN_MS;
    this.credentials = hooks.credentials ?? new BrowserCredentialStore();
    this.cookies = hooks.cookies ?? new BrowserCookieMemory();
    this.contexts = new Map();
    this.panelStates = new Map();
    this.generations = new Map();
    this.tombstones = new Map();
    this.taskStates = new Map();
    this.crashState = new Map();
    this.lifecycle = new Map();
    this.projectedSessionId = null;
    this.projectionEpoch = 0;
    this.petSessionId = null;
    this.windowVisible = true;
    /** @type {Promise<any>} */
    this.reclaimChain = Promise.resolve();
    this.reclaimerTimer = null;
    this.disposed = false;
    this.leaseSeq = 0;
  }

  // ---------- lightweight panel state ----------

  /**
   * Lightweight SessionPanelState. Never creates a view/runtime; a reader-only
   * Chat can hold panel state without ever instantiating a browser context.
   */
  panelState(sessionId) {
    const key = String(sessionId ?? "");
    if (!key || this.tombstones.has(key)) return null;
    let state = this.panelStates.get(key);
    if (!state) {
      state = {
        sessionId: key,
        panelOpen: false,
        preferredSurface: "foundry",
        readerSnapshot: null,
        lastUrl: null,
      };
      const persisted = exactHttpUrl(this.hooks.readPersistedPanelUrl?.(key));
      if (persisted) state.lastUrl = persisted;
      this.panelStates.set(key, state);
    }
    return state;
  }

  updatePanelState(sessionId, patch = {}) {
    const state = this.panelState(sessionId);
    if (!state) return null;
    if (typeof patch.panelOpen === "boolean") state.panelOpen = patch.panelOpen;
    if (patch.preferredSurface === "foundry" || patch.preferredSurface === "reader") {
      state.preferredSurface = patch.preferredSurface;
    }
    if ("readerSnapshot" in patch) state.readerSnapshot = normalizeReaderSnapshot(patch.readerSnapshot);
    if ("lastUrl" in patch) {
      const url = exactHttpUrl(patch.lastUrl);
      if (patch.lastUrl == null || url) {
        state.lastUrl = url;
        if (url) this.hooks.persistPanelUrl?.(state.sessionId, url);
      }
    }
    return state;
  }

  setPanelOpen(sessionId, open) {
    return this.updatePanelState(sessionId, { panelOpen: Boolean(open) });
  }

  setReaderSnapshot(sessionId, snapshot) {
    return this.updatePanelState(sessionId, { readerSnapshot: snapshot });
  }

  // ---------- public interface (§8.1) ----------

  /**
   * Create or reuse the session's browser context. Background creation is
   * hidden, muted and throttled; it never projects or navigates another chat.
   */
  async ensure(sessionId, { fallbackUrl = null, profileId = null, expectedGeneration = null } = {}) {
    const id = String(sessionId ?? "");
    if (!id) return { ok: false, code: "INVALID_SESSION" };
    if (this.tombstones.has(id)) return { ok: false, code: "SESSION_DELETED", sessionId: id };
    const result = await this.#serializeSession(id, async () => {
      if (this.tombstones.has(id)) return { ok: false, code: "SESSION_DELETED", sessionId: id };
      let context = this.contexts.get(id);
      if (context && expectedGeneration != null && context.generation !== expectedGeneration) {
        return { ok: false, code: "STALE_GENERATION", sessionId: id, generation: context.generation };
      }
      if (context && expectedGeneration != null && !viewUsable(context.view)) {
        // The bound page generation is gone (crashed/destroyed); fail closed
        // instead of silently replacing a tool's page under it.
        return { ok: false, code: "STALE_GENERATION", sessionId: id, generation: context.generation };
      }
      const explicitTarget = this.#normalizeUrl(fallbackUrl);
      if (context && this.#isUsableContext(context)) {
        if (context.pageLoadFailed) {
          // A failed hidden page stays available for an explicit retry, but an
          // ensure without a new explicit target must not report it as ready.
          if (!explicitTarget) {
            return this.#ensureResult(context, {
              created: false,
              ok: false,
              loaded: {
                ok: false,
                code: context.lastLoadCode ?? "LOAD_FAILED",
                error: context.lastLoadError ?? "load failed",
                summary: context.lastLoadSummary,
              },
            });
          }
          const outcome = await this.#ensureLoad(context, explicitTarget, profileId);
          return this.#ensureResult(context, { created: false, ...outcome });
        }
        if (!context.pageLoaded && explicitTarget) {
          // The empty-state view has never loaded a page; an explicit target
          // loads it now instead of reporting an empty page as ready.
          const outcome = await this.#ensureLoad(context, explicitTarget, profileId);
          return this.#ensureResult(context, { created: false, ...outcome });
        }
        return {
          ok: true,
          sessionId: id,
          context,
          view: context.view,
          runtime: context.runtime,
          generation: context.generation,
          created: false,
        };
      }
      if (context) {
        this.contexts.delete(id);
        await this.#teardownContext(context, "unusable", { tombstone: false });
      }
      if (expectedGeneration != null && !context) {
        return { ok: false, code: "STALE_GENERATION", sessionId: id, expectedGeneration };
      }
      const target = explicitTarget ?? this.#normalizeUrl(this.lastUrlFor(id));
      const created = this.#createContext(id, { url: target, profileId });
      this.contexts.set(id, created);
      this.#applyPresentation(created);
      if (!target) {
        return this.#ensureResult(created, { created: true, ok: true, loaded: null });
      }
      const outcome = await this.#ensureLoad(created, target, profileId);
      return this.#ensureResult(created, { created: true, ...outcome });
    });
    if (result.created) await this.requestReclaim({ reason: "ensure" });
    return result;
  }

  /**
   * Open/navigate only this session's hidden or projected view. Never touches
   * the projector or any other chat's navigation.
   */
  async openFoundry(sessionId, { url = null, fallbackUrl = null, expectedGeneration = null } = {}) {
    const id = String(sessionId ?? "");
    if (!id) return { ok: false, code: "INVALID_SESSION" };
    if (this.tombstones.has(id)) return { ok: false, code: "SESSION_DELETED", sessionId: id };
    const result = await this.#serializeSession(id, async () => {
      if (this.tombstones.has(id)) return { ok: false, code: "SESSION_DELETED", sessionId: id };
      const target = this.#normalizeUrl(url)
        ?? this.#normalizeUrl(fallbackUrl)
        ?? this.#normalizeUrl(this.lastUrlFor(id))
        ?? this.#normalizeUrl(this.hooks.readFallbackUrl?.(id));
      if (!target) return { ok: false, code: "NO_TARGET", sessionId: id };

      let context = this.contexts.get(id);
      if (context && expectedGeneration != null && context.generation !== expectedGeneration) {
        return { ok: false, code: "STALE_GENERATION", sessionId: id, generation: context.generation };
      }
      if (expectedGeneration != null && !context) {
        return { ok: false, code: "STALE_GENERATION", sessionId: id, expectedGeneration };
      }
      let created = false;
      let reused = false;
      if (context && this.#isUsableContext(context) && typeof this.hooks.shouldReusePage === "function") {
        const resolvedProfile = profileIdOf(this.hooks.resolveProfile?.(target)) ?? context.profileId;
        try {
          reused = Boolean(await this.hooks.shouldReusePage({
            sessionId: id,
            generation: context.generation,
            context,
            url: target,
            profileId: resolvedProfile,
          }));
        } catch (error) {
          this.hooks.log?.("[browser] shouldReusePage failed; performing navigation:", error?.message ?? error);
          reused = false;
        }
      }
      if (!context || !this.#isUsableContext(context)) {
        if (context) {
          this.contexts.delete(id);
          await this.#teardownContext(context, "replace", { tombstone: false });
        }
        context = this.#createContext(id, { url: target });
        this.contexts.set(id, context);
        created = true;
        reused = false;
      }
      if (!reused) {
        const profile = this.hooks.resolveProfile?.(target);
        if (profile) this.#applyProfile(context, profile, target);
      }
      this.#applyPresentation(context);
      if (!reused) {
        // Actual navigation starts a new page generation's read scope: clear
        // credentials/temporary permissions and emit the session event.
        this.noteNavigation(id, { generation: context.generation, url: target });
      }
      let loaded = null;
      if (typeof this.hooks.loadPage === "function") {
        loaded = await this.hooks.loadPage({
          sessionId: id,
          generation: context.generation,
          context,
          url: target,
          profileId: context.profileId,
          ...(reused ? { reuse: true } : {}),
        });
      }
      const ok = loaded ? loaded.ok !== false : true;
      this.#recordLoadOutcome(context, target, loaded, ok);
      return {
        ok,
        sessionId: id,
        generation: context.generation,
        profile: context.profileId,
        profileId: context.profileId,
        page: loaded?.page ?? null,
        reused,
        ...(loaded?.summary !== undefined ? { summary: loaded.summary } : {}),
        ...(ok ? {} : { error: loaded?.error ?? "load failed" }),
        created,
      };
    });
    if (result.created) await this.requestReclaim({ reason: "ensure" });
    return result;
  }

  /**
   * A generation-bound facade for AgentHost. Tool invocations capture the
   * binding once; after crash/reclaim/delete late access fails closed.
   */
  forSession(sessionId) {
    const id = String(sessionId ?? "");
    const manager = this;
    let boundGeneration = this.contexts.get(id)?.generation ?? null;

    const dead = () => manager.tombstones.has(id);
    const resolveContext = ({ adopt = false } = {}) => {
      if (dead()) return null;
      const context = manager.contexts.get(id);
      if (!context || context.closing) return null;
      if (boundGeneration == null) {
        if (adopt) boundGeneration = context.generation;
        return context;
      }
      return context.generation === boundGeneration ? context : null;
    };
    const ensureBound = (context) => {
      if (context && boundGeneration == null) boundGeneration = context.generation;
      return context;
    };

    return {
      sessionId: id,
      get generation() {
        return boundGeneration ?? manager.contexts.get(id)?.generation ?? null;
      },
      get stale() {
        if (dead()) return true;
        const context = manager.contexts.get(id);
        if (boundGeneration == null) return false;
        return !context || context.closing || context.generation !== boundGeneration;
      },
      getMyView() {
        const context = ensureBound(resolveContext({ adopt: true }));
        return context && viewUsable(context.view) ? context.view : null;
      },
      getMyRuntime() {
        const context = ensureBound(resolveContext({ adopt: true }));
        return context?.runtime ?? null;
      },
      getMyLobbyClient() {
        const context = ensureBound(resolveContext({ adopt: true }));
        return context?.lobbyClient ?? null;
      },
      getMyPanelProfile() {
        const context = resolveContext({ adopt: true });
        if (!context) return null;
        return {
          profileId: context.profileId,
          url: context.profileState.url,
          origin: context.permissionOrigin,
          ...context.profileState,
        };
      },
      getMyPanelProfileId() {
        const context = resolveContext({ adopt: true });
        return context?.profileId ?? null;
      },
      async ensure(options = {}) {
        if (dead()) return { ok: false, code: "SESSION_DELETED", sessionId: id };
        const result = await manager.ensure(id, {
          ...options,
          expectedGeneration: boundGeneration ?? options.expectedGeneration ?? null,
        });
        if (!result.ok) return result;
        if (boundGeneration == null) boundGeneration = result.generation;
        if (result.generation !== boundGeneration) {
          return { ok: false, code: "STALE_GENERATION", sessionId: id };
        }
        return result;
      },
      async openMyFoundry(url, options = {}) {
        if (dead()) return { ok: false, code: "SESSION_DELETED", sessionId: id };
        const result = await manager.openFoundry(id, {
          ...options,
          url,
          expectedGeneration: boundGeneration ?? options.expectedGeneration ?? null,
        });
        if (result.ok && boundGeneration == null && result.generation != null) {
          boundGeneration = result.generation;
        }
        return result;
      },
      acquire(kind, signal) {
        const context = resolveContext({ adopt: false });
        if (!context) return null;
        if (boundGeneration == null) boundGeneration = context.generation;
        return manager.acquire(id, kind, signal);
      },
      touch(reason = "activity") {
        return manager.touch(id, reason);
      },
      credentials() {
        const context = resolveContext({ adopt: false });
        if (!context) return null;
        return manager.credentialsFor(id, context.generation);
      },
      isCurrent() {
        const context = manager.contexts.get(id);
        return Boolean(context && !context.closing && !dead()
          && (boundGeneration == null || context.generation === boundGeneration));
      },
    };
  }

  /**
   * Acquire a protection lease. Lease start/end are re-validated against the
   * live context; an aborted signal refuses the lease synchronously.
   */
  acquire(sessionId, kind, signal) {
    const id = String(sessionId ?? "");
    if (!LEASE_KINDS.includes(kind)) return null;
    if (this.tombstones.has(id)) return null;
    const context = this.contexts.get(id);
    if (!context || context.closing || !viewUsable(context.view)) return null;
    if (signal?.aborted) return null;
    const manager = this;
    const lease = {
      id: ++this.leaseSeq,
      sessionId: id,
      kind,
      generation: context.generation,
      released: false,
      release(reason = "release") {
        if (lease.released) return false;
        lease.released = true;
        if (lease._onRelease) lease._onRelease();
        signal?.removeEventListener?.("abort", onAbort);
        if (!manager.tombstones.has(id) && manager.contexts.get(id) === context) {
          context.leases.delete(lease);
          manager.touch(id, "lease-end");
          manager.#applyPresentation(context);
          manager.#requestReclaimSoon("lease-end");
        }
        return true;
      },
    };
    const onAbort = () => lease.release("aborted");
    lease._onRelease = () => {
      // Used by teardown to break the abort listener without touching state.
    };
    if (signal) {
      try {
        signal.addEventListener("abort", onAbort, { once: true });
      } catch {
        /* Signal without listener support. */
      }
      lease._removeAbort = () => signal.removeEventListener?.("abort", onAbort);
    }
    context.leases.add(lease);
    this.touch(id, "lease-start");
    this.#applyPresentation(context);
    return lease;
  }

  beginLoad(sessionId, generation = null) {
    const context = this.#contextForEvent(sessionId, generation);
    if (!context) return null;
    const lease = this.acquire(sessionId, "load");
    if (!lease) return null;
    context.loadingCount += 1;
    this.#applyPresentation(context);
    let released = false;
    return {
      sessionId: context.sessionId,
      generation: context.generation,
      release: () => {
        if (released) return;
        released = true;
        if (context.loadingCount > 0) context.loadingCount -= 1;
        lease.release("load-end");
        if (this.contexts.get(context.sessionId) === context) {
          this.#applyPresentation(context);
          this.#requestReclaimSoon("load-end");
        }
      },
    };
  }

  beginDownload(sessionId, downloadId, generation = null) {
    const context = this.#contextForEvent(sessionId, generation);
    if (!context) return null;
    const key = String(downloadId);
    const existing = context.downloads.get(key);
    if (existing) return existing;
    const lease = this.acquire(sessionId, "download");
    if (!lease) return null;
    const token = {
      sessionId: context.sessionId,
      generation: context.generation,
      downloadId: key,
      release: () => {
        if (!context.downloads.delete(key)) return;
        lease.release("download-end");
        if (this.contexts.get(context.sessionId) === context) {
          this.#applyPresentation(context);
          this.#requestReclaimSoon("download-end");
        }
      },
    };
    context.downloads.set(key, token);
    this.#applyPresentation(context);
    return token;
  }

  endDownload(sessionId, downloadId) {
    const context = this.contexts.get(String(sessionId ?? ""));
    const token = context?.downloads.get(String(downloadId));
    token?.release();
    return Boolean(token);
  }

  setMediaPlaying(sessionId, playing, generation = null) {
    const context = this.#contextForEvent(sessionId, generation);
    if (!context) return false;
    if (playing) {
      if (!context.mediaLease) context.mediaLease = this.acquire(sessionId, "media");
      if (context.mediaLease) {
        context.mediaPlaying = true;
        this.touch(sessionId, "media");
        this.#applyPresentation(context);
        return true;
      }
      return false;
    }
    const lease = context.mediaLease;
    context.mediaLease = null;
    context.mediaPlaying = false;
    lease?.release("media-paused");
    if (this.contexts.get(sessionId) === context) this.#applyPresentation(context);
    return true;
  }

  touch(sessionId, reason = "activity") {
    const id = String(sessionId ?? "");
    if (NON_ACTIVITY_REASONS.has(reason)) return false;
    if (this.tombstones.has(id)) return false;
    const context = this.contexts.get(id);
    if (!context || context.closing) return false;
    context.lastActivityAt = this.now();
    return true;
  }

  /** Delete a Chat: write the tombstone immediately, then tear down its space. */
  deleteSession(sessionId, reason = "deleted") {
    const id = String(sessionId ?? "");
    if (id) {
      this.tombstones.set(id, { reason, at: this.now() });
      this.panelStates.delete(id);
      this.crashState.delete(id);
      this.credentials.clear(id);
    }
    return this.destroy(id, reason, { tombstone: true });
  }

  destroy(sessionId, reason = "destroy", { tombstone = false } = {}) {
    const id = String(sessionId ?? "");
    if (!id) return Promise.resolve({ ok: false, code: "INVALID_SESSION" });
    if (tombstone) {
      this.tombstones.set(id, { reason, at: this.now() });
      this.panelStates.delete(id);
      this.crashState.delete(id);
      this.credentials.clear(id);
    }
    return this.#serializeSession(id, async () => {
      const context = this.contexts.get(id);
      if (!context) {
        if (tombstone) this.#afterDestroyPresentation(id);
        return { ok: true, destroyed: false, sessionId: id };
      }
      this.contexts.delete(id);
      await this.#teardownContext(context, reason, { tombstone });
      this.#afterDestroyPresentation(id);
      return { ok: true, destroyed: true, sessionId: id, generation: context.generation };
    });
  }

  /**
   * Serialized LRU reclamation. Candidates require all protections to be
   * absent and idle >= idleMs; when none qualify the manager keeps the excess.
   */
  reclaim(options = {}) {
    if (this.disposed) {
      return Promise.resolve({ reclaimed: [], skipped: [], remaining: 0, excess: 0 });
    }
    const run = this.reclaimChain.catch(() => {}).then(() => this.#reclaimPass(options));
    this.reclaimChain = run.catch(() => {});
    return run;
  }

  requestReclaim(options = {}) {
    return this.reclaim(options);
  }

  #requestReclaimSoon(reason) {
    if (this.disposed) return;
    void this.reclaim({ reason }).catch(() => {});
  }

  async #reclaimPass({
    now = this.now(),
    waterline = this.waterline,
    idleMs = this.idleMs,
    reason = "reclaim",
  } = {}) {
    const reclaimed = [];
    const skipped = [];
    const maxSteps = this.contexts.size + 2;
    for (let step = 0; step < maxSteps; step += 1) {
      const live = [...this.contexts.values()].filter((context) => !context.closing && context.view);
      if (live.length <= waterline) break;
      const candidates = live
        .filter((context) => this.#isReclaimCandidate(context, { now, idleMs }))
        .sort((a, b) => (a.lastActivityAt - b.lastActivityAt) || a.sessionId.localeCompare(b.sessionId));
      if (candidates.length === 0) break;
      let destroyed = false;
      for (const candidate of candidates) {
        const outcome = await this.#reclaimOne(candidate.sessionId, candidate.generation, {
          now,
          idleMs,
          reason,
        });
        if (outcome === "destroyed") {
          reclaimed.push(candidate.sessionId);
          destroyed = true;
          break;
        }
        if (outcome === "protected") skipped.push(candidate.sessionId);
      }
      if (!destroyed) break;
    }
    const remaining = [...this.contexts.values()].filter((context) => !context.closing && context.view).length;
    return {
      reclaimed,
      skipped,
      remaining,
      excess: Math.max(0, remaining - waterline),
    };
  }

  async #reclaimOne(sessionId, expectedGeneration, { now, idleMs, reason }) {
    return this.#serializeSession(sessionId, async () => {
      const context = this.contexts.get(sessionId);
      if (!context || context.generation !== expectedGeneration || context.closing) return "gone";
      // Re-read protection state inside the destroy transaction.
      if (!this.#isReclaimCandidate(context, { now, idleMs })) return "protected";
      this.contexts.delete(sessionId);
      await this.#teardownContext(context, reason, { tombstone: false });
      this.#afterDestroyPresentation(sessionId);
      return "destroyed";
    });
  }

  #isReclaimCandidate(context, { now, idleMs }) {
    if (context.closing || context.crashed) return false;
    if (this.#isProtected(context)) return false;
    return now - context.lastActivityAt >= idleMs;
  }

  #isProtected(context) {
    const id = context.sessionId;
    if (id === this.projectedSessionId) return true;
    if (id === this.petSessionId) return true;
    if (this.hooks.isPetBound?.(id) === true) return true;
    if (this.hooks.isSessionActive?.(id) === true) return true;
    if (this.hooks.isSessionProtected?.(id) === true) return true;
    if (this.#taskStateProtected(id)) return true;
    if (context.leases.size > 0) return true;
    if (context.loadingCount > 0) return true;
    if (context.downloads.size > 0) return true;
    if (context.mediaPlaying) return true;
    return false;
  }

  #taskStateProtected(sessionId) {
    const states = [this.taskStates.get(sessionId), this.hooks.getTaskState?.(sessionId)];
    for (const state of states) {
      if (!state) continue;
      if (typeof state === "string" && TASK_PROTECTED.has(state)) return true;
      if (typeof state === "object") {
        if (state.busy === true || state.running === true || state.queued === true
          || state.waiting_user === true || state.waitingUser === true
          || state.stopping === true) return true;
        if (typeof state.state === "string" && TASK_PROTECTED.has(state.state)) return true;
        if (typeof state.status === "string" && TASK_PROTECTED.has(state.status)) return true;
      }
    }
    return false;
  }

  /** Projection: only the projected session may become visible/unmuted. */
  setProjected(sessionId) {
    const id = sessionId == null ? null : String(sessionId);
    if (id && this.tombstones.has(id)) {
      return { ok: false, code: "SESSION_DELETED", sessionId: id };
    }
    this.projectionEpoch += 1;
    const previous = this.projectedSessionId;
    if (previous === id) {
      this.#applyAllPresentations();
      return { ok: true, sessionId: id, previous };
    }
    this.projectedSessionId = id;
    if (id) this.touch(id, "project");
    this.#applyAllPresentations();
    try {
      this.hooks.onProjectionChange?.(previous, id);
    } catch (error) {
      this.hooks.log?.("[browser] projection listener failed:", error?.message ?? error);
    }
    if (previous != null) this.#requestReclaimSoon("projection-change");
    return { ok: true, sessionId: id, previous };
  }

  setPetSession(sessionId) {
    this.petSessionId = sessionId == null ? null : String(sessionId);
    return { ok: true, petSessionId: this.petSessionId };
  }

  setTaskState(sessionId, state) {
    const id = String(sessionId ?? "");
    if (!id) return;
    if (state == null) this.taskStates.delete(id);
    else this.taskStates.set(id, state);
    if (!this.#taskStateProtected(id)) this.#requestReclaimSoon("task-end");
  }

  setWindowVisible(visible) {
    this.windowVisible = Boolean(visible);
    this.#applyAllPresentations();
    return { ok: true, windowVisible: this.windowVisible };
  }

  /** Projector calls this to show/hide the projected session's Foundry view. */
  setFoundryVisible(sessionId, visible) {
    const id = String(sessionId ?? "");
    if (!id || this.tombstones.has(id)) return false;
    const context = this.contexts.get(id);
    if (!context || context.closing) return false;
    context.panelVisible = Boolean(visible);
    this.#applyPresentation(context);
    return true;
  }

  // ---------- navigation / profile / world / permissions ----------

  noteNavigation(sessionId, { generation = null, url = null, profileId = null } = {}) {
    const id = String(sessionId ?? "");
    if (!id) return { ok: false, code: "INVALID_SESSION" };
    if (this.tombstones.has(id)) return { ok: false, code: "SESSION_DELETED", sessionId: id };
    const context = this.contexts.get(id);
    if (!context || context.closing) return { ok: false, code: "NO_CONTEXT", sessionId: id };
    if (generation != null && context.generation !== generation) {
      return { ok: false, code: "STALE_GENERATION", sessionId: id, generation: context.generation };
    }
    const target = exactHttpUrl(url) ?? context.lastUrl ?? null;
    const resolved = profileId ?? profileIdOf(this.hooks.resolveProfile?.(target)) ?? context.profileId;
    const sameTrustedOrigin = Boolean(context.permissionOrigin)
      && originOfUrl(target) === context.permissionOrigin;
    if (target) {
      context.lastUrl = target;
      context.lastPanelNavigation = { target, profileId: resolved };
      const state = this.panelState(id);
      if (state) {
        state.lastUrl = target;
        this.hooks.persistPanelUrl?.(id, target);
      }
    }
    if (resolved) this.#applyProfile(context, resolved, target);
    // Navigation invalidates read credentials for THIS session only. Temporary
    // permissions survive same-trusted-origin reloads but are dropped when the
    // origin changes; persisted origin decisions remain shared.
    this.credentials.clear(id);
    context.worldInfoState = null;
    try { context.runtime?.invalidate?.(); } catch { /* runtime gone */ }
    if (!sameTrustedOrigin) {
      context.temporaryPermissions.clear();
      context.pendingPermissionRequests.clear();
    }
    try {
      this.hooks.onSessionNavigation?.(context, { url: target, profileId: resolved, sameTrustedOrigin });
    } catch (error) {
      this.hooks.log?.("[browser] navigation listener failed:", error?.message ?? error);
    }
    this.touch(id, "navigation");
    return { ok: true, sessionId: id, generation: context.generation, profileId: context.profileId };
  }

  setProfile(sessionId, profileId, { generation = null, url = null } = {}) {
    const context = this.#contextForEvent(sessionId, generation);
    if (!context) return { ok: false, code: "STALE_SESSION" };
    const resolved = profileIdOf(profileId);
    if (!resolved) return { ok: false, code: "INVALID_PROFILE" };
    this.#applyProfile(context, resolved, exactHttpUrl(url) ?? context.lastUrl);
    return { ok: true, sessionId: context.sessionId, profileId: context.profileId };
  }

  setPermissionOrigin(sessionId, origin, generation = null) {
    const context = this.#contextForEvent(sessionId, generation);
    if (!context) return { ok: false, code: "STALE_SESSION" };
    let normalized = null;
    try {
      const url = new URL(String(origin ?? ""));
      if (url.protocol === "http:" || url.protocol === "https:") normalized = url.origin;
    } catch {
      normalized = null;
    }
    if (!normalized) return { ok: false, code: "INVALID_ORIGIN" };
    if (context.permissionOrigin && context.permissionOrigin !== normalized) {
      context.temporaryPermissions.clear();
      context.pendingPermissionRequests.clear();
      this.hooks.onSessionNavigation?.(context, {
        url: context.lastUrl,
        profileId: context.profileId,
        originChanged: true,
      });
    }
    context.permissionOrigin = normalized;
    context.profileState.origin = normalized;
    return { ok: true, sessionId: context.sessionId, origin: normalized };
  }

  setWorldInfo(sessionId, worldInfo, generation = null) {
    const context = this.#contextForEvent(sessionId, generation);
    if (!context) return false;
    context.worldInfoState = worldInfo ?? null;
    this.touch(sessionId, "world-info");
    return true;
  }

  setRuntimeSourceState(sessionId, state, generation = null) {
    const context = this.#contextForEvent(sessionId, generation);
    if (!context) return false;
    context.runtimeSourceState = state ?? null;
    return true;
  }

  /** Page view callbacks capture sessionId + generation; late ones are dropped. */
  emitForSession(sessionId, generation, event) {
    const context = this.#contextForEvent(sessionId, generation);
    if (!context) return false;
    if (!event || typeof event !== "object") return false;
    try {
      this.hooks.emitEvent?.({ ...event, sessionId: context.sessionId, generation: context.generation });
    } catch (error) {
      this.hooks.log?.("[browser] event emit failed:", error?.message ?? error);
    }
    return true;
  }

  // ---------- crash recovery ----------

  /**
   * Invalidate the crashed context's generation and attempt at most one
   * cooldown-bounded in-place rebuild from its own lastUrl. Interrupted write
   * tools are never replayed.
   */
  handleCrash(sessionId, { generation = null, reason = "render-process-gone" } = {}) {
    const id = String(sessionId ?? "");
    if (this.tombstones.has(id)) return Promise.resolve({ ok: false, code: "SESSION_DELETED", sessionId: id });
    return this.#serializeSession(id, async () => {
      if (this.tombstones.has(id)) return { ok: false, code: "SESSION_DELETED", sessionId: id };
      const context = this.contexts.get(id);
      if (!context) return { ok: false, code: "NO_CONTEXT", sessionId: id };
      if (generation != null && context.generation !== generation) {
        return { ok: false, code: "STALE_GENERATION", sessionId: id };
      }
      if (context.closing) return { ok: false, code: "CLOSING", sessionId: id };
      const lastUrl = context.lastUrl
        || this.panelStates.get(id)?.lastUrl
        || exactHttpUrl(this.hooks.readPersistedPanelUrl?.(id))
        || exactHttpUrl(this.hooks.readFallbackUrl?.(id));
      const profileId = context.profileId;
      const panelVisible = Boolean(context.panelVisible);
      this.contexts.delete(id);
      context.crashed = true;
      context.closing = true;
      await this.#teardownContext(context, reason, { tombstone: false, crash: true });
      const presentation = this.#afterDestroyPresentation(id);
      const restoreProjectionEpoch = presentation.clearedProjection ? presentation.epoch : null;

      const now = this.now();
      const state = this.crashState.get(id) ?? { crashes: 0, lastRebuildAt: 0, needsManualRetry: false };
      state.crashes += 1;
      state.projectionRestore = restoreProjectionEpoch == null ? null : { epoch: restoreProjectionEpoch };
      const withinCooldown = state.lastRebuildAt > 0 && now - state.lastRebuildAt < this.crashRebuildCooldownMs;
      if (state.needsManualRetry || withinCooldown) {
        state.needsManualRetry = true;
        this.crashState.set(id, state);
        return {
          ok: true,
          rebuilt: false,
          needsManualRetry: true,
          reason: withinCooldown ? "crash-cooldown" : "manual-retry-required",
          sessionId: id,
          lastUrl,
        };
      }
      if (!lastUrl) {
        this.crashState.set(id, state);
        return { ok: true, rebuilt: false, needsManualRetry: false, reason: "no-url", sessionId: id };
      }
      const rebuilt = await this.#rebuildContext(id, {
        lastUrl,
        profileId,
        panelVisible,
        state,
        now,
        restoreProjectionEpoch,
      });
      if (!rebuilt.ok) {
        state.needsManualRetry = true;
        state.lastRebuildAt = now;
        this.crashState.set(id, state);
        return { ok: false, code: "REBUILD_FAILED", error: rebuilt.error, needsManualRetry: true, sessionId: id, lastUrl };
      }
      state.needsManualRetry = false;
      state.crashes = 0;
      state.lastRebuildAt = now;
      state.projectionRestore = null;
      this.crashState.set(id, state);
      return {
        ok: true,
        rebuilt: true,
        needsManualRetry: false,
        sessionId: id,
        generation: rebuilt.generation,
        lastUrl,
      };
    }).then(async (result) => {
      if (result.rebuilt) await this.requestReclaim({ reason: "crash-rebuild" });
      return result;
    });
  }

  /** Explicit user retry entry: bypasses cooldown once, still bounded. */
  retryRebuild(sessionId) {
    const id = String(sessionId ?? "");
    if (this.tombstones.has(id)) return Promise.resolve({ ok: false, code: "SESSION_DELETED", sessionId: id });
    return this.#serializeSession(id, async () => {
      if (this.tombstones.has(id)) return { ok: false, code: "SESSION_DELETED", sessionId: id };
      if (this.contexts.get(id)) {
        const context = this.contexts.get(id);
        const state = this.crashState.get(id);
        const restoreEpoch = state?.projectionRestore?.epoch ?? null;
        if (!context.closing) {
          const panelState = this.panelStates.get(id);
          context.panelVisible = Boolean(panelState?.panelOpen && panelState.preferredSurface !== "reader");
          this.#applyPresentation(context);
          if (restoreEpoch != null) {
            this.#maybeRestoreProjection(id, restoreEpoch, context);
          }
        }
        if (state?.needsManualRetry) {
          this.crashState.set(id, {
            crashes: 0,
            lastRebuildAt: this.now(),
            needsManualRetry: false,
          });
        }
        return { ok: true, sessionId: id, already: true, generation: context.generation };
      }
      const lastUrl = this.panelStates.get(id)?.lastUrl
        || exactHttpUrl(this.hooks.readPersistedPanelUrl?.(id))
        || exactHttpUrl(this.hooks.readFallbackUrl?.(id));
      if (!lastUrl) return { ok: false, code: "NO_TARGET", sessionId: id };
      const state = this.crashState.get(id) ?? { crashes: 0, lastRebuildAt: 0, needsManualRetry: false };
      const now = this.now();
      const panelState = this.panelStates.get(id);
      const panelVisible = Boolean(panelState?.panelOpen && panelState.preferredSurface !== "reader");
      const rebuilt = await this.#rebuildContext(id, {
        lastUrl,
        profileId: this.#profileForUrl(id, lastUrl),
        panelVisible,
        state,
        now,
        restoreProjectionEpoch: state.projectionRestore?.epoch ?? null,
      });
      if (!rebuilt.ok) {
        state.needsManualRetry = true;
        state.lastRebuildAt = now;
        this.crashState.set(id, state);
        return { ok: false, code: "REBUILD_FAILED", error: rebuilt.error, needsManualRetry: true, sessionId: id, lastUrl };
      }
      this.crashState.set(id, {
        crashes: 0,
        lastRebuildAt: now,
        needsManualRetry: false,
      });
      return {
        ok: true,
        rebuilt: true,
        needsManualRetry: false,
        sessionId: id,
        generation: rebuilt.generation,
        lastUrl,
      };
    });
  }

  async #rebuildContext(sessionId, {
    lastUrl,
    profileId,
    panelVisible,
    state,
    now,
    restoreProjectionEpoch = null,
  }) {
    let created = null;
    try {
      created = this.#createContext(sessionId, { url: lastUrl, profileId });
      created.panelVisible = panelVisible;
      this.contexts.set(sessionId, created);
      this.#applyPresentation(created);
      this.noteNavigation(sessionId, { generation: created.generation, url: lastUrl, profileId });
      if (typeof this.hooks.loadPage === "function") {
        const loaded = await this.hooks.loadPage({
          sessionId,
          generation: created.generation,
          context: created,
          url: lastUrl,
          profileId: created.profileId,
          crashRebuild: true,
        });
        if (loaded && loaded.ok === false) {
          throw new Error(loaded.error ?? "load failed");
        }
        this.#recordLoadOutcome(created, lastUrl, loaded, true);
      } else {
        created.pageLoaded = true;
      }
      this.#maybeRestoreProjection(sessionId, restoreProjectionEpoch, created);
      if (state) state.lastRebuildAt = now;
      return { ok: true, generation: created.generation };
    } catch (error) {
      const failed = this.contexts.get(sessionId);
      if (failed && failed.generation === created?.generation) {
        this.contexts.delete(sessionId);
        await this.#teardownContext(failed, "crash-rebuild-failed", { tombstone: false });
        this.#afterDestroyPresentation(sessionId);
      }
      return { ok: false, error: error?.message ?? String(error) };
    }
  }

  #maybeRestoreProjection(sessionId, restoreProjectionEpoch, context) {
    if (restoreProjectionEpoch == null) return false;
    if (this.projectedSessionId !== null) return false;
    if (this.projectionEpoch !== restoreProjectionEpoch) return false;
    if (this.tombstones.has(sessionId)) return false;
    if (!context || context.closing || this.contexts.get(sessionId) !== context) return false;
    return this.setProjected(sessionId).ok === true;
  }

  async disposeAll(reason = "dispose-all") {
    this.disposed = true;
    this.stopReclaimer();
    const ids = new Set([...this.contexts.keys(), ...this.lifecycle.keys()]);
    for (const id of ids) {
      await this.#serializeSession(id, async () => {
        const context = this.contexts.get(id);
        if (!context) return;
        this.contexts.delete(id);
        await this.#teardownContext(context, reason, { tombstone: false });
      }).catch(() => {});
    }
    await this.reclaimChain.catch(() => {});
    this.contexts.clear();
    this.panelStates.clear();
    this.taskStates.clear();
    this.crashState.clear();
    this.credentials.clearAll();
    this.projectedSessionId = null;
    this.petSessionId = null;
    this.tombstones.clear();
    this.lifecycle.clear();
    return { ok: true };
  }

  // ---------- per-origin cookie transactions ----------

  captureSessionCookie(sessionId, origin, cookie) {
    if (this.tombstones.has(String(sessionId ?? ""))) {
      return Promise.resolve({ ok: false, error: "session-deleted" });
    }
    return this.cookies.capture(origin, cookie);
  }

  restoreSessionCookie(sessionId, origin, jar) {
    if (this.tombstones.has(String(sessionId ?? ""))) {
      return Promise.resolve({ ok: false, error: "session-deleted" });
    }
    return this.cookies.restore(origin, jar);
  }

  dropSessionCookie(sessionId, origin, token, jar) {
    if (this.tombstones.has(String(sessionId ?? ""))) {
      return Promise.resolve({ ok: true, dropped: false, reason: "session-deleted" });
    }
    return this.cookies.drop(origin, token, jar);
  }

  // ---------- credentials / snapshots / accessors ----------

  credentialsFor(sessionId, generation = null) {
    const context = this.contexts.get(String(sessionId ?? ""));
    if (!context || context.closing) return null;
    const gen = generation ?? context.generation;
    if (context.generation !== gen) return null;
    return {
      sessionId: context.sessionId,
      generation: gen,
      get: () => this.credentials.snapshot(context.sessionId, gen),
      setStaticSnapshot: (snapshot) => this.credentials.setStaticSnapshot(context.sessionId, gen, snapshot),
      setTurnSnapshot: (snapshot) => this.credentials.setTurnSnapshot(context.sessionId, gen, snapshot),
      putReadRef: (ref, state) => this.credentials.putReadRef(context.sessionId, gen, ref, state),
      getReadRef: (ref) => this.credentials.getReadRef(context.sessionId, gen, ref),
      deleteReadRef: (ref) => this.credentials.deleteReadRef(context.sessionId, gen, ref),
      clear: () => this.credentials.clear(context.sessionId),
      isCurrent: () => {
        const current = this.contexts.get(context.sessionId);
        return Boolean(current && current.generation === gen && !current.closing
          && !this.tombstones.has(context.sessionId));
      },
    };
  }

  currentGeneration(sessionId) {
    return this.contexts.get(String(sessionId ?? ""))?.generation ?? null;
  }

  generationFor(sessionId) {
    const id = String(sessionId ?? "");
    return this.contexts.get(id)?.generation ?? this.generations.get(id) ?? 0;
  }

  lastUrlFor(sessionId) {
    const id = String(sessionId ?? "");
    return this.contexts.get(id)?.lastUrl
      ?? this.panelStates.get(id)?.lastUrl
      ?? exactHttpUrl(this.hooks.readPersistedPanelUrl?.(id))
      ?? null;
  }

  rememberPanelUrl(sessionId, url) {
    const id = String(sessionId ?? "");
    const target = exactHttpUrl(url);
    if (!id || !target || this.tombstones.has(id)) return false;
    if (this.panelState(id)) this.updatePanelState(id, { lastUrl: target });
    const context = this.contexts.get(id);
    if (context) {
      context.lastUrl = target;
      context.lastPanelNavigation = { target, profileId: context.profileId };
    }
    this.hooks.persistPanelUrl?.(id, target);
    return true;
  }

  getViewForSession(sessionId, generation = null) {
    const context = this.contexts.get(String(sessionId ?? ""));
    if (!context || context.closing) return null;
    if (generation != null && context.generation !== generation) return null;
    return viewUsable(context.view) ? context.view : null;
  }

  hasContext(sessionId) {
    const context = this.contexts.get(String(sessionId ?? ""));
    return Boolean(context && !context.closing);
  }

  getContext(sessionId) {
    const context = this.contexts.get(String(sessionId ?? ""));
    return context && !context.closing ? context : null;
  }

  liveCount() {
    return [...this.contexts.values()].filter((context) => !context.closing && context.view).length;
  }

  findSessionByWebContents(webContents) {
    if (!webContents) return null;
    for (const context of this.contexts.values()) {
      if (context.closing) continue;
      if (context.view?.webContents === webContents) {
        return {
          sessionId: context.sessionId,
          generation: context.generation,
          origin: context.permissionOrigin,
          profileId: context.profileId,
          visible: Boolean(context.visible),
          webContents,
        };
      }
    }
    return null;
  }

  listSessionEntries() {
    const entries = [];
    for (const context of this.contexts.values()) {
      if (context.closing || !viewUsable(context.view)) continue;
      entries.push({
        sessionId: context.sessionId,
        generation: context.generation,
        origin: context.permissionOrigin,
        profileId: context.profileId,
        visible: Boolean(context.visible),
        webContents: context.view.webContents,
      });
    }
    return entries;
  }

  snapshot(sessionId) {
    const id = String(sessionId ?? "");
    const context = this.contexts.get(id);
    const state = this.panelStates.get(id) ?? null;
    const pending = this.hooks.getPendingPermissions?.(id) ?? [];
    const pendingDisplay = this.hooks.getPendingDisplayRequests?.(id) ?? [];
    const crash = this.crashState.get(id) ?? null;
    return {
      sessionId: id,
      generation: context?.generation ?? this.generations.get(id) ?? null,
      live: Boolean(context && !context.closing),
      hidden: context ? !context.visible : true,
      profileId: context?.profileId ?? null,
      profile: context ? { ...context.profileState } : null,
      lastUrl: this.lastUrlFor(id),
      panel: state ? {
        ...state,
        readerSnapshot: state.readerSnapshot ? {
          ...state.readerSnapshot,
          payload: state.readerSnapshot.payload ? { ...state.readerSnapshot.payload } : null,
        } : null,
      } : null,
      pendingPermissionRequests: pending,
      pendingDisplayRequests: pendingDisplay,
      needsManualRetry: Boolean(crash?.needsManualRetry),
      crash: crash ? { ...crash } : null,
      liveContextCount: this.liveCount(),
    };
  }

  isTombstoned(sessionId) {
    return this.tombstones.has(String(sessionId ?? ""));
  }

  // ---------- reclaim timer ----------

  startReclaimer({ intervalMs = 5 * 60 * 1000 } = {}) {
    if (this.reclaimerTimer) return this.reclaimerTimer;
    const setIntervalFn = this.hooks.setIntervalFn ?? setInterval;
    this.reclaimerTimer = setIntervalFn(() => {
      void this.reclaim({ reason: "timer" }).catch(() => {});
    }, intervalMs);
    this.reclaimerTimer?.unref?.();
    return this.reclaimerTimer;
  }

  stopReclaimer() {
    if (!this.reclaimerTimer) return;
    const clearIntervalFn = this.hooks.clearIntervalFn ?? clearInterval;
    clearIntervalFn(this.reclaimerTimer);
    this.reclaimerTimer = null;
  }

  /** Wait for queued lifecycle/reclaim work to settle (tests and shutdown). */
  async idle() {
    for (let i = 0; i < 4; i += 1) {
      const pending = [...this.lifecycle.values()];
      if (pending.length > 0) await Promise.allSettled(pending);
      await this.reclaimChain.catch(() => {});
      if (this.lifecycle.size === 0) break;
    }
  }

  // ---------- internals ----------

  #serializeSession(sessionId, task) {
    const previous = this.lifecycle.get(sessionId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(task);
    const tracked = next.then(() => {}, () => {});
    this.lifecycle.set(sessionId, tracked);
    tracked.finally(() => {
      if (this.lifecycle.get(sessionId) === tracked) this.lifecycle.delete(sessionId);
    });
    return next;
  }

  #normalizeUrl(url) {
    const exact = exactHttpUrl(url);
    if (!exact) return null;
    if (typeof this.hooks.normalizeUrl !== "function") return exact;
    return exactHttpUrl(this.hooks.normalizeUrl(exact)) ?? exact;
  }

  #newGeneration(sessionId) {
    const next = (this.generations.get(sessionId) ?? 0) + 1;
    this.generations.set(sessionId, next);
    return next;
  }

  #defaultBounds() {
    const computed = this.hooks.computeDefaultBounds?.() ?? null;
    return normalizeBounds(computed);
  }

  #createContext(sessionId, { url = null, profileId = null } = {}) {
    const generation = this.#newGeneration(sessionId);
    const fallback = exactHttpUrl(url) ?? this.lastUrlFor(sessionId) ?? null;
    const resolvedProfile = profileId
      ?? profileIdOf(fallback ? this.hooks.resolveProfile?.(fallback) : null)
      ?? "foundry";
    const context = {
      sessionId,
      generation,
      view: null,
      runtime: null,
      lobbyClient: null,
      profileState: { profileId: resolvedProfile, url: null, origin: null },
      profileId: resolvedProfile,
      permissionOrigin: null,
      lastUrl: fallback,
      lastPanelNavigation: null,
      runtimeSourceState: null,
      worldInfoState: null,
      temporaryPermissions: new Set(),
      pendingPermissionRequests: new Map(),
      leases: new Set(),
      loadingCount: 0,
      downloads: new Map(),
      mediaPlaying: false,
      mediaLease: null,
      lastActivityAt: this.now(),
      closing: false,
      crashed: false,
      panelVisible: false,
      visible: false,
      audioMuted: null,
      backgroundThrottling: null,
      pageLoaded: false,
      pageLoadFailed: false,
      lastLoadError: null,
      lastLoadSummary: undefined,
      lastLoadCode: null,
      lastLoadUrl: null,
    };
    const defaultBounds = this.#defaultBounds();
    const view = this.hooks.createView?.({
      sessionId,
      generation,
      profileId: resolvedProfile,
      defaultBounds,
    }) ?? null;
    context.view = view;
    if (view) {
      try { view.setBounds?.(defaultBounds); } catch { /* view may ignore */ }
      try { view.setVisible?.(false); } catch { /* view may ignore */ }
    }
    context.runtime = this.hooks.createRuntime?.({
      sessionId,
      generation,
      profileId: resolvedProfile,
      getWebContents: () => this.#webContentsForContext(context),
      getPanelProfileId: () => context.profileId,
      defaultBounds,
      context,
    }) ?? null;
    if (fallback) {
      context.profileState.url = fallback;
      const state = this.panelState(sessionId);
      if (state && !state.lastUrl) {
        state.lastUrl = fallback;
        this.hooks.persistPanelUrl?.(sessionId, fallback);
      }
    }
    if (resolvedProfile === "mtcompat") this.#enterProfile(context, resolvedProfile, fallback);
    return context;
  }

  async #ensureLoad(context, target, profileId) {
    const id = context.sessionId;
    const profile = profileIdOf(profileId)
      ?? profileIdOf(this.hooks.resolveProfile?.(target))
      ?? context.profileId;
    if (profile) this.#applyProfile(context, profile, target);
    this.#applyPresentation(context);
    this.noteNavigation(id, { generation: context.generation, url: target });
    let loaded = null;
    if (typeof this.hooks.loadPage === "function") {
      try {
        loaded = await this.hooks.loadPage({
          sessionId: id,
          generation: context.generation,
          context,
          url: target,
          profileId: context.profileId,
        });
      } catch (error) {
        loaded = { ok: false, error: error?.message ?? String(error) };
      }
    }
    const ok = loaded ? loaded.ok !== false : true;
    this.#recordLoadOutcome(context, target, loaded, ok);
    return { loaded, ok };
  }

  #recordLoadOutcome(context, target, loaded, ok) {
    context.pageLoaded = Boolean(ok);
    context.pageLoadFailed = !ok;
    context.lastLoadUrl = target;
    context.lastLoadSummary = loaded?.summary;
    context.lastLoadCode = ok ? null : (loaded?.code ?? "LOAD_FAILED");
    context.lastLoadError = ok ? null : (loaded?.error ?? "load failed");
  }

  #ensureResult(context, { created = false, loaded = null, ok = true } = {}) {
    const result = {
      ok: Boolean(ok),
      sessionId: context.sessionId,
      context,
      view: context.view,
      runtime: context.runtime,
      generation: context.generation,
      page: loaded?.page ?? null,
      created: Boolean(created),
    };
    if (loaded?.summary !== undefined) result.summary = loaded.summary;
    if (!result.ok) {
      result.code = loaded?.code ?? context.lastLoadCode ?? "LOAD_FAILED";
      result.error = loaded?.error ?? context.lastLoadError ?? "load failed";
      if (result.summary === undefined && context.lastLoadSummary !== undefined) {
        result.summary = context.lastLoadSummary;
      }
    }
    return result;
  }

  #webContentsForContext(context) {
    if (!context || context.closing) return null;
    const live = this.contexts.get(context.sessionId);
    if (live && live !== context) return null;
    return viewUsable(context.view) ? context.view.webContents : null;
  }

  #isUsableContext(context) {
    if (!context || context.closing || context.crashed) return false;
    return viewUsable(context.view);
  }

  #profileForUrl(sessionId, url) {
    return profileIdOf(this.hooks.resolveProfile?.(url))
      ?? this.contexts.get(sessionId)?.profileId
      ?? "foundry";
  }

  #applyProfile(context, profile, url) {
    const id = profileIdOf(profile);
    if (!id) return;
    context.profileId = id;
    context.profileState.profileId = id;
    if (url) context.profileState.url = url;
    if (id === "mtcompat") this.#enterProfile(context, id, url);
  }

  #enterProfile(context, profileId, url) {
    if (profileId !== "mtcompat") return;
    context.enteredProfiles ??= new Set();
    if (context.enteredProfiles.has(profileId)) return;
    context.enteredProfiles.add(profileId);
    if (!context.lobbyClient && typeof this.hooks.createLobbyClient === "function") {
      context.lobbyClient = this.hooks.createLobbyClient({
        sessionId: context.sessionId,
        generation: context.generation,
        getWebContents: () => this.#webContentsForContext(context),
        url,
      }) ?? null;
    }
    try {
      const outcome = this.hooks.onProfileEnter?.(context, profileId);
      if (outcome && typeof outcome === "object" && "runtimeSourceState" in outcome) {
        context.runtimeSourceState = outcome.runtimeSourceState;
      }
    } catch (error) {
      this.hooks.log?.("[browser] profile enter failed:", error?.message ?? error);
    }
  }

  async #teardownContext(context, reason, { tombstone = false, crash = false } = {}) {
    const id = context.sessionId;
    context.closing = true;
    context.visible = false;
    context.panelVisible = false;
    for (const lease of context.leases) {
      lease.released = true;
      lease._removeAbort?.();
    }
    context.leases.clear();
    if (context.mediaLease) {
      context.mediaLease.released = true;
      context.mediaLease._removeAbort?.();
      context.mediaLease = null;
    }
    context.loadingCount = 0;
    context.downloads.clear();
    context.mediaPlaying = false;
    context.temporaryPermissions.clear();
    context.pendingPermissionRequests.clear();
    this.credentials.clear(id);
    const info = { sessionId: id, generation: context.generation, reason, tombstone, crash };
    try {
      this.hooks.onSessionDestroyed?.(info);
    } catch (error) {
      this.hooks.log?.("[browser] destroy listener failed:", error?.message ?? error);
    }
    const view = context.view;
    const runtime = context.runtime;
    const lobbyClient = context.lobbyClient;
    context.view = null;
    context.runtime = null;
    context.lobbyClient = null;
    if (runtime) {
      try { runtime.invalidate?.(); } catch { /* best effort */ }
      try {
        if (typeof this.hooks.disposeRuntime === "function") this.hooks.disposeRuntime(runtime, context);
        else runtime.dispose?.();
      } catch { /* best effort */ }
    }
    if (lobbyClient) {
      try {
        if (typeof this.hooks.disposeLobbyClient === "function") this.hooks.disposeLobbyClient(lobbyClient, context);
        else lobbyClient.dispose?.();
      } catch { /* best effort */ }
    }
    if (view) {
      try { this.hooks.destroyView?.(view, reason, context); } catch { /* best effort */ }
      try {
        if (typeof this.hooks.destroyView !== "function") {
          if (view.webContents && !view.webContents.isDestroyed?.()) view.webContents.close?.();
        }
      } catch { /* best effort */ }
    }
    if (tombstone) {
      this.panelStates.delete(id);
      this.crashState.delete(id);
    }
  }

  #afterDestroyPresentation(sessionId) {
    let clearedProjection = false;
    if (this.projectedSessionId === sessionId) {
      this.projectedSessionId = null;
      this.projectionEpoch += 1;
      clearedProjection = true;
      try {
        this.hooks.onProjectionChange?.(sessionId, null);
      } catch { /* best effort */ }
    }
    this.#applyAllPresentations();
    return { clearedProjection, epoch: this.projectionEpoch };
  }

  #applyAllPresentations() {
    for (const context of this.contexts.values()) this.#applyPresentation(context);
  }

  #applyPresentation(context) {
    if (!context || context.closing) return;
    const view = context.view;
    if (!view) return;
    const visible = this.windowVisible
      && context.sessionId === this.projectedSessionId
      && Boolean(context.panelVisible);
    context.visible = visible;
    try { view.setVisible?.(visible); } catch { /* view gone */ }
    const muted = !visible;
    if (context.audioMuted !== muted) {
      context.audioMuted = muted;
      try {
        if (typeof this.hooks.setAudioMuted === "function") this.hooks.setAudioMuted(view, muted);
        else if (typeof view.webContents?.setAudioMuted === "function") view.webContents.setAudioMuted(muted);
        else if (typeof view.setAudioMuted === "function") view.setAudioMuted(muted);
      } catch { /* view gone */ }
    }
    const hasLease = context.leases.size > 0
      || context.loadingCount > 0
      || context.downloads.size > 0
      || context.mediaPlaying;
    const backgroundThrottling = !(visible || hasLease);
    if (context.backgroundThrottling !== backgroundThrottling) {
      context.backgroundThrottling = backgroundThrottling;
      try {
        if (typeof this.hooks.setBackgroundThrottling === "function") {
          this.hooks.setBackgroundThrottling(view, backgroundThrottling);
        } else if (typeof view.webContents?.setBackgroundThrottling === "function") {
          view.webContents.setBackgroundThrottling(backgroundThrottling);
        }
      } catch { /* view gone */ }
    }
  }

  #contextForEvent(sessionId, generation) {
    const id = String(sessionId ?? "");
    if (!id || this.tombstones.has(id)) return null;
    const context = this.contexts.get(id);
    if (!context || context.closing) return null;
    if (generation != null && context.generation !== generation) return null;
    return context;
  }
}

export { normalizeBounds as normalizeDefaultBounds };
