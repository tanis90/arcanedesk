import { randomUUID } from "node:crypto";

function exactOrigin(value) {
  try {
    const url = new URL(String(value ?? ""));
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

/** User-gesture-gated screen/window selection for getDisplayMedia(). */
export class DisplayMediaController {
  /**
   * @param {{
   *   desktopCapturer: any,
   *   getFoundryWebContents?: () => any,
   *   getFoundryOrigin?: () => string | null,
   *   resolveRequestSession?: (request: any) => ({ sessionId?: string | null, generation?: number | null, webContents?: any, origin?: string | null } | null),
   *   listSessions?: () => any[],
   *   sendToRenderer: (event: any) => void,
   *   isSessionForeground?: (sessionId: string) => boolean,
   *   onBackgroundRequest?: (event: any) => void,
   *   platform?: string,
   *   requestTimeoutMs?: number,
   *   idFactory?: () => string,
   *   log?: (...args: any[]) => void,
   * }} options
   */
  constructor({
    desktopCapturer,
    getFoundryWebContents,
    getFoundryOrigin,
    resolveRequestSession = null,
    listSessions = null,
    sendToRenderer,
    isSessionForeground = null,
    onBackgroundRequest = null,
    platform = process.platform,
    requestTimeoutMs = 120_000,
    idFactory = () => `display_${randomUUID()}`,
    log = console.log,
  }) {
    this.desktopCapturer = desktopCapturer;
    this.getFoundryWebContents = getFoundryWebContents;
    this.getFoundryOrigin = getFoundryOrigin;
    this.resolveRequestSession = resolveRequestSession;
    this.listSessions = listSessions;
    this.sendToRenderer = sendToRenderer;
    this.isSessionForeground = isSessionForeground;
    this.onBackgroundRequest = onBackgroundRequest;
    this.platform = platform;
    this.requestTimeoutMs = requestTimeoutMs;
    this.idFactory = idFactory;
    this.log = log;
    this.pending = new Map();
  }

  #matchCandidate(candidate, request, frame) {
    const webContents = candidate?.webContents ?? null;
    const expectedOrigin = exactOrigin(candidate?.origin ?? this.getFoundryOrigin?.());
    if (!webContents || webContents.isDestroyed?.() || !expectedOrigin || !frame || frame.isDestroyed?.()) return null;
    if (frame.parent !== null) return null;
    if (frame.frameTreeNodeId !== webContents.mainFrame?.frameTreeNodeId) return null;
    if (exactOrigin(request.securityOrigin) !== expectedOrigin || exactOrigin(frame.origin) !== expectedOrigin) return null;
    return {
      webContents,
      origin: expectedOrigin,
      sessionId: candidate.sessionId ?? null,
      generation: candidate.generation ?? null,
    };
  }

  trustedRequest(request) {
    const frame = request?.frame;
    if (!frame || frame.isDestroyed?.()) return null;
    if (request.userGesture !== true || request.videoRequested !== true) return null;
    if (frame.parent !== null) return null;

    if (typeof this.resolveRequestSession === "function") {
      const resolved = this.resolveRequestSession(request);
      if (resolved) return this.#matchCandidate(resolved, request, frame);
      // A resolver-aware deployment must not fall back to a stale single getter.
      if (typeof this.listSessions !== "function") return null;
    }
    if (typeof this.listSessions === "function") {
      let sessions = [];
      try {
        sessions = this.listSessions() ?? [];
      } catch {
        sessions = [];
      }
      for (const entry of sessions) {
        const matched = this.#matchCandidate(entry, request, frame);
        if (matched) return matched;
      }
      return null;
    }
    const legacy = {
      webContents: this.getFoundryWebContents?.(),
      origin: this.getFoundryOrigin?.(),
      sessionId: null,
      generation: null,
    };
    return this.#matchCandidate(legacy, request, frame);
  }

  #isBackground(sessionId) {
    if (sessionId == null || typeof this.isSessionForeground !== "function") return false;
    try {
      return !this.isSessionForeground(sessionId);
    } catch {
      return false;
    }
  }

  #descriptorFor(pending, { background = this.#isBackground(pending.sessionId) } = {}) {
    const descriptor = { ...pending.descriptor, sources: [...pending.descriptor.sources] };
    if (pending.sessionId != null) descriptor.sessionId = pending.sessionId;
    else delete descriptor.sessionId;
    if (pending.generation != null) descriptor.generation = pending.generation;
    else delete descriptor.generation;
    if (background) descriptor.background = true;
    else delete descriptor.background;
    return descriptor;
  }

  #emitPending(pending, { replay = false } = {}) {
    const background = this.#isBackground(pending.sessionId);
    pending.background = background;
    const descriptor = this.#descriptorFor(pending, { background });
    // Replaying a pending picker on session switch must not register the
    // background notice again.
    if (!replay && background) {
      try {
        this.onBackgroundRequest?.(descriptor);
      } catch (error) {
        this.log(`[permissions] background notice failed: ${error.message}`);
      }
    }
    try {
      this.sendToRenderer(descriptor);
    } catch (error) {
      this.log(`[permissions] failed to show display source picker: ${error.message}`);
      this.finish(pending, {}, "renderer-unavailable");
      return false;
    }
    return true;
  }

  async handle(request, callback) {
    const trusted = this.trustedRequest(request);
    if (!trusted) {
      callback({});
      return;
    }

    // Only one chooser per session can be meaningfully acted on at a time.
    if (trusted.sessionId != null) this.cancelSession(trusted.sessionId, "superseded");
    else this.cancelAll("superseded");
    let sources;
    try {
      sources = await this.desktopCapturer.getSources({
        types: ["window", "screen"],
        thumbnailSize: { width: 280, height: 158 },
        fetchWindowIcons: true,
      });
    } catch (error) {
      this.log(`[permissions] could not enumerate display sources: ${error.message}`);
      callback({});
      return;
    }
    const current = this.trustedRequest(request);
    if (
      !current
      || current.sessionId !== trusted.sessionId
      || current.generation !== trusted.generation
      || sources.length === 0
    ) {
      callback({});
      return;
    }

    const requestId = this.idFactory();
    const sourceById = new Map(sources.map((source) => [source.id, source]));
    const descriptor = {
      type: "display_source_request",
      requestId,
      origin: trusted.origin,
      audioAvailable: this.platform === "win32" && request.audioRequested === true,
      sources: sources.map((source) => ({
        id: source.id,
        name: source.name,
        kind: source.id.startsWith("screen:") ? "screen" : "window",
        thumbnail: source.thumbnail?.isEmpty?.() ? "" : source.thumbnail?.toDataURL?.() ?? "",
        appIcon: source.appIcon?.isEmpty?.() ? "" : source.appIcon?.toDataURL?.() ?? "",
      })),
    };
    if (trusted.sessionId != null) descriptor.sessionId = trusted.sessionId;
    if (trusted.generation != null) descriptor.generation = trusted.generation;
    const pending = {
      requestId,
      callback,
      sourceById,
      audioAvailable: descriptor.audioAvailable,
      sessionId: trusted.sessionId,
      generation: trusted.generation,
      origin: trusted.origin,
      background: this.#isBackground(trusted.sessionId),
      descriptor,
      timer: null,
    };
    pending.timer = setTimeout(() => this.finish(pending, {}, "timeout"), this.requestTimeoutMs);
    pending.timer?.unref?.();
    this.pending.set(requestId, pending);
    this.#emitPending(pending);
  }

  pendingForSession(sessionId) {
    const id = sessionId == null ? null : String(sessionId);
    const descriptors = [];
    for (const pending of this.pending.values()) {
      if (pending.sessionId !== id) continue;
      descriptors.push(this.#descriptorFor(pending));
    }
    return descriptors;
  }

  /** Re-send picker cards when the user switches back to the session. */
  emitPendingSnapshot(sessionId) {
    const id = sessionId == null ? null : String(sessionId);
    let count = 0;
    for (const pending of [...this.pending.values()]) {
      if (pending.sessionId !== id) continue;
      if (!this.pending.has(pending.requestId)) continue;
      this.#emitPending(pending, { replay: true });
      count += 1;
    }
    return count;
  }

  respond(requestId, sourceId, includeAudio) {
    const pending = this.pending.get(String(requestId ?? ""));
    if (!pending) return { ok: false, error: "display request expired" };
    if (!sourceId) {
      this.finish(pending, {}, "user-cancel");
      return { ok: true, granted: false };
    }
    const source = pending.sourceById.get(String(sourceId));
    if (!source) return { ok: false, error: "invalid display source" };
    const streams = { video: source };
    if (pending.audioAvailable && includeAudio === true) streams.audio = "loopback";
    this.finish(pending, streams, "user");
    return { ok: true, granted: true };
  }

  finish(pending, streams, reason) {
    if (!this.pending.has(pending.requestId)) return;
    clearTimeout(pending.timer);
    this.pending.delete(pending.requestId);
    try {
      pending.callback(streams);
    } catch {
      /* Requesting frame disappeared. */
    }
    const event = {
      type: "display_source_resolved",
      requestId: pending.requestId,
      reason,
    };
    if (pending.sessionId != null) event.sessionId = pending.sessionId;
    if (pending.generation != null) event.generation = pending.generation;
    if (this.#isBackground(pending.sessionId)) event.background = true;
    try {
      this.sendToRenderer(event);
    } catch {
      /* Chat renderer is already gone. */
    }
  }

  cancelSession(sessionId, reason = "navigation") {
    const id = sessionId == null ? null : String(sessionId);
    for (const pending of [...this.pending.values()]) {
      if (pending.sessionId !== id) continue;
      this.finish(pending, {}, reason);
    }
  }

  cancelAll(reason = "navigation") {
    for (const pending of [...this.pending.values()]) this.finish(pending, {}, reason);
  }
}

/** Explicitly cancel device selection paths that bypass ordinary permissions. */
export function installDevicePermissionDenials(electronSession) {
  electronSession.setDevicePermissionHandler(() => false);
  electronSession.on("select-hid-device", (event, _details, callback) => {
    event.preventDefault();
    callback();
  });
  electronSession.on("select-serial-port", (event, _ports, _webContents, callback) => {
    event.preventDefault();
    callback("");
  });
  electronSession.on("select-usb-device", (event, _details, callback) => {
    event.preventDefault();
    callback();
  });
}
