// Current-session projection only. BrowserSessionManager owns every Foundry
// view/runtime; this projector manages visibility, bounds and surfaces for the
// active session, plus the single reader WebContentsView whose content is
// restored from per-session snapshots without re-reading disk or reloading.

import {
  READER_CONTENT_CHANNEL,
  READER_LOCALE_CHANNEL,
  READER_THEME_CHANNEL,
  STATE,
} from "./panel-surface-controller.js";

const SURFACE_FOUNDRY = "foundry";
const SURFACE_READER = "reader";

function viewUsable(view) {
  if (!view || !view.webContents) return false;
  try {
    if (typeof view.webContents.isDestroyed === "function" && view.webContents.isDestroyed()) return false;
    if (typeof view.webContents.isCrashed === "function" && view.webContents.isCrashed()) return false;
  } catch {
    return false;
  }
  return true;
}

function emptySnapshot() {
  return {
    rawPath: null,
    absolute: null,
    baseDir: null,
    payload: { empty: true },
    scrollTop: 0,
  };
}

function copySnapshot(snapshot) {
  if (!snapshot) return null;
  return {
    rawPath: snapshot.rawPath ?? null,
    absolute: snapshot.absolute ?? null,
    baseDir: snapshot.baseDir ?? null,
    payload: snapshot.payload && typeof snapshot.payload === "object" ? { ...snapshot.payload } : null,
    scrollTop: Number.isFinite(snapshot.scrollTop) && snapshot.scrollTop > 0 ? snapshot.scrollTop : 0,
  };
}

/**
 * @typedef {object} ActivePanelProjectorHooks
 * @property {import("./browser-session-manager.js").BrowserSessionManager} [manager]
 * @property {() => any} [getWindow]
 * @property {() => ({bounds: object, chatWidth: number, gutter: number}|null)} [computeLayout]
 * @property {(event: any) => void} [emit]
 * @property {(sessionId: string|null) => void} [setProjected]
 * @property {(sessionId: string, options: {fallbackUrl: string|null, restore?: boolean}) => Promise<any>|any} [showFoundry]
 * @property {(sessionId: string) => Promise<any>|any} [reloadFoundry]
 * @property {(sessionId: string, rawPath: string) => any} [readNote]
 * @property {(sessionId: string, absolute: string, baseDir: string) => any} [rereadNote]
 * @property {(info: {sessionId: string|null}) => any} [createReaderView]
 * @property {(view: any) => void} [destroyReaderView]
 * @property {(sessionId: string) => string|null} [resolveFallbackUrl]
 * @property {(view: any, snapshot: any, pagePayload: any) => void} [applyReaderSnapshot]
 * @property {(view: any, sessionId: string) => number} [getReaderScrollTop]
 * @property {(sessionId: string) => number} [getGeneration]
 * @property {(sessionId: string, reason: string) => void} [touch]
 * @property {(sessionId: string) => any[]} [getPendingPermissions]
 * @property {(sessionId: string) => any[]} [getPendingDisplayRequests]
 * @property {(sessionId: string|null, snapshot: any) => void} [onSessionActivated]
 * @property {(sessionId: string) => any} [getPanelState]
 * @property {(sessionId: string, patch: any) => any} [updatePanelState]
 * @property {(sessionId: string) => boolean} [hasFoundry]
 * @property {(sessionId: string) => any} [getFoundryView]
 * @property {(sessionId: string, visible: boolean) => void} [setFoundryVisible]
 */

export class ActivePanelProjector {
  /** @param {ActivePanelProjectorHooks} [hooks] */
  constructor(hooks = {}) {
    this.hooks = hooks;
    this.manager = hooks.manager ?? null;
    this.activeSessionId = null;
    this.readerView = null;
    this.readerSessionId = null;
    this.theme = null;
    this.locale = null;
  }

  // ---------- read-only projection (legacy-compatible) ----------

  get state() {
    const id = this.activeSessionId;
    if (!id) return STATE.CLOSED;
    const state = this.#state(id);
    if (!state?.panelOpen) return STATE.CLOSED;
    if (state.preferredSurface === SURFACE_READER) {
      return this.#hasFoundry(id) ? STATE.READER_F : STATE.READER_C;
    }
    return STATE.FOUNDRY;
  }

  get surface() {
    const id = this.activeSessionId;
    if (!id) return null;
    const state = this.#state(id);
    if (!state?.panelOpen) return null;
    return state.preferredSurface === SURFACE_READER ? SURFACE_READER : SURFACE_FOUNDRY;
  }

  get origin() {
    const id = this.activeSessionId;
    if (!id) return null;
    const state = this.#state(id);
    if (!state?.panelOpen || state.preferredSurface !== SURFACE_READER) return null;
    return this.#hasFoundry(id) ? SURFACE_FOUNDRY : "closed";
  }

  get readerPath() {
    const id = this.activeSessionId;
    if (!id) return null;
    return this.#state(id)?.readerSnapshot?.rawPath ?? null;
  }

  get foundryView() {
    const id = this.activeSessionId;
    return id ? this.#getFoundryView(id) : null;
  }

  activeView() {
    if (this.state === STATE.CLOSED) return null;
    if (this.surface === SURFACE_READER) {
      return viewUsable(this.readerView) ? this.readerView : null;
    }
    return this.foundryView;
  }

  // ---------- session activation ----------

  /**
   * Switch the projected session. Never re-reads a document and never reloads
   * the reader view: the target session's complete snapshot (payload/baseDir/
   * scrollTop) is pushed over the existing content channel.
   */
  async activate(sessionId) {
    const next = sessionId == null ? null : String(sessionId);
    if (next && this.manager?.isTombstoned?.(next)) {
      return { ok: false, code: "SESSION_DELETED", sessionId: next };
    }
    const previous = this.activeSessionId;
    if (previous === next) {
      await this.#projectActive({ restore: true });
      return { ok: true, sessionId: next, generation: next ? this.#generation(next) : null };
    }
    this.#activeHideFor(previous);
    this.activeSessionId = next;
    if (this.manager?.setProjected) {
      const projected = this.manager.setProjected(next);
      if (projected?.ok === false) {
        this.activeSessionId = previous ?? null;
        return projected;
      }
    } else {
      this.hooks.setProjected?.(next);
    }
    if (previous != null) this.#setFoundryVisible(previous, false);
    let snapshot = null;
    if (next) snapshot = this.snapshotFor(next);
    try {
      this.hooks.onSessionActivated?.(next, snapshot);
    } catch {
      /* listener failure must not break projection */
    }
    if (!next) {
      this.#hideReader();
      return { ok: true, sessionId: null, generation: null };
    }
    const state = this.#state(next);
    if (state?.panelOpen) {
      const projected = await this.#projectActive({ restore: true });
      if (projected?.ok === false) return projected;
    } else {
      this.#setFoundryVisible(next, false);
      this.#hideReader();
      this.#emitStatus(next);
      this.#emitLayoutClosed(next);
    }
    return {
      ok: true,
      sessionId: next,
      generation: this.#generation(next),
      snapshot: this.snapshotFor(next),
    };
  }

  /** Alias kept for registry activation callbacks. */
  setActiveSession(sessionId) {
    return this.activate(sessionId);
  }

  // ---------- user/tool surface verbs ----------

  async showFoundry() {
    const id = this.#requireActive();
    if (!id) return { ok: false, code: "NO_ACTIVE_SESSION" };
    if (this.#readerViewUsable()) this.#setViewVisible(this.readerView, false);
    const result = this.hooks.showFoundry
      ? await this.hooks.showFoundry(id, { fallbackUrl: this.#fallbackUrl(id), restore: false })
      : { ok: true };
    if (result?.ok === false) {
      return this.#presentFoundryFailure(id, result, { closeWhenNoContext: true });
    }
    this.#patch(id, { panelOpen: true, preferredSurface: SURFACE_FOUNDRY });
    this.#setFoundryVisible(id, true);
    this.#touch(id, "panel-show-foundry");
    this.#emitStatus(id);
    this.layout();
    return {
      ok: true,
      state: this.state,
      sessionId: id,
      generation: this.#generation(id),
    };
  }

  async showReader(rawPath) {
    const id = this.#requireActive();
    if (!id) return { ok: false, code: "NO_ACTIVE_SESSION" };
    let payload;
    try {
      payload = await this.hooks.readNote(id, rawPath);
    } catch (error) {
      payload = { error: "missing", detail: error?.message ?? String(error) };
    }
    payload = payload && typeof payload === "object" ? payload : { error: "missing" };
    const snapshot = {
      rawPath,
      absolute: !payload.error && typeof payload.absolute === "string" ? payload.absolute : null,
      baseDir: !payload.error && typeof payload.baseDir === "string" ? payload.baseDir : null,
      payload: { ...payload },
      scrollTop: 0,
    };
    this.#patch(id, { panelOpen: true, preferredSurface: SURFACE_READER, readerSnapshot: snapshot });
    this.#setFoundryVisible(id, false);
    this.#showReaderSnapshot(id, snapshot);
    this.#touch(id, "panel-show-reader");
    this.#emitStatus(id);
    this.layout();
    return {
      ok: true,
      state: this.state,
      error: payload.error ?? null,
      sessionId: id,
      generation: this.#generation(id),
    };
  }

  async openPanel() {
    const id = this.#requireActive();
    if (!id) return { ok: false, code: "NO_ACTIVE_SESSION" };
    const state = this.#state(id);
    if (state?.panelOpen) return { ok: true, state: this.state, sessionId: id, generation: this.#generation(id) };
    if (state?.preferredSurface === SURFACE_READER) {
      const snapshot = copySnapshot(state.readerSnapshot) ?? emptySnapshot();
      this.#patch(id, { panelOpen: true, readerSnapshot: snapshot });
      this.#setFoundryVisible(id, false);
      this.#showReaderSnapshot(id, snapshot);
      this.#touch(id, "panel-open");
      this.#emitStatus(id);
      this.layout();
      return { ok: true, state: this.state, sessionId: id, generation: this.#generation(id) };
    }
    return this.showFoundry();
  }

  closePanel() {
    const id = this.#requireActive();
    if (!id) return { ok: false, code: "NO_ACTIVE_SESSION" };
    const state = this.#state(id);
    if (!state) return { ok: false, code: "NO_PANEL_STATE" };
    this.#captureScroll(id);
    if (this.#readerViewUsable()) this.#setViewVisible(this.readerView, false);
    this.#setFoundryVisible(id, false);
    this.#patch(id, { panelOpen: false });
    this.#touch(id, "panel-close");
    this.#emitStatus(id);
    this.#emitLayoutClosed(id);
    this.manager?.requestReclaim?.({ reason: "panel-close" });
    return { ok: true, state: this.state, sessionId: id, generation: this.#generation(id) };
  }

  switchSurface(target) {
    const id = this.#requireActive();
    if (!id) return { ok: false, code: "NO_ACTIVE_SESSION" };
    if (target !== SURFACE_FOUNDRY && target !== SURFACE_READER) {
      return { ok: false, error: `unknown surface: ${target}` };
    }
    const state = this.#state(id);
    if (state?.panelOpen && state.preferredSurface === target) {
      return { ok: true, state: this.state, sessionId: id, generation: this.#generation(id) };
    }
    if (target === SURFACE_FOUNDRY) {
      if (!this.#hasFoundry(id)) {
        const fallbackUrl = this.#fallbackUrl(id);
        if (!fallbackUrl) {
          return { ok: false, empty: "foundry", state: this.state, sessionId: id, generation: this.#generation(id) };
        }
        // The previous Foundry space was reclaimed while the reader stayed
        // preferred: lazily rebuild it from this session's last URL.
        return this.#rebuildFoundryFromSurface(id, fallbackUrl);
      }
      this.#patch(id, { panelOpen: true, preferredSurface: SURFACE_FOUNDRY });
      if (this.#readerViewUsable()) this.#setViewVisible(this.readerView, false);
      this.#setFoundryVisible(id, true);
      this.#touch(id, "panel-switch");
      this.#emitStatus(id);
      this.layout();
      return { ok: true, state: this.state, sessionId: id, generation: this.#generation(id) };
    }
    const snapshot = copySnapshot(state?.readerSnapshot) ?? emptySnapshot();
    this.#patch(id, { panelOpen: true, preferredSurface: SURFACE_READER, readerSnapshot: snapshot });
    this.#setFoundryVisible(id, false);
    this.#showReaderSnapshot(id, snapshot);
    this.#touch(id, "panel-switch");
    this.#emitStatus(id);
    this.layout();
    return { ok: true, state: this.state, sessionId: id, generation: this.#generation(id) };
  }

  async reloadSurface() {
    const id = this.#requireActive();
    if (!id) return { ok: false, code: "NO_ACTIVE_SESSION" };
    const state = this.#state(id);
    if (!state?.panelOpen) return { ok: true, state: this.state, sessionId: id, generation: this.#generation(id) };
    if (state.preferredSurface === SURFACE_READER) {
      const snapshot = copySnapshot(state.readerSnapshot);
      if (!snapshot?.rawPath) return { ok: true, state: this.state, sessionId: id, generation: this.#generation(id) };
      let payload;
      try {
        payload = snapshot.absolute && snapshot.baseDir
          ? await this.hooks.rereadNote(id, snapshot.absolute, snapshot.baseDir)
          : await this.hooks.readNote(id, snapshot.rawPath);
      } catch (error) {
        payload = { error: "missing", detail: error?.message ?? String(error) };
      }
      payload = payload && typeof payload === "object" ? payload : { error: "missing" };
      const next = {
        rawPath: snapshot.rawPath,
        absolute: !payload.error && typeof payload.absolute === "string" ? payload.absolute : snapshot.absolute,
        baseDir: !payload.error && typeof payload.baseDir === "string" ? payload.baseDir : snapshot.baseDir,
        payload: { ...payload },
        scrollTop: snapshot.scrollTop,
      };
      this.#patch(id, { readerSnapshot: next });
      this.#showReaderSnapshot(id, next);
      this.#emitStatus(id);
      this.layout();
      return { ok: true, state: this.state, sessionId: id, generation: this.#generation(id) };
    }
    if (this.hooks.reloadFoundry) return this.hooks.reloadFoundry(id);
    return { ok: true, state: this.state, sessionId: id, generation: this.#generation(id) };
  }

  // ---------- layout / pointer / reader channels ----------

  layout() {
    const id = this.activeSessionId;
    if (!id) return;
    const state = this.#state(id);
    if (!state?.panelOpen) return;
    const window = this.hooks.getWindow?.();
    if (!window || window.isDestroyed?.()) return;
    const computed = this.hooks.computeLayout?.();
    if (!computed?.bounds) return;
    const views = [this.#getFoundryView(id), this.readerView];
    for (const view of views) {
      if (!viewUsable(view)) continue;
      try { view.setBounds(computed.bounds); } catch { /* view destroying */ }
    }
    this.hooks.emit?.({
      type: "panel_layout",
      sessionId: id,
      generation: this.#generation(id),
      open: true,
      chatWidth: computed.chatWidth,
      gutter: computed.gutter,
    });
  }

  setPointerPassthrough(ignore) {
    const view = this.activeView();
    if (!viewUsable(view)) return;
    try { view.webContents.setIgnoreMouseEvents(ignore); } catch { /* view gone */ }
  }

  setTheme(theme) {
    this.theme = theme === "dark" ? "dark" : "light";
    this.#sendToReader(READER_THEME_CHANNEL, this.theme);
  }

  setLocale(locale) {
    if (locale !== "zh-CN" && locale !== "en-US") return;
    this.locale = locale;
    this.#sendToReader(READER_LOCALE_CHANNEL, this.locale);
  }

  /** Page finished loading/reloading: push cached snapshot, never re-read. */
  onReaderReady() {
    if (this.theme) this.#sendToReader(READER_THEME_CHANNEL, this.theme);
    if (this.locale) this.#sendToReader(READER_LOCALE_CHANNEL, this.locale);
    const id = this.readerSessionId ?? this.activeSessionId;
    if (!id) return;
    const state = this.#state(id);
    const snapshot = copySnapshot(state?.readerSnapshot) ?? emptySnapshot();
    if (state?.preferredSurface === SURFACE_READER && state.panelOpen && this.activeSessionId === id) {
      this.#showReaderView();
    }
    this.#applySnapshotToReader(this.readerView, snapshot);
  }

  // ---------- events / topbar guard ----------

  snapshotFor(sessionId) {
    const id = String(sessionId ?? "");
    const state = this.#state(id);
    const panelOpen = Boolean(state?.panelOpen);
    const preferredSurface = state?.preferredSurface === SURFACE_READER ? SURFACE_READER : SURFACE_FOUNDRY;
    const surface = panelOpen ? preferredSurface : null;
    const pendingPermissionRequests = this.#pendingPermissions(id);
    const pendingDisplayRequests = this.#pendingDisplayRequests(id);
    return {
      sessionId: id,
      generation: this.#generation(id),
      panelOpen,
      preferredSurface,
      surface,
      readerSnapshot: copySnapshot(state?.readerSnapshot),
      lastUrl: state?.lastUrl ?? null,
      pendingPermissionRequests,
      pendingDisplayRequests,
      state: !panelOpen ? STATE.CLOSED
        : preferredSurface === SURFACE_READER
          ? (this.#hasFoundry(id) ? STATE.READER_F : STATE.READER_C)
          : STATE.FOUNDRY,
    };
  }

  /**
   * Pure-HTML topbar actions must carry the sessionId/generation they saw.
   * @param {{action?: string, target?: string|null, sessionId?: string|null, generation?: number|null}} [options]
   */
  topbarAction({ action, target = null, sessionId = null, generation = null } = {}) {
    const id = this.activeSessionId;
    if (!id) return Promise.resolve({ ok: false, code: "NO_ACTIVE_SESSION" });
    if (sessionId != null && String(sessionId) !== id) {
      return Promise.resolve({ ok: false, code: "SESSION_MISMATCH", sessionId: id, generation: this.#generation(id) });
    }
    if (generation != null && Number(generation) !== this.#generation(id)) {
      return Promise.resolve({ ok: false, code: "STALE_GENERATION", sessionId: id, generation: this.#generation(id) });
    }
    if (action === "open") return this.openPanel();
    if (action === "close") return Promise.resolve(this.closePanel());
    if (action === "reload") return this.reloadSurface();
    if (action === "switch") return Promise.resolve(this.switchSurface(target));
    return Promise.resolve({ ok: false, error: `unknown panel action: ${action}` });
  }

  /** View pointer callbacks capture sessionId + generation; stale ones drop. */
  emitForSession(sessionId, generation, event) {
    const id = this.activeSessionId;
    if (!id || !sessionId || String(sessionId) !== id) return false;
    if (Number(generation) !== this.#generation(id)) return false;
    try {
      this.hooks.emit?.({ ...event, sessionId: id, generation: this.#generation(id) });
    } catch {
      return false;
    }
    return true;
  }

  notePointer(sessionId, generation) {
    return this.emitForSession(sessionId, generation, { type: "panel_pointer" });
  }

  noteActivePointer() {
    const id = this.activeSessionId;
    if (!id) return false;
    return this.notePointer(id, this.#generation(id));
  }

  handleSessionDeleted(sessionId) {
    const id = String(sessionId ?? "");
    if (!id) return;
    if (this.readerSessionId === id) this.readerSessionId = null;
    if (this.activeSessionId === id) {
      this.activeSessionId = null;
      if (this.#readerViewUsable()) this.#setViewVisible(this.readerView, false);
    }
  }

  dispose() {
    const id = this.activeSessionId;
    if (id) this.#setFoundryVisible(id, false);
    if (this.readerView) {
      const view = this.readerView;
      this.readerView = null;
      this.readerSessionId = null;
      try { this.hooks.destroyReaderView?.(view); } catch { /* best effort */ }
    }
    this.activeSessionId = null;
    this.theme = null;
    this.locale = null;
  }

  // ---------- internals ----------

  #requireActive() {
    return this.activeSessionId;
  }

  #state(sessionId) {
    if (!sessionId) return null;
    if (typeof this.hooks.getPanelState === "function") return this.hooks.getPanelState(sessionId);
    return this.manager?.panelState?.(sessionId) ?? null;
  }

  #patch(sessionId, patch) {
    if (typeof this.hooks.updatePanelState === "function") return this.hooks.updatePanelState(sessionId, patch);
    return this.manager?.updatePanelState?.(sessionId, patch) ?? null;
  }

  #generation(sessionId) {
    if (!sessionId) return 0;
    if (typeof this.hooks.getGeneration === "function") return this.hooks.getGeneration(sessionId);
    if (this.manager?.generationFor) return this.manager.generationFor(sessionId);
    return 0;
  }

  #hasFoundry(sessionId) {
    if (typeof this.hooks.hasFoundry === "function") return Boolean(this.hooks.hasFoundry(sessionId));
    if (this.manager?.hasContext) return Boolean(this.manager.hasContext(sessionId));
    return Boolean(this.#getFoundryView(sessionId));
  }

  #getFoundryView(sessionId) {
    if (!sessionId) return null;
    if (typeof this.hooks.getFoundryView === "function") return this.hooks.getFoundryView(sessionId) ?? null;
    return this.manager?.getViewForSession?.(sessionId) ?? null;
  }

  #setFoundryVisible(sessionId, visible) {
    if (!sessionId) return;
    if (typeof this.hooks.setFoundryVisible === "function") {
      this.hooks.setFoundryVisible(sessionId, visible);
      return;
    }
    this.manager?.setFoundryVisible?.(sessionId, visible);
  }

  #fallbackUrl(sessionId) {
    if (typeof this.hooks.resolveFallbackUrl === "function") return this.hooks.resolveFallbackUrl(sessionId);
    return this.manager?.lastUrlFor?.(sessionId) ?? null;
  }

  #touch(sessionId, reason) {
    if (typeof this.hooks.touch === "function") this.hooks.touch(sessionId, reason);
    else this.manager?.touch?.(sessionId, reason);
  }

  #pendingPermissions(sessionId) {
    if (typeof this.hooks.getPendingPermissions === "function") return this.hooks.getPendingPermissions(sessionId);
    return this.manager?.snapshot?.(sessionId)?.pendingPermissionRequests ?? [];
  }

  #pendingDisplayRequests(sessionId) {
    if (typeof this.hooks.getPendingDisplayRequests === "function") return this.hooks.getPendingDisplayRequests(sessionId);
    return this.manager?.snapshot?.(sessionId)?.pendingDisplayRequests ?? [];
  }

  /** @param {{restore?: boolean}} [_options] */
  async #projectActive(_options = {}) {
    const id = this.activeSessionId;
    if (!id) return { ok: true };
    const state = this.#state(id);
    if (!state?.panelOpen) {
      this.#setFoundryVisible(id, false);
      this.#hideReader();
      this.#emitStatus(id);
      this.#emitLayoutClosed(id);
      return { ok: true };
    }
    if (state.preferredSurface === SURFACE_READER) {
      this.#setFoundryVisible(id, false);
      const snapshot = copySnapshot(state.readerSnapshot) ?? emptySnapshot();
      if (!state.readerSnapshot) this.#patch(id, { readerSnapshot: snapshot });
      this.#showReaderSnapshot(id, snapshot);
    } else {
      this.#hideReader();
      const result = this.hooks.showFoundry
        ? await this.hooks.showFoundry(id, { fallbackUrl: this.#fallbackUrl(id), restore: true })
        : { ok: true };
      if (result?.ok === false) {
        return this.#presentFoundryFailure(id, result, { closeWhenNoContext: true });
      }
      this.#setFoundryVisible(id, true);
    }
    this.#emitStatus(id);
    this.layout();
    return { ok: true };
  }

  #presentFoundryFailure(id, result, { closeWhenNoContext = true } = {}) {
    if (this.#hasFoundry(id)) {
      // The context/error page still exists: keep the unavailable page visible
      // so the open state and projection stay consistent.
      this.#patch(id, { panelOpen: true, preferredSurface: SURFACE_FOUNDRY });
      if (this.#readerViewUsable()) this.#setViewVisible(this.readerView, false);
      this.#setFoundryVisible(id, true);
      this.#emitStatus(id);
      this.layout();
      return result;
    }
    this.#setFoundryVisible(id, false);
    if (closeWhenNoContext) {
      this.#patch(id, { panelOpen: false });
      this.#emitStatus(id);
      this.#emitLayoutClosed(id);
    } else {
      this.#emitStatus(id);
    }
    return result;
  }

  async #rebuildFoundryFromSurface(id, fallbackUrl) {
    const result = this.hooks.showFoundry
      ? await this.hooks.showFoundry(id, { fallbackUrl, restore: true })
      : { ok: true };
    if (result?.ok === false) {
      const failure = this.#presentFoundryFailure(id, result, { closeWhenNoContext: false });
      return {
        ...failure,
        state: this.state,
        sessionId: id,
        generation: this.#generation(id),
      };
    }
    this.#patch(id, { panelOpen: true, preferredSurface: SURFACE_FOUNDRY });
    if (this.#readerViewUsable()) this.#setViewVisible(this.readerView, false);
    this.#setFoundryVisible(id, true);
    this.#touch(id, "panel-switch");
    this.#emitStatus(id);
    this.layout();
    return {
      ok: true,
      state: this.state,
      sessionId: id,
      generation: this.#generation(id),
    };
  }

  #activeHideFor(sessionId) {
    if (!sessionId) return;
    this.#captureScroll(sessionId);
    if (this.#readerViewUsable() && this.readerSessionId === sessionId) {
      this.#setViewVisible(this.readerView, false);
    }
  }

  #captureScroll(sessionId) {
    if (!sessionId || !this.#readerViewUsable()) return;
    if (this.readerSessionId && this.readerSessionId !== sessionId) return;
    if (!this.readerSessionId && this.activeSessionId !== sessionId) return;
    const state = this.#state(sessionId);
    const snapshot = state?.readerSnapshot;
    if (!snapshot) return;
    let top = null;
    try {
      top = this.hooks.getReaderScrollTop?.(this.readerView, sessionId);
    } catch {
      top = null;
    }
    if (!Number.isFinite(top) || top < 0) return;
    this.#patch(sessionId, {
      readerSnapshot: {
        ...copySnapshot(snapshot),
        scrollTop: top,
      },
    });
  }

  #showReaderSnapshot(sessionId, snapshot) {
    const view = this.#ensureReaderView(sessionId);
    if (!view) return;
    this.readerSessionId = sessionId;
    this.#showReaderView();
    if (this.theme) this.#sendToReader(READER_THEME_CHANNEL, this.theme);
    if (this.locale) this.#sendToReader(READER_LOCALE_CHANNEL, this.locale);
    this.#applySnapshotToReader(view, snapshot);
  }

  #applySnapshotToReader(view, snapshot) {
    if (!viewUsable(view)) return;
    const complete = copySnapshot(snapshot) ?? emptySnapshot();
    const payload = complete.payload && typeof complete.payload === "object"
      ? complete.payload
      : (complete.rawPath ? {} : { empty: true });
    const pagePayload = {
      ...payload,
      path: complete.rawPath,
      scrollTop: complete.scrollTop,
    };
    try {
      if (typeof this.hooks.applyReaderSnapshot === "function") {
        this.hooks.applyReaderSnapshot(view, complete, pagePayload);
        return;
      }
      view.webContents.send(READER_CONTENT_CHANNEL, pagePayload);
    } catch {
      /* view destroying */
    }
  }

  #ensureReaderView(sessionId) {
    if (this.readerView && !viewUsable(this.readerView)) {
      const stale = this.readerView;
      this.readerView = null;
      this.readerSessionId = null;
      try { this.hooks.destroyReaderView?.(stale); } catch { /* best effort */ }
    }
    if (!this.readerView) {
      this.readerView = this.hooks.createReaderView?.({ sessionId }) ?? null;
    }
    return this.readerView;
  }

  #readerViewUsable() {
    return viewUsable(this.readerView);
  }

  #showReaderView() {
    if (!this.#readerViewUsable()) return;
    this.#setViewVisible(this.readerView, true);
  }

  #hideReader() {
    if (!this.#readerViewUsable()) return;
    this.#setViewVisible(this.readerView, false);
  }

  #setViewVisible(view, visible) {
    try { view.setVisible(visible); } catch { /* view destroying */ }
  }

  #sendToReader(channel, payload) {
    if (!this.#readerViewUsable()) return;
    try { this.readerView.webContents.send(channel, payload); } catch { /* view destroying */ }
  }

  #emitStatus(sessionId) {
    if (!sessionId) return;
    const snapshot = this.snapshotFor(sessionId);
    this.hooks.emit?.({
      type: "panel_status",
      sessionId,
      generation: snapshot.generation,
      open: snapshot.panelOpen,
      surface: snapshot.surface,
      preferredSurface: snapshot.preferredSurface,
      pendingPermissionRequests: snapshot.pendingPermissionRequests,
      pendingDisplayRequests: snapshot.pendingDisplayRequests,
    });
  }

  #emitLayoutClosed(sessionId) {
    if (!sessionId) return;
    this.hooks.emit?.({
      type: "panel_layout",
      sessionId,
      generation: this.#generation(sessionId),
      open: false,
    });
  }
}

export { emptySnapshot as EMPTY_READER_SNAPSHOT };
