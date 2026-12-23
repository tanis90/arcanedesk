// Single owner of NORMAL / PET_COLLAPSED / PET_EXPANDED.
// Pure orchestration: all Electron/window/Chrome work goes through injected hooks
// so the state machine, blur rules, notifications and crash bounds are testable.

import {
  PET_BUBBLE_SIZE,
  PET_ICON_SIZE,
  anchorFromPosition,
  beginDrag,
  clampToWorkArea,
  computeBubbleBounds,
  displayForPoint,
  dragPosition,
  resolvePetPosition,
  workAreaForPoint,
  workAreaOf,
} from "./pet-position.js";

export const PET_STATE = Object.freeze({
  NORMAL: "NORMAL",
  PET_COLLAPSED: "PET_COLLAPSED",
  PET_EXPANDED: "PET_EXPANDED",
});
export const PET_ONBOARDING_VERSION = 1;
export const PET_BLUR_DELAY_MS = 200;

export const PET_IPC_CHANNELS = Object.freeze({
  snapshot: "pet:snapshot",
  prompt: "pet:prompt",
  abort: "pet:abort",
  respond: "pet:respond",
  queuedInput: "pet:queued-input",
  pickImages: "pet:pick-images",
  switchSession: "pet:switch-session",
  activateNotification: "pet:activate-notification",
  dismissNotification: "pet:dismiss-notification",
  retry: "pet:retry",
  setExpanded: "pet:set-expanded",
  exit: "pet:exit",
  openFullChat: "pet:open-full-chat",
  moveBy: "pet:move-by",
  setPosition: "pet:set-position",
  dragStart: "pet:drag-start",
  dragMove: "pet:drag-move",
  dragEnd: "pet:drag-end",
  dragCancel: "pet:drag-cancel",
  setPinned: "pet:set-pinned",
  setMenuState: "pet:set-menu-state",
  setComposerState: "pet:set-composer-state",
  setDnd: "pet:set-dnd",
  showMenu: "pet:show-menu",
  ackOnboarding: "pet:onboarding-ack",
  navigationDone: "pet:navigation-done",
  event: "arcane:pet-event",
});

const fail = (code, error, extra = {}) => ({ ok: false, code, ...(error ? { error } : {}), ...extra });

export function isPetToggleShortcut(input, { platform = process.platform } = {}) {
  if (!input || input.type !== "keyDown" || input.isAutoRepeat) return false;
  if (String(input.key ?? "").toLowerCase() !== "d") return false;
  if (!input.shift || input.alt) return false;
  return platform === "darwin" ? Boolean(input.meta) : Boolean(input.control);
}

/** Trust check for every Pet IPC: sender must be one of the Pet webContents and its main frame. */
export function isTrustedPetIpc(event, allowedContents) {
  const list = (typeof allowedContents === "function" ? allowedContents() : allowedContents);
  const contents = Array.isArray(list) ? list : [list];
  const allowed = contents.filter(Boolean);
  if (!event?.sender || !allowed.length) return false;
  if (!allowed.some((contentsItem) => contentsItem === event.sender)) return false;
  const frameTreeNodeId = event.senderFrame?.frameTreeNodeId;
  const mainFrameId = event.sender.mainFrame?.frameTreeNodeId;
  return frameTreeNodeId != null && mainFrameId != null && frameTreeNodeId === mainFrameId;
}

function sanitizeNotice(notice) {
  if (!notice || typeof notice !== "object") return null;
  const out = {
    sessionId: notice.sessionId ?? null,
    key: notice.key ?? null,
    kind: notice.kind ?? null,
  };
  if (notice.taskId != null) out.taskId = notice.taskId;
  if (notice.attentionId != null) out.attentionId = notice.attentionId;
  if (notice.approvalId != null) out.approvalId = notice.approvalId;
  if (typeof notice.replyKey === "string") out.replyKey = notice.replyKey;
  if (typeof notice.name === "string") out.name = notice.name;
  if (notice.target && typeof notice.target === "object") {
    const target = {};
    for (const field of [
      "sessionId", "taskId", "key", "kind", "replyKey", "attentionId",
      "approvalId", "messageId", "toolCallId", "targetId", "notificationId",
    ]) {
      if (notice.target[field] !== undefined) target[field] = notice.target[field];
    }
    out.target = target;
  }
  return out;
}

/**
 * Normalize an openFullChat payload into the full notice + target anchor
 * consumed by main's locateInMainChat (attention / message / tool / task anchors).
 */
function buildLocateNotice(sessionId, payload) {
  const raw = payload && typeof payload === "object" ? payload : {};
  const nested = raw.notice && typeof raw.notice === "object" ? raw.notice : null;
  const source = nested ? { ...nested, ...raw, target: raw.target ?? nested.target } : raw;
  const notice = { sessionId: source.sessionId ?? sessionId ?? null };
  for (const field of [
    "reason", "targetId", "taskId", "messageId", "toolCallId", "attentionId",
    "approvalId", "replyKey", "notificationId", "key", "kind",
  ]) {
    if (source[field] !== undefined && source[field] !== null && source[field] !== "") {
      notice[field] = source[field];
    }
  }
  const target = source.target && typeof source.target === "object" ? { ...source.target } : {};
  if (notice.attentionId != null && target.attentionId == null) target.attentionId = notice.attentionId;
  if (notice.replyKey != null && target.replyKey == null) target.replyKey = notice.replyKey;
  if (notice.messageId != null && target.messageId == null) target.messageId = notice.messageId;
  if (notice.toolCallId != null && target.toolCallId == null) target.toolCallId = notice.toolCallId;
  if (notice.targetId != null && target.targetId == null) target.targetId = notice.targetId;
  if (notice.taskId != null && target.taskId == null) target.taskId = notice.taskId;
  if (notice.sessionId != null && target.sessionId == null) target.sessionId = notice.sessionId;
  if (notice.notificationId != null && target.notificationId == null) target.notificationId = notice.notificationId;
  if (notice.key != null && target.key == null) target.key = notice.key;
  if (notice.kind != null && target.kind == null) target.kind = notice.kind;
  notice.target = target;
  return { notice, target };
}

export class PetModeController {
  /** @type {string} */
  state = PET_STATE.NORMAL;

  /**
   * @param {{
   *   uiStore: any,
   *   petWindow: any,
   *   projector?: any,
   *   hooks?: Record<string, any>,
   *   onboardingVersion?: number,
   *   blurDelayMs?: number,
   *   crashLimit?: { maxAttempts?: number, windowMs?: number },
   *   notificationNavMs?: number,
   *   setTimeout?: (fn: () => void, ms: number) => any,
   *   clearTimeout?: (timer: any) => void,
   *   now?: () => number,
   *   log?: (...args: any[]) => void,
   * }} options
   */
  constructor(options) {
    if (!options?.uiStore) throw new TypeError("uiStore is required");
    if (!options?.petWindow) throw new TypeError("petWindow is required");
    this.uiStore = options.uiStore;
    this.petWindow = options.petWindow;
    this.projector = options.projector ?? {};
    this.hooks = options.hooks ?? {};
    this.onboardingVersion = Number.isInteger(options.onboardingVersion)
      ? options.onboardingVersion
      : PET_ONBOARDING_VERSION;
    this.blurDelayMs = Number.isFinite(options.blurDelayMs) ? options.blurDelayMs : PET_BLUR_DELAY_MS;
    this.notificationNavMs = Number.isFinite(options.notificationNavMs) ? options.notificationNavMs : 1500;
    this.crashLimit = {
      maxAttempts: options.crashLimit?.maxAttempts ?? 2,
      windowMs: options.crashLimit?.windowMs ?? 60_000,
    };
    this.setTimeout = options.setTimeout ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeout = options.clearTimeout ?? ((timer) => clearTimeout(timer));
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? (() => {});

    this.state = PET_STATE.NORMAL;
    this.binding = null; // { sessionId, mode, generation }
    this.savedScene = null;
    this.anchor = null;
    this.lastPosition = null;
    this.bubbleBounds = null;
    this.blurTimer = null;
    this.notificationTimer = null;
    this.drag = null;
    this.dragStartPosition = null;
    this.crashAttempts = [];
    this.displayCleanup = null;
    this.queue = Promise.resolve();

    this.pinned = false;
    this.menuOpen = false;
    this.restoring = false;
    this.notificationNav = false;
    this.fileDialogOpen = false;
    this.hasDraft = false;
    this.hasAttachments = false;
    this.dnd = false;
    this.trayHintShown = false;
    this.attentionIds = new Set();
    this.approvalIds = new Set();
    this.taskState = "idle";
  }

  get mode() { return this.state; }
  get sessionId() { return this.binding?.sessionId ?? null; }
  get isActive() { return this.state !== PET_STATE.NORMAL; }

  #run(fn) {
    const operation = this.queue.then(fn, fn);
    this.queue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  #displays() {
    const fromHook = this.hooks.getDisplays?.();
    if (Array.isArray(fromHook)) return fromHook;
    return this.petWindow.getDisplays?.() ?? [];
  }

  #contentRect() {
    return this.hooks.getFoundryContentRect?.() ?? null;
  }

  #bindingContext() {
    return this.binding ? { ...this.binding } : null;
  }

  getCommandContext() {
    return this.binding ? { ...this.binding } : null;
  }

  getUiSnapshot() {
    const storage = this.uiStore.snapshot?.() ?? {};
    return {
      state: this.state,
      mode: this.state,
      expanded: this.state === PET_STATE.PET_EXPANDED,
      sessionId: this.sessionId,
      pinned: this.pinned,
      dnd: this.dnd,
      dragging: Boolean(this.drag),
      onboardingRequired: this.#onboardingRequired(),
      onboardingVersion: this.onboardingVersion,
      storageError: Boolean(storage.storageError),
      taskState: this.taskState,
    };
  }

  snapshot() {
    const storage = this.uiStore.snapshot?.() ?? {};
    return {
      ...this.getUiSnapshot(),
      session: this.binding ? { ...this.binding } : null,
      storageError: Boolean(storage.storageError),
    };
  }

  #onboardingRequired() {
    const seen = this.uiStore.getOnboardingVersion?.() ?? 0;
    return !Number.isInteger(seen) || seen < this.onboardingVersion;
  }

  #emitState(reason = null) {
    const base = {
      sessionId: this.sessionId,
      state: this.state,
      mode: this.state,
      expanded: this.state === PET_STATE.PET_EXPANDED,
      pinned: this.pinned,
      dnd: this.dnd,
      onboardingRequired: this.#onboardingRequired(),
      onboardingVersion: this.onboardingVersion,
      dragging: Boolean(this.drag),
      taskState: this.taskState,
      ...(reason ? { reason } : {}),
    };
    try { this.hooks.emitToMain?.({ ...base, type: "pet_mode" }); }
    catch (error) { this.log("[pet] emitToMain failed:", error?.message ?? error); }
    try { this.hooks.emitToPet?.({ ...base, type: "pet_state" }); }
    catch (error) { this.log("[pet] emitToPet failed:", error?.message ?? error); }
    try { this.hooks.onStateChanged?.({ ...base }); }
    catch (error) { this.log("[pet] onStateChanged failed:", error?.message ?? error); }
  }

  #emitPet(event) {
    const payload = { sessionId: this.sessionId, ...event };
    try { this.hooks.emitToPet?.(payload); }
    catch (error) { this.log("[pet] emitToPet failed:", error?.message ?? error); }
  }

  async #pushSnapshot(reason = "ready") {
    if (!this.binding) return null;
    const sessionId = this.binding.sessionId;
    try {
      const snapshot = await this.hooks.loadPetSnapshot?.(sessionId, { reason });
      if (snapshot) this.observeSnapshot(snapshot);
      this.#emitPet({
        type: "pet_snapshot",
        sessionId,
        snapshot: snapshot ?? null,
        pet: this.getUiSnapshot(),
      });
      if (this.#onboardingRequired()) {
        this.#emitPet({
          type: "pet_onboarding",
          sessionId,
          version: this.onboardingVersion,
        });
      }
      return snapshot ?? null;
    } catch (error) {
      this.#emitPet({
        type: "pet_error",
        sessionId,
        code: "SNAPSHOT_FAILED",
        error: error?.message ?? String(error),
      });
      return null;
    }
  }

  /** Update cached task/attention flags from an authoritative snapshot or live event. */
  observeSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== "object") return;
    if (typeof snapshot.busy === "boolean" && !snapshot.task) {
      this.taskState = snapshot.busy ? "running" : "idle";
    }
    if (snapshot.task && typeof snapshot.task.state === "string") {
      this.taskState = snapshot.task.state;
      if (!["running", "queued", "waiting_user", "stopping"].includes(this.taskState)) {
        this.attentionIds.clear();
      }
    }
    if (Array.isArray(snapshot.attentions)) {
      this.attentionIds = new Set(snapshot.attentions
        .filter((attention) => attention?.state === "pending" && attention?.id)
        .map((attention) => attention.id));
    }
    const approvals = snapshot.requiresFullChat?.approvals;
    if (Number.isInteger(approvals)) {
      this.approvalIds = new Set(Array.from({ length: approvals }, (_, index) => `snapshot:${index}`));
    }
  }

  observeSessionEvent(event) {
    if (!this.binding || !event || event.sessionId !== this.binding.sessionId) return;
    if (event.type === "task_state" && event.task) {
      this.taskState = event.task.state ?? "idle";
      if (!["running", "queued", "waiting_user", "stopping"].includes(this.taskState)) {
        this.attentionIds.clear();
      }
    } else if (event.type === "attention" && event.attention) {
      if (event.attention.state === "pending") this.attentionIds.add(event.attention.id);
      else this.attentionIds.delete(event.attention.id);
    } else if (event.type === "approval_request" && event.approvalId) {
      this.approvalIds.add(event.approvalId);
    } else if (event.type === "approval_resolved" && event.approvalId) {
      this.approvalIds.delete(event.approvalId);
    }
  }

  #blurSuppressed() {
    if (this.pinned || this.menuOpen || this.restoring || this.notificationNav) return true;
    if (this.hasDraft || this.hasAttachments) return true;
    if (this.fileDialogOpen || this.hooks.isFileDialogOpen?.()) return true;
    if (["running", "queued", "waiting_user", "stopping"].includes(this.taskState)) return true;
    if (this.attentionIds.size > 0 || this.approvalIds.size > 0) return true;
    try { return Boolean(this.hooks.isBlurSuppressed?.(this.snapshot())); }
    catch { return false; }
  }

  #onBindingChanged() {
    try { this.hooks.onBindingChanged?.(this.sessionId); }
    catch (error) { this.log("[pet] onBindingChanged failed:", error?.message ?? error); }
  }

  #sessionContextFor(sessionId = null) {
    const current = this.hooks.getSessionContext?.();
    if (!sessionId) return current ?? null;
    if (current?.sessionId === sessionId) return current;
    if (typeof this.hooks.resolveSessionContext === "function") return this.hooks.resolveSessionContext(sessionId);
    return null;
  }

  async #enter({ sessionId = null, source = "toggle" } = {}) {
    if (this.state !== PET_STATE.NORMAL) {
      return { ok: true, already: true, state: this.state, sessionId: this.sessionId };
    }
    let context;
    try { context = await this.#sessionContextFor(sessionId); }
    catch (error) { return fail("SESSION_LOAD_FAILED", error?.message ?? String(error)); }
    if (!context?.sessionId) {
      return fail("NO_ACTIVE_FOUNDRY", "Open the Foundry panel before entering pet mode", { noAutoNavigate: true });
    }
    if (context.deleting || context.retired) {
      return fail("NO_ACTIVE_FOUNDRY", "The current session is not available", { sessionId: context.sessionId });
    }
    if (!context.panelOpen || !context.foundryAvailable) {
      return fail("NO_ACTIVE_FOUNDRY", "Open the Foundry panel before entering pet mode", {
        sessionId: context.sessionId,
        noAutoNavigate: true,
      });
    }

    const windowScene = this.hooks.captureMainWindow?.() ?? {};
    const savedScene = {
      sessionId: context.sessionId,
      mode: context.mode ?? null,
      generation: context.generation ?? null,
      normalBounds: windowScene.normalBounds ?? null,
      maximized: Boolean(windowScene.maximized),
      fullScreen: Boolean(windowScene.fullScreen),
      chatWidthPx: windowScene.chatWidthPx ?? null,
      panelOpen: Boolean(context.panelOpen),
      surface: context.surface ?? "foundry",
    };

    let projection;
    try {
      if (typeof this.projector.enterPet !== "function") {
        return fail("PROJECTION_UNAVAILABLE", "Foundry projection is unavailable");
      }
      projection = await this.projector.enterPet({
        sessionId: context.sessionId,
        mode: context.mode ?? null,
        generation: context.generation ?? null,
        savedScene,
      });
    } catch (error) {
      return fail(error?.code ?? "PROJECTION_FAILED", error?.message ?? String(error));
    }
    if (projection === false || projection?.ok === false) {
      return fail(projection?.code ?? "PROJECTION_FAILED", projection?.error ?? "Unable to project Foundry", {
        sessionId: context.sessionId,
      });
    }

    const contentRect = this.#contentRect();
    if (!contentRect) {
      await this.#rollbackProjection(savedScene);
      return fail("PROJECTION_UNAVAILABLE", "Foundry content area is unavailable");
    }
    const resolved = resolvePetPosition(this.uiStore.getPet?.() ?? null, {
      contentRect,
      displays: this.#displays(),
      size: PET_ICON_SIZE,
    });
    try {
      this.petWindow.create({ position: resolved.position, bubbleBounds: null });
      this.petWindow.showIcon?.({ focus: false });
    } catch (error) {
      await this.#rollbackProjection(savedScene);
      this.petWindow.destroyAll?.();
      return fail("PET_WINDOW_FAILED", error?.message ?? String(error));
    }

    this.state = PET_STATE.PET_COLLAPSED;
    this.binding = {
      sessionId: context.sessionId,
      mode: context.mode ?? null,
      generation: context.generation ?? null,
    };
    this.savedScene = savedScene;
    this.anchor = resolved.anchor;
    this.lastPosition = { ...resolved.position };
    this.pinned = false;
    this.menuOpen = false;
    this.restoring = false;
    this.notificationNav = false;
    this.fileDialogOpen = false;
    this.hasDraft = false;
    this.hasAttachments = false;
    this.trayHintShown = false;
    this.drag = null;
    this.dragStartPosition = null;
    this.crashAttempts = [];
    this.attentionIds = new Set();
    this.approvalIds = new Set();
    this.taskState = context.task?.state ?? "idle";
    try { this.displayCleanup = this.petWindow.attachDisplayListeners?.() ?? null; }
    catch (error) { this.log("[pet] attachDisplayListeners failed:", error?.message ?? error); }

    this.#onBindingChanged();
    this.#emitState(source);
    await this.#pushSnapshot("enter");
    return {
      ok: true,
      state: this.state,
      sessionId: this.binding.sessionId,
      position: { ...resolved.position },
      onboardingRequired: this.#onboardingRequired(),
    };
  }

  async #rollbackProjection(savedScene) {
    try { await this.hooks.restoreMainWindowScene?.(savedScene); }
    catch (error) { this.log("[pet] restoreMainWindowScene rollback failed:", error?.message ?? error); }
    try {
      await this.projector.exitPet?.({
        savedScene,
        sessionId: savedScene?.sessionId ?? null,
        switched: false,
        restoreSessionScene: true,
        restoreSurface: { panelOpen: savedScene?.panelOpen, surface: savedScene?.surface },
      });
    } catch (error) {
      this.log("[pet] projection rollback failed:", error?.message ?? error);
    }
  }

  async #exit({ reason = "explicit", restoreMain = true } = {}) {
    if (this.state === PET_STATE.NORMAL) return { ok: true, noop: true, state: PET_STATE.NORMAL };
    const saved = this.savedScene;
    const bound = this.binding;
    const previousState = this.state;
    this.restoring = true;
    this.#clearBlurTimer();
    this.#clearNotificationTimer();
    this.drag = null;
    this.dragStartPosition = null;
    try { this.displayCleanup?.(); } catch { /* ignore */ }
    this.displayCleanup = null;

    let projection = null;
    try {
      await this.hooks.restoreMainWindowScene?.(saved);
    } catch (error) {
      this.log("[pet] restoreMainWindowScene failed:", error?.message ?? error);
    }
    try {
      const switched = Boolean(saved?.sessionId && bound?.sessionId && saved.sessionId !== bound.sessionId);
      projection = await this.projector.exitPet?.({
        savedScene: saved,
        sessionId: bound?.sessionId ?? saved?.sessionId ?? null,
        switched,
        restoreSessionScene: !switched,
        restoreSurface: switched ? null : { panelOpen: saved?.panelOpen, surface: saved?.surface },
      });
    } catch (error) {
      this.log("[pet] exitPet projector failed:", error?.message ?? error);
    }
    try { this.petWindow.destroyAll?.(); }
    catch (error) { this.log("[pet] petWindow destroy failed:", error?.message ?? error); }

    this.state = PET_STATE.NORMAL;
    this.binding = null;
    this.savedScene = null;
    this.anchor = null;
    this.lastPosition = null;
    this.bubbleBounds = null;
    this.pinned = false;
    this.menuOpen = false;
    this.notificationNav = false;
    this.fileDialogOpen = false;
    this.hasDraft = false;
    this.hasAttachments = false;
    this.attentionIds = new Set();
    this.approvalIds = new Set();
    this.taskState = "idle";
    this.crashAttempts = [];
    this.restoring = false;

    const hiddenOrMinimized = Boolean(this.hooks.isMainWindowHiddenOrMinimized?.());
    if (restoreMain || hiddenOrMinimized) {
      try { this.hooks.restoreMainWindow?.(); }
      catch (error) { this.log("[pet] restoreMainWindow failed:", error?.message ?? error); }
    }
    this.#onBindingChanged();
    const event = {
      sessionId: bound?.sessionId ?? saved?.sessionId ?? null,
      type: "pet_mode",
      mode: PET_STATE.NORMAL,
      state: PET_STATE.NORMAL,
      reason,
      previousState,
      switched: Boolean(bound?.sessionId && saved?.sessionId && bound.sessionId !== saved.sessionId),
      projection,
    };
    try { this.hooks.emitToMain?.(event); }
    catch (error) { this.log("[pet] emitToMain failed:", error?.message ?? error); }
    try { this.hooks.onStateChanged?.(event); }
    catch { /* ignore */ }
    return { ok: true, state: PET_STATE.NORMAL, sessionId: event.sessionId, reason, projection };
  }

  enter(options) { return this.#run(() => this.#enter(options ?? {})); }

  exit(options) { return this.#run(() => this.#exit(options ?? {})); }

  openFullChat(payload = "open-full-chat") {
    const raw = typeof payload === "string" ? { reason: payload } : (payload && typeof payload === "object" ? payload : {});
    const reason = typeof raw.reason === "string" && raw.reason ? raw.reason : "open-full-chat";
    const nestedSessionId = raw.notice && typeof raw.notice === "object" ? raw.notice.sessionId : null;
    const sessionId = typeof raw.sessionId === "string" && raw.sessionId
      ? raw.sessionId
      : (typeof nestedSessionId === "string" && nestedSessionId ? nestedSessionId : null);
    return this.#run(async () => {
      const result = await this.#exit({ reason, restoreMain: true });
      if (result.ok && sessionId) {
        const { notice, target } = buildLocateNotice(sessionId, { ...raw, reason });
        try {
          await this.hooks.locateInMainChat?.(sessionId, notice, {
            caller: "pet",
            fromPet: true,
            reason,
            notice,
            target,
          });
        } catch (error) {
          this.log("[pet] locateInMainChat failed:", error?.message ?? error);
        }
      }
      return result;
    });
  }

  toggle(source = "toggle") {
    return this.#run(() => (this.state === PET_STATE.NORMAL
      ? this.#enter({ source })
      : this.#exit({ reason: source, restoreMain: true })));
  }

  #clearBlurTimer() {
    if (this.blurTimer != null) {
      try { this.clearTimeout(this.blurTimer); } catch { /* ignore */ }
      this.blurTimer = null;
    }
  }

  #clearNotificationTimer() {
    if (this.notificationTimer != null) {
      try { this.clearTimeout(this.notificationTimer); } catch { /* ignore */ }
      this.notificationTimer = null;
    }
  }

  #suppressForNavigation() {
    this.notificationNav = true;
    this.#clearNotificationTimer();
    this.notificationTimer = this.setTimeout(() => {
      this.notificationTimer = null;
      this.notificationNav = false;
    }, this.notificationNavMs);
    if (this.notificationTimer && typeof this.notificationTimer.unref === "function") this.notificationTimer.unref();
  }

  completeNavigation() {
    this.#clearNotificationTimer();
    this.notificationNav = false;
    return { ok: true };
  }

  #repositionBubble() {
    const iconBounds = this.petWindow.getIconBounds?.() ?? (this.lastPosition
      ? { ...this.lastPosition, ...PET_ICON_SIZE }
      : null);
    if (!iconBounds) return null;
    const displays = this.#displays();
    const center = { x: iconBounds.x + iconBounds.width / 2, y: iconBounds.y + iconBounds.height / 2 };
    const workArea = workAreaForPoint(displays, center)
      ?? workAreaForPoint(displays, this.lastPosition ?? iconBounds)
      ?? workAreaOf(displayForPoint(displays, center));
    const bounds = computeBubbleBounds({
      iconBounds,
      bubbleSize: PET_BUBBLE_SIZE,
      workArea: workArea ?? { x: 0, y: 0, width: 1920, height: 1080 },
    });
    if (!bounds) return null;
    this.bubbleBounds = bounds;
    try { this.petWindow.setBubbleBounds?.(bounds); }
    catch (error) { this.log("[pet] setBubbleBounds failed:", error?.message ?? error); }
    return bounds;
  }

  /** @returns {Promise<any>} */
  async #expand() {
    if (this.state === PET_STATE.NORMAL) return fail("NOT_IN_PET", "Pet mode is not active");
    if (this.state === PET_STATE.PET_EXPANDED) return { ok: true, state: this.state };
    const bounds = this.#repositionBubble();
    let shown = false;
    try {
      shown = this.petWindow.showBubble?.({ bounds, focus: true }) !== false;
      if (!shown && typeof this.petWindow.recreate === "function") {
        this.petWindow.recreate("bubble", { bubbleBounds: bounds, visible: false });
        shown = this.petWindow.showBubble?.({ bounds, focus: true }) !== false;
      }
    } catch (error) {
      this.log("[pet] showBubble failed:", error?.message ?? error);
      shown = false;
    }
    if (!shown) return fail("PET_WINDOW_UNAVAILABLE", "Light chat window is unavailable");
    this.state = PET_STATE.PET_EXPANDED;
    this.#emitState("expand");
    await this.#pushSnapshot("expand");
    return { ok: true, state: this.state };
  }

  #collapse() {
    if (this.state !== PET_STATE.PET_EXPANDED) return { ok: true, state: this.state };
    this.#clearBlurTimer();
    this.state = PET_STATE.PET_COLLAPSED;
    try { this.petWindow.hideBubble?.(); }
    catch (error) { this.log("[pet] hideBubble failed:", error?.message ?? error); }
    this.#emitState("collapse");
    return { ok: true, state: this.state };
  }

  setExpanded(expanded) {
    return this.#run(async () => {
      if (this.state === PET_STATE.NORMAL) return fail("NOT_IN_PET", "Pet mode is not active");
      if (expanded) return this.#expand();
      return this.#collapse();
    });
  }

  expandBubble() { return this.setExpanded(true); }
  collapseBubble() { return this.setExpanded(false); }

  handlePetBlur() {
    if (this.state !== PET_STATE.PET_EXPANDED) return;
    this.#clearBlurTimer();
    this.blurTimer = this.setTimeout(() => {
      this.blurTimer = null;
      if (this.state !== PET_STATE.PET_EXPANDED) return;
      if (this.petWindow.anyWindowFocused?.()) return;
      if (this.#blurSuppressed()) return;
      this.#collapse();
    }, this.blurDelayMs);
    if (this.blurTimer && typeof this.blurTimer.unref === "function") this.blurTimer.unref();
  }

  setPinned(value) {
    this.pinned = Boolean(value);
    this.#emitState("pinned");
    return { ok: true, pinned: this.pinned };
  }

  /** Open the OS image picker through a main-process hook while suppressing blur collapse. */
  async pickImages() {
    if (!this.isActive) return fail("NOT_IN_PET", "Pet mode is not active");
    if (typeof this.hooks.pickImages !== "function") {
      return fail("IMAGE_PICKER_UNAVAILABLE", "Image picker is unavailable");
    }
    this.#clearBlurTimer();
    const previous = this.fileDialogOpen;
    this.fileDialogOpen = true;
    try {
      const result = await this.hooks.pickImages({
        window: this.petWindow.getWindow?.("bubble") ?? this.petWindow.getWindow?.("icon") ?? null,
        sessionId: this.sessionId,
      });
      if (!result) return fail("IMAGE_PICKER_UNAVAILABLE", "Image picker is unavailable");
      if (result.ok === false) {
        return fail(result.code ?? "IMAGE_PICKER_FAILED", result.error ?? "Image picker failed");
      }
      if (result.cancelled) return { ok: true, cancelled: true, images: [] };
      const images = Array.isArray(result.images)
        ? result.images
          .map((image) => ({
            data: typeof image?.data === "string" ? image.data : "",
            mimeType: typeof image?.mimeType === "string" ? image.mimeType : "",
          }))
          .filter((image) => image.data && image.mimeType)
        : [];
      return { ok: true, images };
    } catch (error) {
      return fail(error?.code ?? "IMAGE_PICKER_FAILED", error?.message ?? String(error));
    } finally {
      this.fileDialogOpen = previous;
    }
  }

  setMenuState(value) {
    if (typeof value === "boolean") {
      this.menuOpen = value;
    } else if (value && typeof value === "object") {
      if (typeof value.menuOpen === "boolean") this.menuOpen = value.menuOpen;
      if (typeof value.restoring === "boolean") this.restoring = value.restoring;
      if (typeof value.notificationNav === "boolean") this.notificationNav = value.notificationNav;
      if (typeof value.fileDialog === "boolean") this.fileDialogOpen = value.fileDialog;
      if (typeof value.fileDialogOpen === "boolean") this.fileDialogOpen = value.fileDialogOpen;
    }
    return {
      ok: true,
      menuOpen: this.menuOpen,
      restoring: this.restoring,
      notificationNav: this.notificationNav,
      fileDialogOpen: this.fileDialogOpen,
    };
  }

  setComposerState(state = {}) {
    if (typeof state.hasDraft === "boolean") this.hasDraft = state.hasDraft;
    if (typeof state.hasAttachments === "boolean") this.hasAttachments = state.hasAttachments;
    return { ok: true, hasDraft: this.hasDraft, hasAttachments: this.hasAttachments };
  }

  setFileDialogOpen(open) {
    this.fileDialogOpen = Boolean(open);
    return { ok: true, fileDialogOpen: this.fileDialogOpen };
  }

  setDnd(value) {
    this.dnd = Boolean(value);
    const event = { sessionId: this.sessionId, type: "pet_dnd", dnd: this.dnd };
    try { this.hooks.emitToMain?.(event); }
    catch { /* ignore */ }
    this.#emitPet(event);
    this.#emitState("dnd");
    return { ok: true, dnd: this.dnd };
  }

  async ackOnboarding() {
    const result = await this.uiStore.setOnboardingVersion?.(this.onboardingVersion);
    this.#emitState("onboarding-ack");
    return result ?? { ok: true };
  }

  showContextMenu() {
    if (!this.isActive) return fail("NOT_IN_PET", "Pet mode is not active");
    this.menuOpen = true;
    const labels = this.hooks.getMenuLabels?.() ?? {};
    const result = this.petWindow.showContextMenu?.({
      dnd: this.dnd,
      labels,
      onAction: (action) => {
        this.menuOpen = false;
        if (action === "expand") void this.exit({ reason: "context-menu" });
        else if (action === "bubble") void this.setExpanded(true);
        else if (action === "dnd") this.setDnd(!this.dnd);
        else if (action === "exit") void this.exit({ reason: "context-menu-exit" });
      },
    });
    if (result === false) {
      this.menuOpen = false;
      return fail("MENU_UNAVAILABLE", "Pet context menu is unavailable");
    }
    return { ok: true };
  }

  // ---------- position / dragging ----------

  #currentPosition() {
    const bounds = this.petWindow.getIconBounds?.();
    if (bounds) return { x: bounds.x, y: bounds.y };
    return this.lastPosition ? { ...this.lastPosition } : null;
  }

  #applyPosition(position, { displayId = null } = {}) {
    const next = { x: Math.round(position.x), y: Math.round(position.y) };
    this.lastPosition = next;
    try { this.petWindow.setIconPosition?.({ ...next, displayId }); }
    catch (error) { this.log("[pet] setIconPosition failed:", error?.message ?? error); }
    if (this.state === PET_STATE.PET_EXPANDED) this.#repositionBubble();
    return this.petWindow.getIconBounds?.() ?? { ...next, ...PET_ICON_SIZE };
  }

  #clampPosition(position) {
    const displays = this.#displays();
    const display = displayForPoint(displays, {
      x: position.x + PET_ICON_SIZE.width / 2,
      y: position.y + PET_ICON_SIZE.height / 2,
    });
    const clamped = clampToWorkArea(position, workAreaOf(display), PET_ICON_SIZE);
    return { ...clamped, displayId: display?.id ?? null };
  }

  moveBy(dx, dy) {
    if (!this.isActive) return fail("NOT_IN_PET", "Pet mode is not active");
    if (typeof dx !== "number" || !Number.isFinite(dx) || typeof dy !== "number" || !Number.isFinite(dy)) {
      return fail("INVALID_REQUEST", "Invalid move delta");
    }
    const current = this.#currentPosition();
    if (!current) return fail("POSITION_UNAVAILABLE", "Pet position is unavailable");
    const clamped = this.#clampPosition({ x: current.x + dx, y: current.y + dy });
    const bounds = this.#applyPosition(clamped, { displayId: clamped.displayId });
    return { ok: true, x: bounds.x, y: bounds.y, displayId: clamped.displayId, nudged: clamped.nudged };
  }

  setPosition(position) {
    if (!this.isActive) return fail("NOT_IN_PET", "Pet mode is not active");
    if (!position || typeof position !== "object" || typeof position.x !== "number" || typeof position.y !== "number"
      || !Number.isFinite(position.x) || !Number.isFinite(position.y)) {
      return fail("INVALID_REQUEST", "Invalid position");
    }
    const clamped = this.#clampPosition({ x: position.x, y: position.y });
    const bounds = this.#applyPosition(clamped, { displayId: clamped.displayId });
    return { ok: true, x: bounds.x, y: bounds.y, displayId: clamped.displayId, nudged: clamped.nudged };
  }

  beginDrag() {
    if (!this.isActive) return fail("NOT_IN_PET", "Pet mode is not active");
    const windowPosition = this.#currentPosition();
    const cursor = this.petWindow.getCursorScreenPoint?.() ?? this.hooks.getCursorScreenPoint?.();
    if (!windowPosition) return fail("POSITION_UNAVAILABLE", "Pet position is unavailable");
    if (!cursor) return fail("CURSOR_UNAVAILABLE", "Cursor position is unavailable");
    const drag = beginDrag({ windowPosition, cursor });
    if (!drag) return fail("INVALID_REQUEST", "Unable to begin drag");
    this.drag = drag;
    this.dragStartPosition = { ...windowPosition };
    this.#emitPet({ type: "pet_dragging", dragging: true });
    return { ok: true, grabOffset: { ...drag.grabOffset }, position: { ...windowPosition }, displayId: this.#clampPosition(windowPosition).displayId };
  }

  dragMove() {
    if (!this.isActive) return fail("NOT_IN_PET", "Pet mode is not active");
    if (!this.drag) return fail("INVALID_DRAG", "No active drag gesture");
    const cursor = this.petWindow.getCursorScreenPoint?.() ?? this.hooks.getCursorScreenPoint?.();
    if (!cursor) return fail("CURSOR_UNAVAILABLE", "Cursor position is unavailable");
    const next = dragPosition(this.drag, cursor, {
      displays: this.#displays(),
      size: PET_ICON_SIZE,
    });
    if (!next) return fail("INVALID_REQUEST", "Unable to compute drag position");
    const bounds = this.#applyPosition(next, { displayId: next.displayId });
    return { ok: true, x: bounds.x, y: bounds.y, displayId: next.displayId, nudged: next.nudged };
  }

  async dragEnd() {
    if (!this.isActive) return fail("NOT_IN_PET", "Pet mode is not active");
    if (!this.drag) return fail("INVALID_DRAG", "No active drag gesture");
    const cursor = this.petWindow.getCursorScreenPoint?.() ?? this.hooks.getCursorScreenPoint?.();
    let finalPosition = this.#currentPosition();
    let displayId = this.#clampPosition(finalPosition).displayId;
    if (cursor) {
      const next = dragPosition(this.drag, cursor, { displays: this.#displays(), size: PET_ICON_SIZE });
      if (next) {
        finalPosition = next;
        displayId = next.displayId;
      }
    }
    if (!finalPosition) return fail("POSITION_UNAVAILABLE", "Pet position is unavailable");
    const clamped = this.#clampPosition(finalPosition);
    const bounds = this.#applyPosition(clamped, { displayId: clamped.displayId });
    const contentRect = this.#contentRect();
    const anchor = anchorFromPosition(
      { x: bounds.x, y: bounds.y },
      { contentRect, displayId: clamped.displayId, size: PET_ICON_SIZE },
    );
    this.anchor = anchor;
    this.drag = null;
    this.dragStartPosition = null;
    this.#emitPet({ type: "pet_dragging", dragging: false });
    let storage = null;
    try { storage = await this.uiStore.setPet(anchor); }
    catch (error) {
      storage = { ok: false, code: "UI_WRITE_FAILED", error: error?.message ?? String(error), storageError: true };
    }
    this.#emitState("drag-end");
    return {
      ok: true,
      position: { x: bounds.x, y: bounds.y },
      anchor,
      displayId: clamped.displayId,
      storage,
    };
  }

  dragCancel() {
    if (!this.isActive) return fail("NOT_IN_PET", "Pet mode is not active");
    if (!this.drag) return { ok: true, cancelled: false, state: this.state };
    const start = this.dragStartPosition;
    this.drag = null;
    this.dragStartPosition = null;
    if (start) this.#applyPosition(start);
    this.#emitPet({ type: "pet_dragging", dragging: false });
    return { ok: true, cancelled: true, position: start ? { ...start } : this.#currentPosition() };
  }

  handleMainWindowGeometryChanged() {
    if (!this.isActive || this.drag) return this.lastPosition ? { ...this.lastPosition } : null;
    const contentRect = this.#contentRect();
    if (!contentRect) return this.lastPosition ? { ...this.lastPosition } : null;
    const displays = this.#displays();
    const saved = this.anchor ?? this.uiStore.getPet?.() ?? null;
    const resolved = resolvePetPosition(saved, { contentRect, displays, size: PET_ICON_SIZE });
    this.anchor = resolved.anchor;
    const bounds = this.#applyPosition(resolved.position, { displayId: resolved.displayId });
    if (resolved.fallback) {
      this.#emitPet({ type: "pet_position_fallback", sessionId: this.sessionId, reason: "content-or-display" });
    }
    return { x: bounds.x, y: bounds.y, displayId: resolved.displayId, fallback: resolved.fallback, nudged: resolved.nudged };
  }

  handleDisplayChange() {
    return this.handleMainWindowGeometryChanged();
  }

  // ---------- notifications / lifecycle ----------

  /** @param {any} context @param {any} [options] @returns {Promise<any>} */
  async #bindToContext(context, options = {}) {
    const { reason = "notification" } = options ?? {};
    if (!this.isActive) return fail("NOT_IN_PET", "Pet mode is not active");
    if (!context?.sessionId) return fail("SESSION_NOT_FOUND", "Session not found");
    if (context.deleting || context.retired) return fail("SESSION_DELETING", "Session is not available");
    const previous = this.binding?.sessionId ?? null;
    if (previous === context.sessionId) {
      this.binding = {
        sessionId: context.sessionId,
        mode: context.mode ?? this.binding.mode,
        generation: context.generation ?? this.binding.generation,
      };
      this.#onBindingChanged();
      return { ok: true, changed: false };
    }
    try {
      const bound = await this.hooks.bindSession?.(context.sessionId, { source: reason });
      if (bound === false || bound?.ok === false) {
        return fail(bound?.code ?? "BIND_FAILED", bound?.error ?? "Unable to bind session");
      }
    } catch (error) {
      return fail(error?.code ?? "BIND_FAILED", error?.message ?? String(error));
    }
    // Binding may activate a host and bump the session generation; refresh before projecting.
    let boundContext = context;
    try {
      const refreshed = await this.#sessionContextFor(context.sessionId);
      if (refreshed?.sessionId) boundContext = refreshed;
    } catch { /* keep the initially resolved context */ }
    let switched;
    try {
      if (typeof this.projector.switchPetSession === "function") {
        switched = await this.projector.switchPetSession({
          fromSessionId: previous,
          sessionId: boundContext.sessionId,
          mode: boundContext.mode ?? null,
          generation: boundContext.generation ?? null,
          savedScene: this.savedScene,
        });
      } else if (typeof this.projector.enterPet === "function") {
        switched = await this.projector.enterPet({
          sessionId: boundContext.sessionId,
          mode: boundContext.mode ?? null,
          generation: boundContext.generation ?? null,
          savedScene: this.savedScene,
          switching: true,
        });
      }
    } catch (error) {
      return fail(error?.code ?? "PROJECTION_FAILED", error?.message ?? String(error));
    }
    if (switched === false || switched?.ok === false) {
      return fail(switched?.code ?? "PROJECTION_FAILED", switched?.error ?? "Unable to switch Foundry projection");
    }
    this.binding = {
      sessionId: boundContext.sessionId,
      mode: boundContext.mode ?? null,
      generation: boundContext.generation ?? null,
    };
    this.taskState = boundContext.task?.state ?? "idle";
    this.attentionIds = new Set();
    this.approvalIds = new Set();
    this.#onBindingChanged();
    this.#emitState(reason);
    await this.#pushSnapshot(reason);
    return { ok: true, changed: true };
  }

  async #activateNotification(notice, { caller = "main" } = {}) {
    if (!notice || typeof notice !== "object" || typeof notice.sessionId !== "string" || !notice.sessionId) {
      return fail("INVALID_NOTICE", "Invalid notification target");
    }
    const safeNotice = sanitizeNotice(notice);
    if (this.state === PET_STATE.NORMAL) {
      if (this.hooks.isMainWindowHiddenOrMinimized?.()) {
        try { this.hooks.restoreMainWindow?.(); }
        catch (error) { this.log("[pet] restoreMainWindow failed:", error?.message ?? error); }
      }
      try { await this.hooks.locateInMainChat?.(notice.sessionId, safeNotice, { caller }); }
      catch (error) { return fail("LOCATE_FAILED", error?.message ?? String(error)); }
      return { ok: true, action: "main", sessionId: notice.sessionId };
    }
    let target;
    try { target = await this.#sessionContextFor(notice.sessionId); }
    catch (error) { return fail("SESSION_LOAD_FAILED", error?.message ?? String(error)); }
    if (!target?.sessionId || target.deleting || target.retired) {
      return fail("SESSION_NOT_FOUND", "Session not found", { sessionId: notice.sessionId });
    }
    const canUsePet = Boolean(target.panelOpen && target.foundryAvailable);
    if (!canUsePet) {
      await this.#exit({ reason: "notification-no-foundry", restoreMain: true });
      try { await this.hooks.locateInMainChat?.(notice.sessionId, safeNotice, { caller, exitedPet: true }); }
      catch (error) { return fail("LOCATE_FAILED", error?.message ?? String(error)); }
      return { ok: true, action: "exited-to-main", sessionId: notice.sessionId };
    }
    const rebound = await this.#bindToContext(target, { reason: "notification" });
    if (!rebound.ok) {
      await this.#exit({ reason: "notification-rebind-failed", restoreMain: true });
      try { await this.hooks.locateInMainChat?.(notice.sessionId, safeNotice, { caller, exitedPet: true }); }
      catch (error) { return fail("LOCATE_FAILED", error?.message ?? String(error)); }
      return { ok: true, action: "exited-to-main", sessionId: notice.sessionId };
    }
    this.#suppressForNavigation();
    const expanded = await this.#expand();
    if (!expanded.ok) {
      // Bubble failed: keep the binding and let the controller surface the error.
      this.#emitPet({ type: "notification_target", sessionId: notice.sessionId, notice: safeNotice });
      return fail(expanded.code ?? "PET_WINDOW_UNAVAILABLE", expanded.error);
    }
    this.#emitPet({ type: "notification_target", sessionId: notice.sessionId, notice: safeNotice });
    try { await this.hooks.onNotificationTarget?.({ notice: safeNotice, caller, action: "pet-bound" }); }
    catch (error) { this.log("[pet] onNotificationTarget failed:", error?.message ?? error); }
    return { ok: true, action: "pet-bound", sessionId: notice.sessionId };
  }

  activateNotification(notice, options) {
    return this.#run(() => this.#activateNotification(notice, options ?? {}));
  }

  /**
   * Drive Pet binding/expansion from the already-validated notification_target
   * route without emitting a second notification_target event.
   */
  handleNotificationTarget(notice, options = {}) {
    return this.#run(() => this.#handleNotificationTargetRoute(notice, options ?? {}));
  }

  async #handleNotificationTargetRoute(notice, options = {}) {
    const { caller = "pet" } = options ?? {};
    const safeNotice = sanitizeNotice(notice);
    if (!safeNotice?.sessionId) return fail("INVALID_NOTICE", "Invalid notification target");
    if (this.state === PET_STATE.NORMAL) {
      if (this.hooks.isMainWindowHiddenOrMinimized?.()) {
        try { this.hooks.restoreMainWindow?.(); }
        catch (error) { this.log("[pet] restoreMainWindow failed:", error?.message ?? error); }
      }
      return { ok: true, action: "main", sessionId: safeNotice.sessionId };
    }
    let target;
    try { target = await this.#sessionContextFor(safeNotice.sessionId); }
    catch (error) { return fail("SESSION_LOAD_FAILED", error?.message ?? String(error)); }
    if (!target?.sessionId || target.deleting || target.retired) {
      return fail("SESSION_NOT_FOUND", "Session not found", { sessionId: safeNotice.sessionId });
    }
    if (!target.panelOpen || !target.foundryAvailable) {
      await this.#exit({ reason: "notification-no-foundry", restoreMain: true });
      return { ok: true, action: "exited-to-main", sessionId: safeNotice.sessionId };
    }
    const rebound = await this.#bindToContext(target, { reason: "notification" });
    if (!rebound.ok) {
      await this.#exit({ reason: "notification-rebind-failed", restoreMain: true });
      return { ok: true, action: "exited-to-main", sessionId: safeNotice.sessionId };
    }
    this.#suppressForNavigation();
    const expanded = await this.#expand();
    if (!expanded.ok) {
      return fail(expanded.code ?? "PET_WINDOW_UNAVAILABLE", expanded.error);
    }
    try { this.petWindow.focusWindow?.("bubble"); }
    catch (error) { this.log("[pet] focusWindow failed:", error?.message ?? error); }
    try { await this.hooks.onNotificationTarget?.({ notice: safeNotice, caller, action: "pet-bound" }); }
    catch (error) { this.log("[pet] onNotificationTarget failed:", error?.message ?? error); }
    return { ok: true, action: "pet-bound", sessionId: safeNotice.sessionId, notice: safeNotice };
  }

  /** User-selected Pet binding switch (session dropdown / notification deep link). */
  switchSession(sessionId) {
    return this.#run(async () => {
      if (this.state === PET_STATE.NORMAL) return fail("NOT_IN_PET", "Pet mode is not active");
      if (typeof sessionId !== "string" || !sessionId) return fail("INVALID_SESSION_ID", "Invalid sessionId");
      if (sessionId === this.binding?.sessionId) return { ok: true, sessionId, state: this.state, changed: false };
      let target;
      try { target = await this.#sessionContextFor(sessionId); }
      catch (error) { return fail("SESSION_LOAD_FAILED", error?.message ?? String(error)); }
      if (!target?.sessionId || target.deleting || target.retired) {
        return fail("SESSION_NOT_FOUND", "Session not found", { sessionId });
      }
      if (!target.panelOpen || !target.foundryAvailable) {
        return fail("NO_ACTIVE_FOUNDRY", "Session has no active Foundry view", { sessionId, noAutoNavigate: true });
      }
      const bound = await this.#bindToContext(target, { reason: "switch-session" });
      if (!bound.ok) return bound;
      return { ok: true, sessionId: this.binding.sessionId, state: this.state, changed: true };
    });
  }

  handleSecondInstance() {
    return this.#run(async () => {
      if (this.state !== PET_STATE.NORMAL) {
        const result = await this.#exit({ reason: "second-instance", restoreMain: true });
        return { ...result, action: "exited-pet" };
      }
      try { this.hooks.restoreMainWindow?.(); }
      catch (error) { return fail("RESTORE_FAILED", error?.message ?? String(error)); }
      return { ok: true, action: "restored-main" };
    });
  }

  handleSessionDeleted(sessionId) {
    return this.#run(async () => {
      if (this.state === PET_STATE.NORMAL) return { ok: true, noop: true };
      if (!sessionId || sessionId !== this.binding?.sessionId) return { ok: true, noop: true };
      let fallback = null;
      try { fallback = await this.hooks.findFallbackSession?.(sessionId); }
      catch (error) { this.log("[pet] findFallbackSession failed:", error?.message ?? error); }
      if (fallback?.sessionId && fallback.panelOpen && fallback.foundryAvailable && !fallback.deleting && !fallback.retired) {
        const rebound = await this.#bindToContext(fallback, { reason: "binding-deleted" });
        if (rebound.ok) return { ok: true, action: "rebound", sessionId: fallback.sessionId };
      }
      const exited = await this.#exit({ reason: "binding-deleted", restoreMain: true });
      try { await this.hooks.onNoFallbackSession?.(); }
      catch (error) { this.log("[pet] onNoFallbackSession failed:", error?.message ?? error); }
      return { ...exited, action: "exited" };
    });
  }

  noteMainWindowHiddenInPet() {
    if (!this.isActive || this.trayHintShown) return { ok: true, emitted: false };
    this.trayHintShown = true;
    this.#emitPet({ type: "pet_tray_hint", sessionId: this.sessionId });
    try { this.hooks.onTrayHint?.({ sessionId: this.sessionId }); }
    catch (error) { this.log("[pet] onTrayHint failed:", error?.message ?? error); }
    return { ok: true, emitted: true };
  }

  // ---------- crash recovery ----------

  /** @param {any} [options] */
  async #handleRendererGone(options = {}) {
    const { target, reason } = options ?? {};
    if (!this.isActive) return { ok: true, ignored: true };
    const now = this.now();
    this.crashAttempts = this.crashAttempts.filter((stamp) => now - stamp <= this.crashLimit.windowMs);
    if (this.crashAttempts.length >= this.crashLimit.maxAttempts) {
      await this.#exit({ reason: "pet-crash-fallback", restoreMain: true });
      return { ok: false, action: "fallback", code: "PET_CRASH_LOOP" };
    }
    this.crashAttempts.push(now);
    try {
      if (target === "icon") {
        const position = this.#currentPosition() ?? this.lastPosition;
        if (!position) throw new Error("Pet position is unavailable");
        this.petWindow.recreate("icon", { position, visible: true });
        this.petWindow.showIcon?.({ focus: false });
      } else {
        const bounds = this.bubbleBounds ?? this.#repositionBubble();
        this.petWindow.recreate("bubble", { bubbleBounds: bounds, visible: this.state === PET_STATE.PET_EXPANDED });
      }
    } catch (error) {
      this.log("[pet] renderer rebuild failed:", error?.message ?? error);
      await this.#exit({ reason: "pet-crash-rebuild-failed", restoreMain: true });
      return { ok: false, action: "fallback", code: "PET_REBUILD_FAILED" };
    }
    this.#emitState("crash-rebuild");
    await this.#pushSnapshot("crash-rebuild");
    return { ok: true, action: "rebuilt", target, reason: reason ?? "crashed" };
  }

  handlePetRendererGone(event) {
    return this.#run(() => this.#handleRendererGone(event));
  }

  handleWindowEvent(event) {
    if (!event || typeof event !== "object") return;
    if (event.type === "pet_blur") {
      this.handlePetBlur();
    } else if (event.type === "pet_ready") {
      void this.#run(async () => {
        if (!this.isActive) return;
        await this.#pushSnapshot("ready");
      });
    } else if (event.type === "pet_displays_changed") {
      this.handleDisplayChange();
    } else if (event.type === "pet_menu") {
      this.setMenuState(Boolean(event.open));
    } else if (event.type === "pet_renderer_gone") {
      void this.handlePetRendererGone({ target: event.target, reason: event.reason });
    } else if (event.type === "pet_window_closed") {
      if (event.target === "icon") void this.exit({ reason: "window-closed", restoreMain: true });
      else if (event.target === "bubble") this.setExpanded(false);
    }
  }

  // ---------- hotkey ----------

  matchesToggleShortcut(input) {
    try {
      if (typeof this.hooks.isToggleShortcut === "function") return Boolean(this.hooks.isToggleShortcut(input));
      if (typeof this.hooks.matchesToggleShortcut === "function") return Boolean(this.hooks.matchesToggleShortcut(input));
    } catch (error) {
      this.log("[pet] shortcut matcher failed:", error?.message ?? error);
    }
    return isPetToggleShortcut(input);
  }

  handleToggleInput(event, input) {
    if (!this.matchesToggleShortcut(input)) return false;
    try { event?.preventDefault?.(); }
    catch { /* ignore */ }
    void this.toggle("hotkey");
    return true;
  }

  attachToggleHotkey(webContents) {
    if (!webContents || typeof webContents.on !== "function") return () => {};
    const listener = (event, input) => { this.handleToggleInput(event, input); };
    webContents.on("before-input-event", listener);
    return () => {
      try { webContents.removeListener?.("before-input-event", listener); }
      catch { /* ignore */ }
    };
  }
}

/** Registers the minimal Pet IPC surface. Every channel checks Pet main-frame sender trust. */
export function registerPetIpcHandlers({
  ipcMain,
  controller,
  commandService,
  getPetWebContents,
  snapshotProvider = null,
  extraHandlers = {},
  log = (/** @type {any} */ ..._args) => {},
}) {
  if (!ipcMain?.handle) throw new TypeError("ipcMain is required");
  if (!controller) throw new TypeError("controller is required");
  const contentsGetter = typeof getPetWebContents === "function"
    ? getPetWebContents
    : () => controller.petWindow?.allWebContents?.() ?? [];
  const trusted = (event) => isTrustedPetIpc(event, contentsGetter);
  const denied = () => ({ ok: false, code: "UNTRUSTED_CALLER" });
  const contextFor = (request) => {
    const context = controller.getCommandContext?.() ?? null;
    if (!context) return { ok: false, response: fail("NO_PET_SESSION", "Pet has no bound session") };
    const requested = request?.sessionId;
    if (requested != null && requested !== context.sessionId) {
      return { ok: false, response: fail("SESSION_NOT_BOUND", "Session is not bound to the pet") };
    }
    return { ok: true, context };
  };
  const handlers = new Map();

  const register = (channel, handler) => {
    const wrapped = async (event, ...args) => {
      if (!trusted(event)) return denied();
      try { return await handler(...args); }
      catch (error) {
        log("[pet-ipc] handler failed:", channel, error?.message ?? error);
        return { ok: false, code: error?.code ?? "PET_IPC_FAILED", error: error?.message ?? String(error) };
      }
    };
    handlers.set(channel, wrapped);
    ipcMain.handle(channel, wrapped);
  };

  register(PET_IPC_CHANNELS.snapshot, async (request) => {
    const ctx = contextFor(request);
    if (!ctx.ok) return ctx.response;
    const result = typeof snapshotProvider === "function"
      ? await snapshotProvider(request, ctx.context)
      : await commandService.snapshot({
        ...ctx.context,
        caller: "pet",
        historyQuery: request?.historyQuery,
      });
    if (!result?.ok) return result;
    return { ...result, pet: result.pet ?? controller.snapshot() };
  });

  register(PET_IPC_CHANNELS.prompt, async (request) => {
    const ctx = contextFor(request);
    if (!ctx.ok) return ctx.response;
    return commandService.submit(
      { ...ctx.context, caller: "pet", commandId: request?.commandId, taskId: request?.taskId },
      {
        text: request?.text,
        images: request?.images,
        replacesInputId: request?.replacesInputId,
        commandId: request?.commandId,
        submitMethod: "pet",
      },
    );
  });

  register(PET_IPC_CHANNELS.abort, async (request) => {
    const ctx = contextFor(request);
    if (!ctx.ok) return ctx.response;
    return commandService.abort({ ...ctx.context, caller: "pet", taskId: request?.taskId ?? ctx.context.taskId });
  });

  register(PET_IPC_CHANNELS.respond, async (request) => {
    const ctx = contextFor(request);
    if (!ctx.ok) return ctx.response;
    return commandService.respond(
      { ...ctx.context, caller: "pet", commandId: request?.commandId, taskId: request?.taskId },
      request,
    );
  });

  register(PET_IPC_CHANNELS.queuedInput, async (request) => {
    const ctx = contextFor(request);
    if (!ctx.ok) return ctx.response;
    return commandService.queuedInput({ ...ctx.context, caller: "pet" }, request);
  });

  register(PET_IPC_CHANNELS.pickImages, async () => controller.pickImages());
  register(PET_IPC_CHANNELS.switchSession, async (request) => controller.switchSession(request?.sessionId));

  register(PET_IPC_CHANNELS.setExpanded, async (request) => {
    const expanded = typeof request === "boolean" ? request : Boolean(request?.expanded);
    return controller.setExpanded(expanded);
  });
  register(PET_IPC_CHANNELS.exit, async (request) => controller.exit({
    reason: typeof request?.reason === "string" && request.reason ? request.reason : "pet-ui",
    restoreMain: true,
  }));
  register(PET_IPC_CHANNELS.openFullChat, async (request) => controller.openFullChat(request ?? "pet-ui-open-full-chat"));
  register(PET_IPC_CHANNELS.moveBy, async (request) => controller.moveBy(request?.dx, request?.dy));
  register(PET_IPC_CHANNELS.setPosition, async (request) => controller.setPosition(request));
  register(PET_IPC_CHANNELS.dragStart, async () => controller.beginDrag());
  register(PET_IPC_CHANNELS.dragMove, async () => controller.dragMove());
  register(PET_IPC_CHANNELS.dragEnd, async () => controller.dragEnd());
  register(PET_IPC_CHANNELS.dragCancel, async () => controller.dragCancel());
  register(PET_IPC_CHANNELS.setPinned, async (request) => controller.setPinned(
    typeof request === "boolean" ? request : Boolean(request?.pinned),
  ));
  register(PET_IPC_CHANNELS.setMenuState, async (request) => controller.setMenuState(
    request && typeof request === "object" && "state" in request ? request.state : request,
  ));
  register(PET_IPC_CHANNELS.setComposerState, async (request) => controller.setComposerState(request ?? {}));
  register(PET_IPC_CHANNELS.setDnd, async (request) => controller.setDnd(
    typeof request === "boolean" ? request : Boolean(request?.dnd),
  ));
  register(PET_IPC_CHANNELS.showMenu, async () => controller.showContextMenu());
  register(PET_IPC_CHANNELS.ackOnboarding, async () => controller.ackOnboarding());
  register(PET_IPC_CHANNELS.navigationDone, async () => controller.completeNavigation());

  for (const [name, handler] of Object.entries(extraHandlers ?? {})) {
    const channel = PET_IPC_CHANNELS[name] ?? name;
    if (channel === PET_IPC_CHANNELS.event || handlers.has(channel)) continue;
    if (typeof handler === "function") register(channel, handler);
  }

  return () => {
    for (const channel of handlers.keys()) {
      try { ipcMain.removeHandler?.(channel); } catch { /* ignore */ }
    }
  };
}
