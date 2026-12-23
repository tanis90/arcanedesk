import { randomUUID } from "node:crypto";
import { PERSISTABLE_PERMISSION_KEYS } from "./web-permission-store.js";

const FIXED_ALLOW = new Set(["fullscreen", "clipboard-sanitized-write"]);
const ASK_SESSION = new Set(["clipboard-read", "pointerLock"]);
const ASK_PERSIST = new Set(["notifications", "speaker-selection"]);

function exactOrigin(value) {
  try {
    const url = new URL(String(value ?? ""));
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

// 产品决策:本应用不使用摄像头(签名版 entitlements 只含 audio-input;
// hardened runtime 下无 camera entitlement 时请求摄像头会被系统直接杀进程,
// 所以 video 必须在策略层就被拒掉,不能走到系统授权)。
function mediaTypesFromRequest(details) {
  if (!Array.isArray(details?.mediaTypes)) return [];
  return [...new Set(details.mediaTypes.filter((type) => type === "audio"))];
}

function keysForRequest(permission, details) {
  if (permission === "media") return mediaTypesFromRequest(details).map((type) => `media:${type}`);
  if (ASK_SESSION.has(permission) || ASK_PERSIST.has(permission)) return [permission];
  return [];
}

function keyForCheck(permission, details) {
  if (permission !== "media") return permission;
  const type = details?.mediaType;
  return type === "audio" ? `media:${type}` : null;
}

function originMatches(value, expected) {
  return Boolean(expected) && exactOrigin(value) === expected;
}

/**
 * The single policy truth used by Electron's permission check and request handlers.
 * It deliberately has no Electron imports so the trust and lifecycle rules can be
 * covered by fast node:test unit tests.
 *
 * Multi-session: `resolveSession(webContents)` maps a Foundry view to
 * `{sessionId, origin, generation}`; temporary grants, pending requests,
 * denials and cancellation are scoped to that session while history/navigation
 * cancellation never touches another session.
 */
export class WebPermissionPolicy {
  /**
   * @param {{
   *   store: any,
   *   getChatWebContents?: () => any,
   *   getFoundryWebContents?: () => any,
   *   getFoundryOrigin?: () => string | null,
   *   sendToRenderer: (event: any) => void,
   *   resolveSession?: (webContents: any) => ({ sessionId?: string | null, generation?: number | null, origin?: string | null } | null),
   *   isSessionForeground?: (sessionId: string) => boolean,
   *   onBackgroundRequest?: (event: any) => void,
   *   requestTimeoutMs?: number,
   *   idFactory?: () => string,
   *   log?: (...args: any[]) => void,
   * }} options
   */
  constructor({
    store,
    getChatWebContents,
    getFoundryWebContents,
    getFoundryOrigin,
    sendToRenderer,
    resolveSession = null,
    isSessionForeground = null,
    onBackgroundRequest = null,
    requestTimeoutMs = 60_000,
    idFactory = () => `perm_${randomUUID()}`,
    log = console.log,
  }) {
    this.store = store;
    this.getChatWebContents = getChatWebContents;
    this.getFoundryWebContents = getFoundryWebContents;
    this.getFoundryOrigin = getFoundryOrigin;
    this.sendToRenderer = sendToRenderer;
    this.resolveSession = resolveSession;
    this.isSessionForeground = isSessionForeground;
    this.onBackgroundRequest = onBackgroundRequest;
    this.requestTimeoutMs = requestTimeoutMs;
    this.idFactory = idFactory;
    this.log = log;
    this.sessionGrants = new Set();
    this.denials = new Map();
    this.pending = new Map();
    this.pendingByKey = new Map();
  }

  #resolveFoundrySession(webContents) {
    if (webContents && webContents === this.getChatWebContents?.()) return null;
    if (typeof this.resolveSession === "function") {
      const resolved = this.resolveSession(webContents);
      if (!resolved) return null;
      const sessionId = resolved.sessionId ?? null;
      const origin = exactOrigin(resolved.origin ?? this.getFoundryOrigin?.());
      return {
        sessionId,
        generation: resolved.generation ?? null,
        origin,
        legacy: false,
      };
    }
    if (webContents && webContents === this.getFoundryWebContents?.()) {
      return {
        sessionId: null,
        generation: null,
        origin: exactOrigin(this.getFoundryOrigin?.()),
        legacy: true,
      };
    }
    return null;
  }

  #sessionKey(sessionId) {
    return sessionId == null ? "legacy" : String(sessionId);
  }

  surface(webContents) {
    if (webContents && webContents === this.getChatWebContents?.()) return "chat";
    return this.#resolveFoundrySession(webContents) ? "foundry" : "other";
  }

  trustedFoundryRequest(webContents, details) {
    const session = this.#resolveFoundrySession(webContents);
    const expected = session?.origin ?? null;
    if (!expected || details?.isMainFrame !== true) return null;
    if (!originMatches(details.requestingUrl, expected)) return null;
    if (details.securityOrigin && !originMatches(details.securityOrigin, expected)) return null;
    return { origin: expected, sessionId: session.sessionId, generation: session.generation };
  }

  trustedFoundryCheck(webContents, requestingOrigin, details) {
    const session = this.#resolveFoundrySession(webContents);
    const expected = session?.origin ?? null;
    if (!expected || details?.isMainFrame !== true) return null;
    if (!originMatches(requestingOrigin, expected)) return null;
    if (details.embeddingOrigin && !originMatches(details.embeddingOrigin, expected)) return null;
    if (details.securityOrigin && !originMatches(details.securityOrigin, expected)) return null;
    return { origin: expected, sessionId: session.sessionId, generation: session.generation };
  }

  grantToken(webContents, origin, key, sessionId = undefined) {
    const resolved = sessionId !== undefined ? { sessionId } : this.#resolveFoundrySession(webContents);
    return `${this.#sessionKey(resolved?.sessionId)}|${webContents?.id ?? "gone"}|${origin}|${key}`;
  }

  isGranted(webContents, origin, key, sessionId = undefined) {
    return this.sessionGrants.has(this.grantToken(webContents, origin, key, sessionId))
      || this.store.get(origin, key) === "allow";
  }

  check(webContents, permission, requestingOrigin, details = {}) {
    const surface = this.surface(webContents);
    if (surface === "chat") {
      if (permission === "clipboard-sanitized-write") return true;
      return permission === "media" && details.mediaType === "audio";
    }

    const trusted = this.trustedFoundryCheck(webContents, requestingOrigin, details);
    if (!trusted) return false;
    const { origin, sessionId } = trusted;
    if (FIXED_ALLOW.has(permission)) return true;

    const key = keyForCheck(permission, details);
    if (!key) return false;
    if (!ASK_SESSION.has(permission) && !PERSISTABLE_PERMISSION_KEYS.has(key)) return false;
    if (this.store.get(origin, key) === "deny") return false;
    return this.isGranted(webContents, origin, key, sessionId);
  }

  request(webContents, permission, callback, details = {}) {
    const surface = this.surface(webContents);
    if (surface === "chat") {
      if (permission === "clipboard-sanitized-write") {
        callback(true);
        return;
      }
      const mediaTypes = mediaTypesFromRequest(details);
      callback(permission === "media" && mediaTypes.length === 1 && mediaTypes[0] === "audio");
      return;
    }

    const trusted = this.trustedFoundryRequest(webContents, details);
    if (!trusted) {
      callback(false);
      return;
    }
    const { origin, sessionId, generation } = trusted;
    if (FIXED_ALLOW.has(permission) || permission === "display-capture") {
      // display-capture is authorized by the separate user-gesture/source picker handler.
      callback(true);
      return;
    }

    const requestedKeys = keysForRequest(permission, details);
    if (requestedKeys.length === 0) {
      callback(false);
      return;
    }
    if (requestedKeys.some((key) => this.store.get(origin, key) === "deny")) {
      callback(false);
      return;
    }
    const missingKeys = requestedKeys.filter((key) => !this.isGranted(webContents, origin, key, sessionId));
    if (missingKeys.length === 0) {
      callback(true);
      return;
    }

    const denialKey = `${this.#sessionKey(sessionId)}|${webContents?.id ?? "gone"}|${origin}|${permission}`;
    if ((this.denials.get(denialKey) ?? 0) >= 3) {
      callback(false);
      return;
    }
    this.enqueue({
      webContents,
      origin,
      sessionId,
      generation,
      permission,
      missingKeys,
      callback,
      denialKey,
    });
  }

  enqueue({ webContents, origin, sessionId = null, generation = null, permission, missingKeys, callback, denialKey }) {
    // Merge concurrent audio requests into one understandable prompt. Other
    // duplicate permission requests share the same answer and callback lifecycle.
    const pendingKey = `${this.#sessionKey(sessionId)}|${webContents?.id ?? "gone"}|${origin}|${permission}`;
    let request = this.pendingByKey.get(pendingKey);
    if (!request) {
      const requestId = this.idFactory();
      const background = this.#isBackground(sessionId);
      request = {
        requestId,
        pendingKey,
        webContents,
        origin,
        sessionId,
        generation,
        permission,
        keys: new Set(),
        callbacks: [],
        denialKey,
        canPersist: permission === "media" || ASK_PERSIST.has(permission),
        background,
        timer: null,
      };
      request.timer = setTimeout(() => this.finish(request, false, "timeout"), this.requestTimeoutMs);
      // A background request that times out is not a user refusal and must not
      // count toward the 3-denial permanent silence window.
      request.timer?.unref?.();
      this.pending.set(requestId, request);
      this.pendingByKey.set(pendingKey, request);
    }
    for (const key of missingKeys) request.keys.add(key);
    request.callbacks.push(callback);
    this.emitRequest(request);
  }

  #isBackground(sessionId) {
    if (sessionId == null || typeof this.isSessionForeground !== "function") return false;
    try {
      return !this.isSessionForeground(sessionId);
    } catch {
      return false;
    }
  }

  #eventFor(request, { background = this.#isBackground(request.sessionId) } = {}) {
    const mediaTypes = request.permission === "media"
      ? [...request.keys].map((key) => key.slice("media:".length)).sort()
      : undefined;
    const event = {
      type: "permission_request",
      requestId: request.requestId,
      origin: request.origin,
      permission: request.permission,
      mediaTypes,
      canPersist: request.canPersist,
    };
    if (request.sessionId != null) event.sessionId = request.sessionId;
    if (request.generation != null) event.generation = request.generation;
    if (background) event.background = true;
    return event;
  }

  emitRequest(request, { replay = false } = {}) {
    const background = this.#isBackground(request.sessionId);
    request.background = background;
    const event = this.#eventFor(request, { background });
    // Replaying a pending card when switching back to its session must not
    // register the background notice a second time.
    if (!replay && background) {
      try {
        this.onBackgroundRequest?.(event);
      } catch (error) {
        this.log(`[permissions] background notice failed: ${error.message}`);
      }
    }
    try {
      this.sendToRenderer(event);
    } catch (error) {
      this.log(`[permissions] failed to show request: ${error.message}`);
      this.finish(request, false, "renderer-unavailable");
    }
  }

  /** Pending descriptors for a session snapshot / projection re-push. */
  pendingRequestsFor(sessionId) {
    const id = sessionId == null ? null : String(sessionId);
    const requests = [];
    for (const request of this.pending.values()) {
      if (request.sessionId !== id) continue;
      requests.push(this.#eventFor(request));
    }
    return requests;
  }

  /** Re-send current pending cards when switching back to the session. */
  emitPendingSnapshot(sessionId) {
    const id = sessionId == null ? null : String(sessionId);
    let count = 0;
    for (const request of [...this.pending.values()]) {
      if (request.sessionId !== id) continue;
      if (!this.pending.has(request.requestId)) continue;
      this.emitRequest(request, { replay: true });
      count += 1;
    }
    return count;
  }

  respond(requestId, decision) {
    const request = this.pending.get(String(requestId ?? ""));
    if (!request) return { ok: false, error: "permission request expired" };
    const allowed = decision === "allow-session" || decision === "allow-persist";
    const persist = decision === "allow-persist" || decision === "deny-persist";
    if (!allowed && decision !== "deny" && decision !== "deny-persist") {
      return { ok: false, error: "invalid permission decision" };
    }
    if (persist && !request.canPersist) return { ok: false, error: "permission cannot be persisted" };

    if (allowed) {
      for (const key of request.keys) {
        if (decision === "allow-persist") {
          try {
            this.store.set(request.origin, key, "allow");
          } catch (error) {
            // A disk problem must not turn the user's explicit Allow click into a
            // broken feature. Keep it for this panel and report the persistence loss.
            this.sessionGrants.add(this.grantToken(request.webContents, request.origin, key, request.sessionId));
            this.log(`[permissions] could not persist allow for ${key}: ${error.message}`);
          }
        } else this.sessionGrants.add(this.grantToken(request.webContents, request.origin, key, request.sessionId));
      }
    } else {
      // Only an explicit user denial counts; background/foreground timeouts do not.
      this.denials.set(request.denialKey, (this.denials.get(request.denialKey) ?? 0) + 1);
      if (decision === "deny-persist") {
        for (const key of request.keys) {
          try {
            this.store.set(request.origin, key, "deny");
          } catch (error) {
            this.log(`[permissions] could not persist deny for ${key}: ${error.message}`);
          }
        }
      }
    }
    this.finish(request, allowed, "user");
    return { ok: true, granted: allowed };
  }

  pendingInfo(requestId) {
    const request = this.pending.get(String(requestId ?? ""));
    if (!request) return null;
    return {
      permission: request.permission,
      sessionId: request.sessionId ?? undefined,
      mediaTypes: request.permission === "media"
        ? [...request.keys].map((key) => key.slice("media:".length)).sort()
        : [],
    };
  }

  finish(request, granted, reason) {
    if (!this.pending.has(request.requestId)) return;
    clearTimeout(request.timer);
    this.pending.delete(request.requestId);
    this.pendingByKey.delete(request.pendingKey);
    for (const callback of request.callbacks.splice(0)) {
      try {
        callback(Boolean(granted));
      } catch {
        /* Chromium request already disappeared. */
      }
    }
    const event = {
      type: "permission_resolved",
      requestId: request.requestId,
      granted: Boolean(granted),
      reason,
    };
    if (request.sessionId != null) event.sessionId = request.sessionId;
    if (request.generation != null) event.generation = request.generation;
    if (this.#isBackground(request.sessionId)) event.background = true;
    try {
      this.sendToRenderer(event);
    } catch {
      /* Chat renderer is already gone. */
    }
  }

  /**
   * @param {string} [reason]
   * @param {{ sessionId?: string | null }} [options]
   */
  cancelPending(reason = "navigation", { sessionId } = {}) {
    const scoped = sessionId !== undefined;
    const id = scoped ? (sessionId == null ? null : String(sessionId)) : null;
    for (const request of [...this.pending.values()]) {
      if (scoped && request.sessionId !== id) continue;
      this.finish(request, false, reason);
    }
  }

  cancelSession(sessionId, reason = "navigation") {
    this.cancelPending(reason, { sessionId });
  }

  /**
   * @param {string} [reason]
   * @param {{ sessionId?: string | null }} [options]
   */
  clearSessionGrants(reason = "panel-closed", { sessionId } = {}) {
    if (sessionId !== undefined) {
      const id = sessionId == null ? null : String(sessionId);
      this.cancelPending(reason, { sessionId: id });
      const prefix = `${this.#sessionKey(id)}|`;
      for (const token of [...this.sessionGrants]) {
        if (token.startsWith(prefix)) this.sessionGrants.delete(token);
      }
      for (const key of [...this.denials.keys()]) {
        if (key.startsWith(prefix)) this.denials.delete(key);
      }
      return;
    }
    this.cancelPending(reason);
    this.sessionGrants.clear();
    this.denials.clear();
  }

  clearSession(sessionId, reason = "panel-closed") {
    this.clearSessionGrants(reason, { sessionId });
  }

  revoke(origin, key) {
    const result = this.store.revoke(origin, key);
    if (!result.ok) return result;
    const suffix = `|${exactOrigin(origin)}|${key}`;
    for (const token of [...this.sessionGrants]) {
      if (token.endsWith(suffix)) this.sessionGrants.delete(token);
    }
    return { ok: true };
  }

  clearOrigin(origin) {
    const normalized = exactOrigin(origin);
    const result = this.store.clear(normalized);
    if (!result.ok) return result;
    for (const token of [...this.sessionGrants]) {
      if (token.includes(`|${normalized}|`)) this.sessionGrants.delete(token);
    }
    return { ok: true };
  }

  listPersisted() {
    return this.store.list();
  }
}
