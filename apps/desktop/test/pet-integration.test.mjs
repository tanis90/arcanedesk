import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createPetIntegration } from "../src/main/pet-integration.js";
import { PET_IPC_CHANNELS, PET_STATE } from "../src/main/pet-mode-controller.js";
import { MAX_IMAGE_B64, MAX_IMAGES } from "../src/main/conversation-command-service.js";
import { DesktopNotifications } from "../src/main/conversations/desktop-notifications.js";

let frameSeq = 0;
let contentsSeq = 0;

class FakeWebContents extends EventEmitter {
  constructor(label = "wc") {
    super();
    this.label = label;
    this.id = ++contentsSeq;
    this.mainFrame = { frameTreeNodeId: ++frameSeq };
    this.sent = [];
    this.windowOpenHandler = null;
    this.destroyed = false;
  }
  send(channel, payload) { this.sent.push({ channel, payload }); }
  setWindowOpenHandler(handler) { this.windowOpenHandler = handler; }
  isDestroyed() { return this.destroyed; }
  isCrashed() { return false; }
  close() { this.destroyed = true; }
}

class FakePetWindow extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height };
    this.webContents = new FakeWebContents(options.title ?? "pet");
    this.visible = false;
    this.focused = false;
    this.destroyed = false;
    this.loaded = null;
  }
  loadFile(file, options) { this.loaded = { file, options }; return Promise.resolve(); }
  setAlwaysOnTop(value, level) { this.alwaysOnTop = { value, level }; }
  setVisibleOnAllWorkspaces(value, options) { this.visibleOnAllWorkspaces = { value, options }; }
  show() { this.visible = true; this.focused = true; }
  showInactive() { this.visible = true; this.focused = false; }
  hide() { this.visible = false; this.focused = false; }
  focus() { this.focused = true; }
  blur() { this.focused = false; this.emit("blur"); }
  isFocused() { return this.focused; }
  isVisible() { return this.visible; }
  isDestroyed() { return this.destroyed; }
  destroy() { this.destroyed = true; this.emit("closed"); }
  close() { this.destroy(); }
  setPosition(x, y) { this.bounds.x = x; this.bounds.y = y; }
  setBounds(bounds) { this.bounds = { ...bounds }; }
  getBounds() { return { ...this.bounds }; }
}

class FakeScreen extends EventEmitter {
  constructor() {
    super();
    this.cursor = { x: 1400, y: 800 };
    this.displays = [{
      id: 1,
      primary: true,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      workArea: { x: 0, y: 0, width: 1920, height: 1040 },
    }];
  }
  getCursorScreenPoint() { return this.cursor; }
  getAllDisplays() { return this.displays; }
  getPrimaryDisplay() { return this.displays[0]; }
  getDisplayNearestPoint() { return this.displays[0]; }
}

function makeMainWindow() {
  const win = {
    visible: true,
    focused: true,
    minimized: false,
    destroyed: false,
    bounds: { x: 100, y: 50, width: 1400, height: 900 },
    normalBounds: { x: 100, y: 50, width: 1400, height: 900 },
    contentBounds: { x: 100, y: 50, width: 1400, height: 900 },
    maximized: false,
    fullScreen: false,
    isDestroyed() { return win.destroyed; },
    isVisible() { return win.visible; },
    isFocused() { return win.focused; },
    isMinimized() { return win.minimized; },
    getContentBounds() { return { ...win.contentBounds }; },
    getBounds() { return { ...win.bounds }; },
    getNormalBounds() { return { ...win.normalBounds }; },
    setBounds(bounds) { win.bounds = { ...bounds }; win.normalBounds = { ...bounds }; },
    isMaximized() { return win.maximized; },
    maximize() { win.maximized = true; },
    unmaximize() { win.maximized = false; },
    isFullScreen() { return win.fullScreen; },
    setFullScreen(value) { win.fullScreen = Boolean(value); },
    show() { win.visible = true; },
    hide() { win.visible = false; },
    focus() { win.focused = true; },
    restore() { win.minimized = false; },
  };
  return win;
}

function makeScheduler() {
  const calls = [];
  return {
    calls,
    activeSession: null,
    setActiveSession(sessionId) { this.activeSession = sessionId ?? null; calls.push(this.activeSession); return this.snapshot(); },
    snapshot() { return { activeSession: this.activeSession }; },
  };
}

function makeHost(id, { cwd, name, scheduler, history, task = null, attentions = [], inputs = [] }) {
  const submits = [];
  const aborts = [];
  const telemetry = {
    turnQueued: [], turnSteered: [], inputSubmitted: [],
    turnQueuedHook: null,
  };
  telemetry.turnQueued = (...args) => telemetry.queuedCalls?.push?.(args);
  const queuedCalls = [];
  const steeredCalls = [];
  const submittedTelemetry = [];
  const coordinator = {
    answers: [],
    respond(request) { this.answers.push(request); return { ok: true, commandId: request.commandId, taskId: request.taskId, attentionId: request.attentionId }; },
    cancelQueuedInput(inputId) { return { ok: true, commandId: `cancel-${inputId}` }; },
    steerQueuedInput(inputId) { return { ok: true, commandId: `steer-${inputId}` }; },
  };
  const host = {
    id,
    profile: { mode: "prep" },
    scheduler,
    deleting: false,
    retired: false,
    closing: false,
    busy: false,
    task,
    submits,
    aborts,
    coordinator,
    telemetry: {
      turnQueued: (...args) => queuedCalls.push(args),
      turnSteered: (...args) => steeredCalls.push(args),
      inputSubmitted: (...args) => submittedTelemetry.push(args),
    },
    telemetryCalls: { queuedCalls, steeredCalls, submittedTelemetry },
    payload: {
      session: { id, name, path: `/virtual/${id}.jsonl` },
      busy: false,
      task,
      attentions,
      approvals: [],
      inputs,
      history: history ?? [
        { key: "h1", role: "user", ts: 1, text: "retry me" },
        { key: "h2", role: "assistant", ts: 2, text: "done", toolCalls: [{ id: "call-1", name: "world_status", hasResult: true, isError: false, argsSummary: "{}", resultSummary: "ok" }] },
      ],
      historyPage: { total: 2, lastKey: "h2", hasOlder: false, hasNewer: false },
      modelLabel: "provider/secret-model",
      pendingModel: { providerId: "provider", modelId: "secret-model" },
      supportsImages: true,
      recoveryWarning: null,
    },
    cwd() { return cwd; },
    describeCurrent() { return { id, name, path: `/virtual/${id}.jsonl` }; },
    missingApiKeyForCurrentModel() { return null; },
    submitInput(text, images, commandId, prepare, replacesInputId) {
      const prepared = prepare ? prepare(text, images) : text;
      submits.push({ text, images, commandId, replacesInputId, prepared });
      return {
        ok: true,
        status: "accepted",
        commandId: commandId ?? `cmd-${submits.length}`,
        inputId: `input-${submits.length}`,
        sessionId: id,
        taskId: host.task?.id ?? `task-${id}`,
        disposition: "new_task",
        delivery: null,
      };
    },
    async abort(taskId) { aborts.push(taskId); return { ok: true }; },
    async compact() { return { ok: true, tokensBefore: 10 }; },
    taskCoordinator() { return coordinator; },
    currentPayload() { return structuredClone(host.payload); },
  };
  return host;
}

function makeBrowserSessions() {
  const panels = new Map();
  const contexts = new Map();
  const tombstones = new Map();
  const calls = { setPetSession: [], setProjected: [], setWindowVisible: [] };
  const bs = {
    petSessionId: null,
    projectedSessionId: null,
    calls,
    panelState(id) { return panels.get(id) ?? null; },
    snapshot(id) {
      return {
        sessionId: id,
        live: contexts.has(id) && !tombstones.has(id),
        generation: 1,
        panel: panels.get(id) ?? null,
        crash: null,
        needsManualRetry: false,
        pendingPermissionRequests: [],
        pendingDisplayRequests: [],
      };
    },
    hasContext(id) { return contexts.has(id) && !tombstones.has(id); },
    getViewForSession(id) {
      if (!contexts.has(id) || tombstones.has(id)) return null;
      return contexts.get(id);
    },
    isTombstoned(id) { return tombstones.has(id); },
    setPetSession(id) { this.petSessionId = id ?? null; calls.setPetSession.push(this.petSessionId); return { ok: true }; },
    setProjected(id) { this.projectedSessionId = id ?? null; calls.setProjected.push(this.projectedSessionId); return { ok: true }; },
    setWindowVisible(visible) { calls.setWindowVisible.push(Boolean(visible)); return { ok: true }; },
    listSessionEntries() {
      return [...contexts.entries()].filter(([id]) => !tombstones.has(id)).map(([id, view]) => ({
        sessionId: id,
        generation: 1,
        webContents: view.webContents,
      }));
    },
  };
  const addSession = (id, { panelOpen = true, surface = "foundry" } = {}) => {
    panels.set(id, { sessionId: id, panelOpen, preferredSurface: surface, readerSnapshot: null, lastUrl: null });
    contexts.set(id, { webContents: new FakeWebContents(id), view: true });
  };
  const removeSession = (id) => {
    tombstones.set(id, true);
    contexts.delete(id);
  };
  return { bs, panels, contexts, tombstones, calls, addSession, removeSession };
}

function makeProjector(panels) {
  const calls = [];
  const projector = {
    activeSessionId: null,
    calls,
    failActivate: false,
    failShowFoundry: false,
    async activate(sessionId) {
      calls.push({ method: "activate", sessionId });
      if (projector.failActivate) return { ok: false, code: "PROJECTION_FAILED", error: "activate failed" };
      projector.activeSessionId = sessionId;
      return { ok: true, sessionId, generation: 1 };
    },
    async showFoundry() {
      calls.push({ method: "showFoundry" });
      if (projector.failShowFoundry) return { ok: false, code: "PROJECTION_FAILED", error: "show failed" };
      if (!projector.activeSessionId) return { ok: false, code: "NO_ACTIVE_SESSION" };
      const panel = panels.get(projector.activeSessionId);
      if (panel) { panel.panelOpen = true; panel.preferredSurface = "foundry"; }
      return { ok: true, state: "FOUNDRY", sessionId: projector.activeSessionId };
    },
    switchSurface(target) {
      calls.push({ method: "switchSurface", target });
      if (!projector.activeSessionId) return { ok: false, code: "NO_ACTIVE_SESSION" };
      const panel = panels.get(projector.activeSessionId);
      if (panel) { panel.panelOpen = true; panel.preferredSurface = target; }
      return { ok: true, state: target === "reader" ? "READER_C" : "FOUNDRY" };
    },
    closePanel() {
      calls.push({ method: "closePanel" });
      const panel = panels.get(projector.activeSessionId);
      if (panel) panel.panelOpen = false;
      return { ok: true };
    },
    layout() { calls.push({ method: "layout" }); },
    handleSessionDeleted(sessionId) {
      calls.push({ method: "handleSessionDeleted", sessionId });
      if (projector.activeSessionId === sessionId) projector.activeSessionId = null;
    },
  };
  return projector;
}

function createHarness({ uiInitial = null, useRealNotifications = false, openExternal = null } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "arcane-pet-integration-"));
  const uiFile = path.join(dir, "config", "ui.json");
  const cwd = dir;
  void uiInitial;

  const scheduler = makeScheduler();
  const hostA = makeHost("A", { cwd, name: "Session A", scheduler });
  const hostB = makeHost("B", { cwd: dir, name: "Session B", scheduler, history: [
    { key: "b1", role: "user", ts: 1, text: "B question" },
    { key: "b2", role: "assistant", ts: 2, text: "B answer" },
  ] });
  const hostC = makeHost("C", { cwd: dir, name: "Session C", scheduler });
  const registry = {
    hosts: new Map([["A", hostA], ["B", hostB], ["C", hostC]]),
    activeHost: hostA,
    selection: 0,
    allHosts() { return [...this.hosts.values()]; },
    get(id) { return this.hosts.get(id) ?? null; },
    async getOrLoad(id) { return this.hosts.get(id) ?? null; },
    async select(sessionPath) {
      const host = [...this.hosts.values()].find((item) => item.describeCurrent().path === sessionPath);
      if (!host) return null;
      this.activeHost = host;
      this.selection += 1;
      return host;
    },
  };
  let unifiedActiveHost = hostA;
  let unifiedGeneration = 2;
  const unifiedController = {
    snapshot() { return { mode: "prep", generation: unifiedGeneration, host: registry.activeHost }; },
    activate(host) {
      if (host && host !== unifiedActiveHost) {
        unifiedActiveHost = host;
        unifiedGeneration += 1;
        registry.activeHost = host;
      }
      return this.snapshot();
    },
  };

  const browser = makeBrowserSessions();
  browser.addSession("A", { panelOpen: true, surface: "reader" });
  browser.addSession("B", { panelOpen: true, surface: "foundry" });
  const projector = makeProjector(browser.panels);

  const mainWindow = makeMainWindow();
  const screen = new FakeScreen();
  const petWindows = [];
  class BrowserWindow extends FakePetWindow {
    constructor(options) { super(options); petWindows.push(this); }
  }
  const menus = [];
  const Menu = {
    buildFromTemplate(template) {
      const menu = { template, popupOptions: null, popup(options) { this.popupOptions = options; } };
      menus.push(menu);
      return menu;
    },
  };
  const dialogCalls = [];
  const dialogState = { result: { canceled: true, filePaths: [] } };
  const dialog = {
    async showOpenDialog(...args) { dialogCalls.push(args); return dialogState.result; },
  };
  const openExternalCalls = [];
  const recordOpenExternal = (url) => { openExternalCalls.push(url); };
  const ipcHandlers = new Map();
  const ipcMain = {
    handle(channel, handler) { ipcHandlers.set(channel, handler); },
    removeHandler(channel) { ipcHandlers.delete(channel); },
  };
  const rawMainEvents = [];
  const rawEmitMain = (event) => rawMainEvents.push(event);

  const activityRows = new Map();
  const activityObservations = [];
  const activityReconciles = [];
  const activityOpened = [];
  const originalActivityEmit = () => {};
  const originalActivityForeground = () => false;
  const activityCenter = {
    rows: activityRows,
    observed: activityObservations,
    reconciled: activityReconciles,
    openedCalls: activityOpened,
    foreground: originalActivityForeground,
    emit: originalActivityEmit,
    observe(event) { activityObservations.push(event); },
    reconcile(payload, mode) { activityReconciles.push({ payload, mode }); },
    opened(id) { activityOpened.push(id); return { ok: true }; },
    get(id) { return activityRows.get(id) ?? null; },
  };

  const toastMap = new Map();
  const claimedNotifications = new Set();
  const notificationCalls = { clickToast: [], dismissToast: [], removeToast: [], reconcile: [], originalActivate: [], originalEmit: [] };
  const originalNotifForeground = () => false;
  const originalNotifCurrent = () => "main-session";
  const originalNotifActivate = (notice, entry) => {
    notificationCalls.originalActivate.push({ notice, entry });
    restoreMainWindow();
  };
  const originalNotifEmit = (event) => { notificationCalls.originalEmit.push(event); };
  const desktopNotifications = useRealNotifications
    ? new DesktopNotifications({
      file: path.join(dir, "config", "notifications.json"),
      supported: () => true,
      foreground: () => true,
      currentSession: () => null,
      create: () => ({ once() {}, on() {}, show() {}, close() {} }),
      lookup: (id) => activityRows.get(id) ?? null,
      activate: originalNotifActivate,
      text: (kind) => kind,
      emit: originalNotifEmit,
      log: () => {},
    })
    : {
    toasts: toastMap,
    claimed: claimedNotifications,
    foreground: originalNotifForeground,
    currentSession: originalNotifCurrent,
    activate: originalNotifActivate,
    emit: originalNotifEmit,
    dismissToast(id) { notificationCalls.dismissToast.push(id); toastMap.delete(id); },
    removeToast(id) { notificationCalls.removeToast.push(id); toastMap.delete(id); },
    reconcile(sessionId) { notificationCalls.reconcile.push(sessionId); },
    clickToast(idOrNotice) {
      const requestedId = typeof idOrNotice === "string" ? idOrNotice : null;
      if (requestedId) notificationCalls.clickToast.push(requestedId);
      let id = requestedId;
      let entry = requestedId ? toastMap.get(requestedId) ?? null : null;
      let notice = entry?.notice ?? null;
      if (!notice && idOrNotice && typeof idOrNotice === "object") {
        notice = idOrNotice.notice && typeof idOrNotice.notice === "object" ? idOrNotice.notice : idOrNotice;
        id = `${notice.sessionId ?? ""}:${notice.key ?? notice.kind ?? ""}`;
        entry = toastMap.get(id) ?? null;
      }
      if (!notice) return { ok: false, code: "STALE_TARGET" };
      const row = activityRows.get(notice.sessionId);
      let stale = !row || row.unread === false;
      if (!stale && notice.kind === "waiting_user") {
        const key = notice.attentionId ? `question:${notice.attentionId}` : notice.approvalId ? `approval:${notice.approvalId}` : null;
        stale = !key || !Array.isArray(row.attentionIds) || !row.attentionIds.includes(key);
      } else if (!stale && ["completed", "failed"].includes(notice.kind) && row.terminalNotice) {
        const record = row.terminalNotice;
        stale = record.sessionId !== notice.sessionId || record.taskId !== notice.taskId
          || record.kind !== notice.kind || record.clickable === false;
      }
      const toastKey = requestedId ?? entry?.toast?.id ?? id;
      if (stale) {
        if (toastMap.has(toastKey)) toastMap.delete(toastKey);
        return { ok: false, code: "STALE_TARGET" };
      }
      if (claimedNotifications.has(id)) return { ok: false, code: "STALE_TARGET" };
      claimedNotifications.add(id);
      if (toastMap.has(toastKey)) toastMap.delete(toastKey);
      const target = notice.target ?? entry?.toast?.target ?? null;
      const enriched = target ? { ...notice, target: { ...target } } : { ...notice };
      this.activate?.(enriched, entry);
      this.emit?.({
        type: "notification_target",
        sessionId: enriched.sessionId,
        key: enriched.key,
        notice: enriched,
        target: target ? { ...target } : null,
      });
      return { ok: true };
    },
  };

  const calls = {
    restoreMain: 0,
    restoreScene: [],
    applyTheme: [],
    applyLocale: [],
    layoutModes: [],
    notificationsDismissed: notificationCalls.dismissToast,
    notificationsRemoved: notificationCalls.removeToast,
    notificationsReconciled: notificationCalls.reconcile,
  };
  const contentRect = { x: 100, y: 86, width: 1400, height: 864 };
  const restoreMainWindow = () => {
    calls.restoreMain += 1;
    mainWindow.visible = true;
    mainWindow.focused = true;
    mainWindow.minimized = false;
  };
  const deps = {
    electron: {
      BrowserWindow,
      screen,
      Menu,
      dialog,
      ...(openExternal === "shell" ? { shell: { openExternal: recordOpenExternal } } : {}),
    },
    ...(openExternal === "direct" ? { openExternal: recordOpenExternal } : {}),
    ipcMain,
    uiFile,
    petHtmlPath: "/fake/pet.html",
    preloadPath: "/fake/preload-pet.cjs",
    isDev: true,
    getMainWindow: () => mainWindow,
    restoreMainWindow,
    captureMainWindow: () => ({
      normalBounds: { ...mainWindow.normalBounds },
      maximized: mainWindow.maximized,
      fullScreen: mainWindow.fullScreen,
      chatWidthPx: 480,
    }),
    restoreMainWindowScene: (scene) => calls.restoreScene.push(scene),
    getFoundryContentRect: () => ({ ...contentRect }),
    getChatWidthPx: () => 480,
    setChatWidthPx: () => {},
    registry,
    unifiedController,
    browserSessions: browser.bs,
    projector,
    activityCenter,
    desktopNotifications,
    rawEmitMain,
    resolveLocale: () => "en-US",
    errorText: (key) => `err:${key}`,
    getMenuLabels: () => ({ expand: "Open full chat", dnd: "Do not disturb", exit: "Exit pet" }),
    applyTheme: (theme) => calls.applyTheme.push(theme),
    applyLocale: (resolved, pref) => calls.applyLocale.push({ resolved, pref }),
    setPetLayoutMode: (payload) => calls.layoutModes.push(payload),
    log: () => {},
  };
  const integration = createPetIntegration(deps);

  const petWc = (target = "icon") => integration.petWindow.getWebContents(target);
  const trustedEvent = (target = "icon") => {
    const wc = petWc(target);
    return { sender: wc, senderFrame: { frameTreeNodeId: wc.mainFrame.frameTreeNodeId } };
  };
  const callIpc = async (name, payload, target = "icon") => {
    const handler = ipcHandlers.get(PET_IPC_CHANNELS[name]);
    assert.equal(typeof handler, "function", `missing handler ${name}`);
    return handler(trustedEvent(target), payload);
  };
  const petEvents = (target = "icon") => petWc(target).sent
    .filter((item) => item.channel === PET_IPC_CHANNELS.event)
    .map((item) => item.payload);
  const petEventsAll = () => [...integration.petWindow.allWebContents()]
    .flatMap((wc) => wc.sent.filter((item) => item.channel === PET_IPC_CHANNELS.event).map((item) => item.payload));
  const addToast = ({ id, sessionId, key, kind, taskId, name, target }) => {
    const notice = { sessionId, key, kind, taskId, name, target };
    const toast = { id, ...notice, notice, target };
    toastMap.set(id, { toast, notice });
  };
  const addUserMessage = (host, text) => {
    host.payload.history.push({ key: `u-${host.payload.history.length + 1}`, role: "user", ts: Date.now(), text });
    host.payload.historyPage = { ...host.payload.historyPage, total: host.payload.history.length, lastKey: host.payload.history.at(-1).key };
  };

  return {
    integration,
    deps,
    dir,
    uiFile,
    hostA,
    hostB,
    hostC,
    registry,
    unifiedController,
    browser,
    projector,
    mainWindow,
    screen,
    Menu,
    menus,
    dialog,
    dialogState,
    dialogCalls,
    openExternalCalls,
    petWindows,
    ipcHandlers,
    rawMainEvents,
    activityCenter,
    activityObservations,
    activityReconciles,
    activityOpened,
    originalActivityEmit,
    originalActivityForeground,
    desktopNotifications,
    toastMap,
    notificationCalls,
    originalNotifForeground,
    originalNotifCurrent,
    originalNotifActivate,
    originalNotifEmit,
    calls,
    contentRect,
    restoreMainWindow,
    petWc,
    trustedEvent,
    callIpc,
    petEvents,
    petEventsAll,
    addToast,
    addUserMessage,
    unified: { get generation() { return unifiedGeneration; }, get activeHost() { return unifiedActiveHost; } },
  };
}

function makeImageFile(dir, name, bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])) {
  const file = path.join(dir, name);
  writeFileSync(file, bytes);
  return file;
}

async function waitFor(check, label, timeout = 1500) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out: ${label}`);
}

function seedRealTerminalToast(h, { sessionId = "B", taskId = "tB", kind = "completed", replyKey = "b2" } = {}) {
  const key = `task:${taskId}:${kind}`;
  const target = { sessionId, taskId, key, kind, replyKey };
  const row = {
    sessionId,
    taskId,
    state: kind,
    unread: true,
    attentionIds: [],
    available: true,
    name: `Session ${sessionId}`,
    terminalNotice: { sessionId, taskId, kind, replyKey, target: { ...target }, clickable: true },
  };
  h.activityCenter.rows.set(sessionId, row);
  const notice = { sessionId, key, kind, taskId, name: `Session ${sessionId}`, target: { ...target } };
  h.desktopNotifications.showToast(notice, row);
  return { id: `${sessionId}:${key}`, row, notice: { ...notice, target: { ...target } }, target };
}

function seedRealWaitingToast(h, { sessionId = "B", taskId = "tW", attentionId = "q" } = {}) {
  const key = `question:${attentionId}`;
  const target = { sessionId, taskId, key, kind: "waiting_user", attentionId };
  const row = {
    sessionId,
    taskId,
    state: "waiting_user",
    unread: true,
    attentionIds: [key],
    available: true,
    name: `Session ${sessionId}`,
    terminalNotice: null,
  };
  h.activityCenter.rows.set(sessionId, row);
  const notice = { sessionId, key, kind: "waiting_user", taskId, attentionId, name: `Session ${sessionId}`, target: { ...target } };
  h.desktopNotifications.showToast(notice, row);
  return { id: `${sessionId}:${key}`, row, notice: { ...notice, target: { ...target } }, target };
}

test("installs the full Pet API, unified UiStore adapters and main-frame IPC", async () => {
  const h = createHarness();
  const { integration } = h;
  for (const key of [
    "uiStore", "petWindow", "controller", "commandService", "eventRouter", "routeEvent",
    "publishActivity", "toggle", "handleSecondInstance", "handleSessionDeleted",
    "handleWindowGeometryChanged", "handleVisibilityChanged", "dispose", "isForeground",
    "currentSession", "activateNotification", "attachToggleHotkey",
  ]) {
    assert.equal(key in integration, true, `missing API member ${key}`);
  }
  assert.equal(typeof integration.readUi, "function");
  assert.equal(typeof integration.writeUi, "function");
  assert.equal(typeof integration.setTheme, "function");
  assert.equal(typeof integration.setLocale, "function");
  assert.equal(typeof integration.status, "function");

  const defaultUi = integration.readUi();
  assert.equal(defaultUi.theme, "light");
  assert.equal(defaultUi.locale, "auto");
  assert.equal(defaultUi.pet, null);
  assert.equal(defaultUi.onboardingVersion, 0);
  assert.equal(defaultUi.storageError, false);
  assert.equal(integration.status().ok, true);

  assert.equal((await integration.setTheme("dark")).ok, true);
  assert.deepEqual(h.calls.applyTheme, ["dark"]);
  assert.equal((await integration.setLocale("en-US")).resolved, "en-US");
  assert.deepEqual(h.calls.applyLocale, [{ resolved: "en-US", pref: "en-US" }]);
  const written = await integration.writeUi({
    theme: "light",
    mode: "combat",
    pet: { mode: "inside", displayId: 1, corner: "lt", nx: 0.1, ny: 0.2 },
    onboardingVersion: 1,
  });
  assert.equal(written.ok, true);
  assert.deepEqual(h.calls.applyTheme, ["dark", "light"]);
  const saved = JSON.parse(readFileSync(h.uiFile, "utf8"));
  assert.equal(saved.theme, "light");
  assert.equal(saved.mode, "combat");
  assert.equal(saved.onboardingVersion, 1);
  assert.equal(saved.pet.corner, "lt");
  assert.equal(integration.readUi().mode, "combat");
  assert.equal((await integration.setTheme("neon")).code, "INVALID_THEME");
  assert.equal((await integration.setLocale("de-DE")).code, "INVALID_LOCALE");
  assert.deepEqual(readdirSync(path.dirname(h.uiFile)), ["ui.json"]);

  for (const [name, channel] of Object.entries(PET_IPC_CHANNELS)) {
    if (name === "event") continue;
    assert.equal(h.ipcHandlers.has(channel), true, `missing IPC handler ${channel}`);
  }
  assert.equal([...h.ipcHandlers.keys()].some((channel) => /approval/i.test(channel)), false);

  const untrusted = await h.ipcHandlers.get(PET_IPC_CHANNELS.snapshot)({ sender: {}, senderFrame: { frameTreeNodeId: 1 } }, {});
  assert.equal(untrusted.code, "UNTRUSTED_CALLER");
});

test("bubble external links use direct or Electron shell openExternal and deny window creation", async () => {
  for (const source of ["direct", "shell"]) {
    const h = createHarness({ openExternal: source });
    await h.integration.toggle("topbar");
    const handler = h.petWc("bubble").windowOpenHandler;
    assert.equal(typeof handler, "function", `${source} openExternal did not install a bubble handler`);
    const url = `https://example.com/${source}`;
    assert.deepEqual(handler({ url }), { action: "deny" });
    assert.deepEqual(h.openExternalCalls, [url]);
  }
});

test("enter/exit uses ActivePanelProjector, registry binding, scheduler, notifications and restores same-session surface", async () => {
  const h = createHarness();
  const { integration } = h;
  const entered = await integration.toggle("topbar");
  assert.equal(entered.ok, true, JSON.stringify(entered));
  assert.equal(entered.state, PET_STATE.PET_COLLAPSED);
  assert.equal(integration.controller.isActive, true);
  assert.equal(integration.currentSession(), "A");
  assert.equal(h.petWindows.length, 2);
  const [icon, bubble] = h.petWindows;
  assert.deepEqual(icon.loaded, { file: "/fake/pet.html", options: { query: { surface: "icon" } } });
  assert.deepEqual(bubble.loaded, { file: "/fake/pet.html", options: { query: { surface: "bubble" } } });
  assert.equal(icon.visible, true);
  assert.equal(icon.focused, false);
  assert.equal(icon.bounds.width, 84);
  assert.equal(icon.bounds.height, 72);
  assert.deepEqual(h.projector.calls.slice(0, 2), [
    { method: "activate", sessionId: "A" },
    { method: "showFoundry" },
  ]);
  assert.equal(h.browser.panels.get("A").preferredSurface, "foundry");
  assert.equal(h.browser.bs.petSessionId, "A");
  assert.equal(h.browser.bs.projectedSessionId, "A");
  assert.equal(h.browser.calls.setPetSession.includes("A"), true);
  assert.equal(h.projector.activeSessionId, "A");
  assert.equal(h.hostA.scheduler.activeSession, "A");
  assert.equal(h.desktopNotifications.currentSession(), "A");
  assert.deepEqual(h.activityOpened.slice(-1), ["A"]);
  assert.equal(h.calls.layoutModes.some((item) => item.active === true && item.sessionId === "A"), true);
  assert.equal(h.rawMainEvents.some((event) => event.type === "pet_mode" && event.state === PET_STATE.PET_COLLAPSED), true);

  // Pet renderer event subscription / snapshot events target standard shape.
  const stateEvents = h.petEvents("icon").filter((event) => event.type === "pet_state");
  assert.ok(stateEvents.length > 0);
  for (const event of h.petEventsAll()) {
    assert.equal(typeof event.type, "string");
    assert.equal("sessionId" in event, true);
  }

  const snapshot = await h.callIpc("snapshot", {});
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.sessionId, "A");
  assert.equal(snapshot.sessionTitle, "Session A");
  assert.equal(snapshot.pet.state, PET_STATE.PET_COLLAPSED);
  assert.equal(snapshot.pet.expanded, false);
  assert.equal(snapshot.expanded, false);
  assert.equal(snapshot.locale, "en-US");
  assert.equal(snapshot.onboardingVersion, 1);
  assert.equal(snapshot.onboardingSeenVersion, 0);
  assert.equal(snapshot.onboardingRequired, true);
  assert.equal(snapshot.sessions.some((row) => row.id === "A" && row.hasFoundry && row.active), true);
  assert.equal(snapshot.notifications.length, 0);
  assert.equal("modelLabel" in snapshot, false);
  assert.equal("pendingModel" in snapshot, false);

  await h.callIpc("setExpanded", { expanded: true }, "bubble");
  assert.equal(integration.controller.state, PET_STATE.PET_EXPANDED);
  assert.equal(bubble.visible, true);
  const expandedSnapshot = await h.callIpc("snapshot", {}, "bubble");
  assert.equal(expandedSnapshot.expanded, true);
  assert.equal(expandedSnapshot.pet.expanded, true);

  const exited = await h.callIpc("openFullChat", { reason: "expand-button", sessionId: "A" }, "bubble");
  assert.equal(exited.ok, true);
  assert.equal(integration.controller.state, PET_STATE.NORMAL);
  assert.equal(h.calls.restoreMain, 1);
  assert.equal(h.calls.restoreScene.length, 1);
  assert.equal(h.calls.restoreScene[0].sessionId, "A");
  assert.equal(h.calls.restoreScene[0].surface, "reader");
  assert.equal(h.browser.panels.get("A").preferredSurface, "reader");
  assert.equal(h.projector.calls.some((call) => call.method === "switchSurface" && call.target === "reader"), true);
  assert.equal(h.projector.calls.some((call) => call.method === "layout"), true);
  assert.equal(h.calls.layoutModes.at(-1).active, false);
  assert.equal(h.browser.bs.petSessionId, null);
  assert.equal(h.hostA.scheduler.activeSession, "A");
  assert.equal(integration.currentSession(), "A");
  assert.equal(h.petWindows.every((win) => win.destroyed), true);
  assert.equal(h.rawMainEvents.some((event) => event.type === "pet_mode" && event.state === PET_STATE.NORMAL), true);
});

test("entry requires panelOpen and a usable Foundry context and reports explicit projection codes", async () => {
  const closed = createHarness();
  closed.browser.panels.get("A").panelOpen = false;
  const refusedClosed = await closed.integration.toggle("topbar");
  assert.equal(refusedClosed.code, "NO_ACTIVE_FOUNDRY");
  assert.equal(closed.projector.calls.length, 0);
  assert.equal(closed.petWindows.length, 0);

  const noView = createHarness();
  noView.browser.contexts.delete("A");
  const refusedView = await noView.integration.toggle("topbar");
  assert.equal(refusedView.code, "NO_ACTIVE_FOUNDRY");
  assert.equal(noView.petWindows.length, 0);

  const noProjector = createHarness();
  noProjector.projector.showFoundry = null;
  const refusedProjector = await noProjector.integration.toggle("topbar");
  assert.equal(refusedProjector.ok, false);
  assert.equal(refusedProjector.code, "PROJECTION_UNAVAILABLE");
  assert.equal(noProjector.integration.controller.state, PET_STATE.NORMAL);
  assert.equal(noProjector.petWindows.length, 0);

  const failing = createHarness();
  failing.projector.failShowFoundry = true;
  const failed = await failing.integration.toggle("topbar");
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "PROJECTION_FAILED");
  assert.equal(failing.integration.controller.state, PET_STATE.NORMAL);
});

test("switchSession rebinds main selection, projection, scheduler, notifications and snapshot", async () => {
  const h = createHarness();
  const { integration } = h;
  await integration.toggle("topbar");
  const generationBefore = h.unified.generation;
  const switched = await h.callIpc("switchSession", { sessionId: "B" });
  assert.equal(switched.ok, true);
  assert.equal(switched.changed, true);
  assert.equal(integration.currentSession(), "B");
  assert.equal(h.registry.activeHost.id, "B");
  assert.ok(h.unified.generation > generationBefore);
  assert.equal(h.projector.activeSessionId, "B");
  assert.equal(h.browser.bs.petSessionId, "B");
  assert.equal(h.browser.bs.projectedSessionId, "B");
  assert.equal(h.hostA.scheduler.activeSession, "B");
  assert.equal(h.desktopNotifications.currentSession(), "B");
  assert.equal(h.rawMainEvents.some((event) => event.type === "session_switched" && event.sessionId === "B"), true);
  assert.equal(h.activityOpened.includes("B"), true);
  assert.equal(h.projector.calls.some((call) => call.method === "activate" && call.sessionId === "B"), true);
  assert.equal(h.projector.calls.filter((call) => call.method === "showFoundry").length >= 2, true);

  const snapB = await h.callIpc("snapshot", {});
  assert.equal(snapB.sessionId, "B");
  assert.equal(snapB.generation, h.unified.generation);
  assert.equal(snapB.pet.sessionId, "B");
  assert.equal(snapB.sessions.find((row) => row.id === "B")?.active, true);

  const prompt = await h.callIpc("prompt", { text: "switch works", commandId: "cmd-switch" });
  assert.equal(prompt.ok, true);
  assert.equal(h.hostB.submits.length, 1);
  assert.equal(h.hostB.submits[0].text, "switch works");
  assert.equal(h.hostA.submits.length, 0);
  assert.equal(h.hostB.telemetryCalls.submittedTelemetry.length, 1);

  const missingFoundry = await h.callIpc("switchSession", { sessionId: "C" });
  assert.equal(missingFoundry.code, "NO_ACTIVE_FOUNDRY");
  assert.equal(integration.currentSession(), "B");
});

test("notification deep links bind sessions with Foundry, exit to full chat without Foundry, and work in normal mode", async () => {
  const h = createHarness();
  const { integration } = h;
  await integration.toggle("topbar");
  h.addToast({
    id: "B:task:tB:completed",
    sessionId: "B",
    key: "task:tB:completed",
    kind: "completed",
    taskId: "tB",
    name: "Session B",
    target: { sessionId: "B", taskId: "tB", key: "task:tB:completed", kind: "completed", replyKey: "b2" },
  });
  h.activityCenter.rows.set("B", { sessionId: "B", available: true, state: "completed", name: "Session B" });

  const snap = await h.callIpc("snapshot", {});
  assert.equal(snap.notifications.length, 1);
  assert.equal(snap.notifications[0].sessionId, "B");
  assert.equal(snap.notifications[0].kind, "completed");

  const bound = await h.callIpc("activateNotification", {
    id: "B:task:tB:completed",
    sessionId: "B",
    kind: "completed",
    taskId: "tB",
  });
  assert.equal(bound.ok, true);
  assert.equal(bound.action, "pet-bound");
  assert.equal(integration.currentSession(), "B");
  assert.equal(h.browser.panels.get("B").preferredSurface, "foundry");
  assert.equal(h.desktopNotifications.currentSession(), "B");
  assert.equal(h.hostA.scheduler.activeSession, "B");
  assert.equal(h.notificationCalls.clickToast.includes("B:task:tB:completed"), true);
  assert.equal(h.notificationCalls.dismissToast.includes("B:task:tB:completed"), false);
  assert.equal(h.toastMap.has("B:task:tB:completed"), false);
  assert.equal(h.petEvents("icon").filter((event) => event.type === "notification_target" && event.sessionId === "B").length, 1);
  assert.equal(h.petEvents("bubble").filter((event) => event.type === "notification_target" && event.sessionId === "B").length, 1);
  assert.equal(h.rawMainEvents.filter((event) => event.type === "notification_target" && event.sessionId === "B").length, 1);

  // Target without Foundry must exit Pet and leave the validated target to the main route.
  h.activityCenter.rows.set("C", { sessionId: "C", available: true, message: "x", unread: true, state: "completed", name: "Session C" });
  const noFoundry = await h.callIpc("activateNotification", {
    sessionId: "C",
    key: "task:tC:completed",
    kind: "completed",
    taskId: "tC",
  });
  assert.equal(noFoundry.ok, true);
  assert.equal(noFoundry.action, "exited-to-main");
  assert.equal(integration.controller.state, PET_STATE.NORMAL);
  assert.equal(h.calls.restoreMain >= 1, true);
  assert.equal(h.rawMainEvents.filter((event) => event.type === "notification_target" && event.sessionId === "C").length, 1);

  // Normal mode: original DesktopNotifications.activate restores main and emits one target route.
  h.activityCenter.rows.set("A", { sessionId: "A", available: true, unread: true, state: "completed", name: "Session A" });
  h.mainWindow.visible = false;
  const normal = await integration.activateNotification({ sessionId: "A", key: "task:tA:completed", kind: "completed" });
  assert.equal(normal.action, "main");
  assert.equal(h.calls.restoreMain >= 2, true);
  assert.equal(h.rawMainEvents.filter((event) => event.type === "notification_target" && event.sessionId === "A").length, 1);

  // Pet-active toast click: DesktopNotifications route drives Pet binding/expand once.
  const activated = createHarness();
  await activated.integration.toggle("topbar");
  activated.activityCenter.rows.set("B", { sessionId: "B", unread: true, available: true, state: "completed", name: "Session B" });
  activated.addToast({
    id: "B:task:tB:completed",
    sessionId: "B",
    key: "task:tB:completed",
    kind: "completed",
    taskId: "tB",
    name: "Session B",
    target: { sessionId: "B", taskId: "tB", key: "task:tB:completed", kind: "completed", replyKey: "b2" },
  });
  const before = activated.integration.currentSession();
  const activatedResult = await activated.callIpc("activateNotification", { id: "B:task:tB:completed", sessionId: "B" });
  assert.equal(activatedResult.ok, true);
  assert.equal(activatedResult.action, "pet-bound");
  assert.equal(before, "A");
  assert.equal(activated.integration.currentSession(), "B");
  assert.equal(activated.notificationCalls.originalActivate.length, 0);
  assert.equal(activated.petEvents("icon").filter((event) => event.type === "notification_target").length, 1);
  assert.equal(activated.petEvents("bubble").filter((event) => event.type === "notification_target").length, 1);
  assert.equal(activated.rawMainEvents.filter((event) => event.type === "notification_target").length, 1);

  const dismissed = integration.dismissNotification({ id: "unknown-toast" });
  assert.equal(dismissed.ok, true);
  assert.equal(h.notificationCalls.dismissToast.includes("unknown-toast"), true);
});

test("image picker, retry and dismiss notification stay on the service validation path", async () => {
  const h = createHarness();
  const { integration } = h;
  await integration.toggle("topbar");
  const png = makeImageFile(h.dir, "token.png");
  const jpg = makeImageFile(h.dir, "map.jpg", Buffer.from([0xff, 0xd8, 0xff]));
  const webp = makeImageFile(h.dir, "note.webp", Buffer.from("RIFF"));
  const gif = makeImageFile(h.dir, "meme.gif", Buffer.from("GIF89a"));
  h.dialogState.result = { canceled: false, filePaths: [png, jpg, webp, gif] };
  const picked = await h.callIpc("pickImages", {});
  assert.equal(picked.ok, true);
  assert.deepEqual(picked.images.map((image) => image.mimeType), ["image/png", "image/jpeg", "image/webp", "image/gif"]);
  assert.deepEqual(Buffer.from(picked.images[0].data, "base64"), readFileSync(png));
  assert.equal(h.dialogCalls.length, 1);
  assert.deepEqual(h.dialogCalls[0][1].filters[0].extensions, ["png", "jpg", "jpeg", "webp", "gif"]);

  h.dialogState.result = { canceled: true, filePaths: [] };
  assert.deepEqual(await h.callIpc("pickImages", {}), { ok: true, cancelled: true, images: [] });

  const textFile = makeImageFile(h.dir, "notes.txt");
  h.dialogState.result = { canceled: false, filePaths: [textFile] };
  assert.equal((await h.callIpc("pickImages", {})).code, "UNSUPPORTED_IMAGE");

  const missing = path.join(h.dir, "missing.png");
  h.dialogState.result = { canceled: false, filePaths: [missing] };
  assert.equal((await h.callIpc("pickImages", {})).code, "IMAGE_READ_FAILED");

  const big = makeImageFile(h.dir, "big.png", Buffer.alloc(MAX_IMAGE_B64));
  h.dialogState.result = { canceled: false, filePaths: [big] };
  assert.equal((await h.callIpc("pickImages", {})).code, "IMAGE_TOO_LARGE");

  const many = Array.from({ length: MAX_IMAGES + 1 }, (_, index) => makeImageFile(h.dir, `img-${index}.png`));
  h.dialogState.result = { canceled: false, filePaths: many };
  const capped = await h.callIpc("pickImages", {});
  assert.equal(capped.ok, true);
  assert.equal(capped.images.length, MAX_IMAGES);

  const retried = await h.callIpc("retry", { sessionId: "A" });
  assert.equal(retried.ok, true);
  assert.equal(h.hostA.submits.length, 1);
  assert.equal(h.hostA.submits[0].text, "retry me");

  h.hostA.payload.history = [{ key: "only-assistant", role: "assistant", ts: 1, text: "no user" }];
  assert.equal((await h.callIpc("retry", { sessionId: "A" })).code, "NOTHING_TO_RETRY");
});

test("session deletion rebinds to another Foundry session or exits; visibility and geometry are routed", async () => {
  const h = createHarness();
  const { integration } = h;
  await integration.toggle("topbar");
  await h.callIpc("setExpanded", { expanded: true });
  const initialBounds = { ...h.petWindows[0].bounds };

  // Geometry change repositions the icon and lays out the projector while active.
  h.contentRect.width = 1000;
  h.contentRect.height = 700;
  const layoutCount = h.projector.calls.filter((call) => call.method === "layout").length;
  const moved = integration.handleWindowGeometryChanged();
  assert.ok(moved.x < initialBounds.x && moved.y < initialBounds.y);
  assert.ok(h.projector.calls.filter((call) => call.method === "layout").length > layoutCount);
  assert.notDeepEqual(h.petWindows[0].bounds, initialBounds);

  // Main window foreground counts even when Pet surfaces are unfocused.
  h.petWindows[1].blur();
  assert.equal(integration.isForeground(), true);
  h.mainWindow.visible = false;
  h.mainWindow.focused = false;
  assert.equal(integration.isForeground(), false);
  h.petWindows[1].focus();
  assert.equal(integration.isForeground(), true);
  h.petWindows[1].blur();
  h.mainWindow.visible = true;
  h.mainWindow.focused = true;

  // Main hidden in Pet mode keeps Pet, updates browser visibility and shows tray hint once.
  h.mainWindow.visible = false;
  h.mainWindow.focused = false;
  const hidden = integration.handleVisibilityChanged(false);
  assert.equal(hidden.visible, false);
  assert.equal(h.browser.bs.calls.setWindowVisible.at(-1), false);
  assert.equal(h.petEvents("icon").filter((event) => event.type === "pet_tray_hint").length, 1);
  integration.handleVisibilityChanged(false);
  assert.equal(h.petEvents("icon").filter((event) => event.type === "pet_tray_hint").length, 1);
  integration.handleVisibilityChanged(true);
  assert.equal(h.browser.bs.calls.setWindowVisible.at(-1), true);

  // Deleting the bound session rebinds to the remaining Foundry session.
  h.activityCenter.rows.set("B", { sessionId: "B", available: true, state: "idle", name: "Session B" });
  h.browser.removeSession("A");
  const rebound = await integration.handleSessionDeleted("A");
  assert.equal(rebound.action, "rebound");
  assert.equal(rebound.sessionId, "B");
  assert.equal(integration.currentSession(), "B");
  assert.equal(h.projector.calls.some((call) => call.method === "handleSessionDeleted" && call.sessionId === "A"), true);
  assert.equal(h.projector.activeSessionId, "B");
  assert.equal(h.browser.bs.petSessionId, "B");

  // If no Fallback exists, exit to normal mode.
  let noFallbackCalled = 0;
  h.deps.onNoFallbackSession = () => { noFallbackCalled += 1; };
  h.browser.removeSession("B");
  const exited = await integration.handleSessionDeleted("B");
  assert.equal(exited.action, "exited");
  assert.equal(integration.controller.state, PET_STATE.NORMAL);
  assert.equal(noFallbackCalled, 1);

  // Second instance exits Pet first; normal second instance only restores main.
  const second = createHarness();
  await second.integration.toggle("topbar");
  const restores = second.calls.restoreMain;
  const exitedSecond = await second.integration.handleSecondInstance();
  assert.equal(exitedSecond.action, "exited-pet");
  assert.equal(second.integration.controller.state, PET_STATE.NORMAL);
  assert.ok(second.calls.restoreMain > restores);
  const restored = await second.integration.handleSecondInstance();
  assert.equal(restored.action, "restored-main");
});

test("event routing observes Activity once, forwards task_toast to Pet, and publishes derived updates to main only", async () => {
  const h = createHarness();
  const { integration } = h;
  await integration.toggle("topbar");
  const observedBefore = h.activityObservations.length;
  const mainBefore = h.rawMainEvents.length;
  integration.routeEvent({
    type: "message",
    sessionId: "A",
    runtimeEpoch: "boot",
    seq: 1,
    role: "assistant",
    text: "hello",
  });
  assert.equal(h.activityObservations.length, observedBefore + 1);
  assert.equal(h.rawMainEvents.length, mainBefore + 1);
  assert.ok(h.petEventsAll().some((event) => event.type === "message" && event.sessionId === "A"));

  integration.routeEvent({ type: "task_toast", toast: { id: "t1", sessionId: "B", kind: "completed" } });
  assert.ok(h.petEventsAll().some((event) => event.type === "task_toast"));

  const observedAfterRoute = h.activityObservations.length;
  integration.publishActivity({ type: "activity_update", sessionId: "A", summary: { sessionId: "A" } });
  assert.equal(h.activityObservations.length, observedAfterRoute);
  assert.equal(h.rawMainEvents.at(-1).type, "activity_update");
  assert.equal(h.notificationCalls.reconcile.includes("A"), true);

  // ActivityCenter.emit now routes through publishActivity instead of the main renderer directly.
  const mainCount = h.rawMainEvents.length;
  h.activityCenter.emit({ type: "activity_update", sessionId: "A", summary: { sessionId: "A" } });
  assert.equal(h.rawMainEvents.length, mainCount + 1);
  assert.equal(h.calls.notificationsReconciled.length >= 1, true);

  // Unbound host events are still delivered to main and observed once, but not to Pet.
  const petCount = h.petEventsAll().length;
  integration.routeEvent({ type: "message", sessionId: "B", runtimeEpoch: "boot", seq: 2, role: "assistant", text: "other" });
  assert.equal(h.activityObservations.length, observedAfterRoute + 1);
  assert.equal(h.petEventsAll().length, petCount);
});

test("hotkeys attach to Pet and external webContents; dispose restores patched services and removes IPC", async () => {
  const h = createHarness();
  const { integration } = h;
  const external = new EventEmitter();
  external.mainFrame = { frameTreeNodeId: frameSeq + 100 };
  integration.attachToggleHotkey(external);
  const externalListener = external.listeners("before-input-event")[0];
  let prevented = 0;
  externalListener({ preventDefault: () => { prevented += 1; } }, { type: "keyDown", key: "D", control: true, shift: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(prevented, 1);
  assert.equal(integration.controller.state, PET_STATE.PET_COLLAPSED);
  const petIcon = integration.petWindow.getWebContents("icon");
  assert.equal(typeof petIcon.listeners("before-input-event")[0], "function");

  const restoredMainCount = h.calls.restoreMain;
  await integration.dispose();
  assert.equal(h.ipcHandlers.size, 0);
  assert.equal(h.activityCenter.foreground, h.originalActivityForeground);
  assert.equal(h.activityCenter.emit, h.originalActivityEmit);
  assert.equal(h.desktopNotifications.foreground, h.originalNotifForeground);
  assert.equal(h.desktopNotifications.currentSession, h.originalNotifCurrent);
  assert.equal(h.desktopNotifications.activate, h.originalNotifActivate);
  assert.equal(h.desktopNotifications.emit, h.originalNotifEmit);
  assert.equal(external.listeners("before-input-event").length, 0);
  assert.equal(h.petWindows.every((win) => win.destroyed), true);
  assert.equal(integration.controller.state, PET_STATE.NORMAL);
  assert.equal(h.calls.restoreMain, restoredMainCount);
});

test("attachToggleHotkey deduplicates repeated binds per webContents and reattaches after detach", async () => {
  const h = createHarness();
  const { integration } = h;
  const contents = new FakeWebContents("foundry-view");
  const toggles = [];
  const originalToggle = integration.controller.toggle.bind(integration.controller);
  integration.controller.toggle = (source) => {
    toggles.push(source);
    return originalToggle(source);
  };

  const first = integration.attachToggleHotkey(contents);
  const second = integration.attachToggleHotkey(contents);
  assert.equal(second, first);
  assert.equal(contents.listeners("before-input-event").length, 1);

  let prevented = 0;
  contents.emit(
    "before-input-event",
    { preventDefault: () => { prevented += 1; } },
    { type: "keyDown", key: "D", control: true, shift: true },
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(prevented, 1);
  assert.equal(toggles.length, 1);
  assert.equal(integration.controller.state, PET_STATE.PET_COLLAPSED);

  second();
  assert.equal(contents.listeners("before-input-event").length, 0);
  const remounted = integration.attachToggleHotkey(contents);
  assert.notEqual(remounted, first);
  assert.equal(contents.listeners("before-input-event").length, 1);

  await integration.dispose();
  assert.equal(contents.listeners("before-input-event").length, 0);
});

test("Pet active: a visible, focused, non-minimized main window counts as foreground even when Pet surfaces are unfocused", async () => {
  const h = createHarness();
  await h.integration.toggle("topbar");
  // Icon is visible (showInactive) but unfocused, bubble is hidden; main window is foreground.
  assert.equal(h.integration.isForeground(), true);

  h.mainWindow.focused = false;
  assert.equal(h.integration.isForeground(), false);

  h.mainWindow.visible = false;
  h.mainWindow.focused = true;
  assert.equal(h.integration.isForeground(), false);

  h.mainWindow.visible = true;
  h.mainWindow.minimized = true;
  assert.equal(h.integration.isForeground(), false);

  h.mainWindow.minimized = false;
  assert.equal(h.integration.isForeground(), true);
});

test("Pet active: a focused visible icon or bubble counts as foreground while the main window is hidden or minimized", async () => {
  const h = createHarness();
  await h.integration.toggle("topbar");
  await h.callIpc("setExpanded", { expanded: true });
  const [icon, bubble] = h.petWindows;
  bubble.blur();
  h.mainWindow.visible = false;
  h.mainWindow.focused = false;
  h.mainWindow.minimized = true;
  assert.equal(h.integration.isForeground(), false);

  icon.focus();
  assert.equal(h.integration.isForeground(), true);
  icon.blur();
  assert.equal(h.integration.isForeground(), false);

  bubble.focus();
  assert.equal(h.integration.isForeground(), true);
  bubble.blur();
  assert.equal(h.integration.isForeground(), false);

  // Even a focused main window is not foreground while minimized.
  h.mainWindow.visible = true;
  h.mainWindow.focused = true;
  assert.equal(h.integration.isForeground(), false);
});

test("normal mode uses deps.isMainForeground and otherwise checks main window visible, focused and minimized state", () => {
  const h = createHarness();
  assert.equal(h.integration.isForeground(), true);

  h.mainWindow.focused = false;
  assert.equal(h.integration.isForeground(), false);

  h.mainWindow.focused = true;
  h.mainWindow.visible = false;
  assert.equal(h.integration.isForeground(), false);

  h.mainWindow.visible = true;
  h.mainWindow.minimized = true;
  assert.equal(h.integration.isForeground(), false);

  h.mainWindow.minimized = false;
  h.deps.isMainForeground = () => true;
  assert.equal(h.integration.isForeground(), true);

  h.mainWindow.visible = false;
  h.mainWindow.focused = false;
  assert.equal(h.integration.isForeground(), true, "deps override wins in normal mode");

  h.deps.isMainForeground = () => false;
  assert.equal(h.integration.isForeground(), false);
  h.deps.isMainForeground = () => { throw new Error("boom"); };
  h.mainWindow.visible = true;
  h.mainWindow.focused = true;
  assert.equal(h.integration.isForeground(), true, "override errors fall back to main window state");
});


test("openFullChat forwards attention/message/tool/task anchors to locateInMainChat and fallback main event", async () => {
  const h = createHarness();
  const captured = [];
  h.deps.locateInMainChat = async (sessionId, notice, meta) => {
    captured.push({ sessionId, notice, meta });
    return { ok: true, sessionId };
  };
  await h.integration.toggle("topbar");
  const result = await h.callIpc("openFullChat", {
    reason: "complex-attention",
    sessionId: "A",
    attentionId: "att-1",
    messageId: "m-1",
    toolCallId: "tc-1",
    targetId: "td-1",
    taskId: "task-1",
    replyKey: "rk-1",
    target: { messageId: "m-1" },
  });
  assert.equal(result.ok, true);
  assert.equal(h.integration.controller.state, PET_STATE.NORMAL);
  assert.equal(captured.length, 1);
  const call = captured[0];
  assert.equal(call.sessionId, "A");
  assert.equal(call.notice.reason, "complex-attention");
  assert.equal(call.notice.attentionId, "att-1");
  assert.equal(call.notice.messageId, "m-1");
  assert.equal(call.notice.toolCallId, "tc-1");
  assert.equal(call.notice.targetId, "td-1");
  assert.equal(call.notice.taskId, "task-1");
  assert.equal(call.notice.target.attentionId, "att-1");
  assert.equal(call.notice.target.messageId, "m-1");
  assert.equal(call.notice.target.toolCallId, "tc-1");
  assert.equal(call.notice.target.targetId, "td-1");
  assert.equal(call.notice.target.taskId, "task-1");
  assert.equal(call.notice.target.replyKey, "rk-1");
  assert.equal(call.notice.target.sessionId, "A");
  assert.equal(call.meta.notice.attentionId, "att-1");
  assert.equal(call.meta.target.attentionId, "att-1");

  const fallback = createHarness();
  await fallback.integration.toggle("topbar");
  await fallback.callIpc("openFullChat", {
    reason: "complex-attention",
    sessionId: "A",
    attentionId: "att-2",
    messageId: "m-2",
    toolCallId: "tc-2",
    targetId: "td-2",
    taskId: "task-2",
  });
  const targetEvent = fallback.rawMainEvents.filter((event) => event.type === "notification_target").at(-1);
  assert.ok(targetEvent);
  assert.equal(targetEvent.sessionId, "A");
  assert.equal(targetEvent.notice.attentionId, "att-2");
  assert.equal(targetEvent.notice.messageId, "m-2");
  assert.equal(targetEvent.notice.toolCallId, "tc-2");
  assert.equal(targetEvent.notice.targetId, "td-2");
  assert.equal(targetEvent.notice.taskId, "task-2");
  assert.equal(targetEvent.target.attentionId, "att-2");
  assert.equal(targetEvent.target.messageId, "m-2");
  assert.equal(targetEvent.target.toolCallId, "tc-2");
  assert.equal(targetEvent.target.targetId, "td-2");
  assert.equal(targetEvent.target.taskId, "task-2");
});

test("Pet toast click reuses real DesktopNotifications validation/claim and routes notification_target exactly once", async () => {
  const h = createHarness({ useRealNotifications: true });
  const toast = seedRealTerminalToast(h, { sessionId: "B", taskId: "tB" });
  await h.integration.toggle("topbar");
  h.mainWindow.visible = false;
  h.mainWindow.focused = false;
  const eventsBefore = {
    mainTargets: h.rawMainEvents.filter((event) => event.type === "notification_target").length,
    iconTargets: h.petEvents("icon").filter((event) => event.type === "notification_target").length,
    bubbleTargets: h.petEvents("bubble").filter((event) => event.type === "notification_target").length,
  };
  const result = await h.callIpc("activateNotification", { id: toast.id, sessionId: "B" });
  assert.equal(result.ok, true);
  assert.equal(result.action, "pet-bound");
  assert.equal(h.integration.currentSession(), "B");
  assert.equal(h.integration.controller.state, PET_STATE.PET_EXPANDED);
  assert.equal(h.projector.activeSessionId, "B");
  assert.equal(h.browser.bs.petSessionId, "B");
  assert.equal(h.mainWindow.visible, false, "Pet toast click must not restore/show the main window");
  assert.equal(h.notificationCalls.originalActivate.length, 0);
  assert.equal(h.desktopNotifications.toasts.has(toast.id), false, "toast removed through clickToast");
  assert.equal(h.desktopNotifications.claimed.has(toast.id), true, "clickToast claimed the target");
  assert.equal(h.desktopNotifications.targets.length, 1, "validated target remains queued for main");
  assert.equal(h.desktopNotifications.targets[0].notice.target.replyKey, "b2");
  assert.equal(h.rawMainEvents.filter((event) => event.type === "notification_target").length, eventsBefore.mainTargets + 1);
  assert.equal(h.petEvents("icon").filter((event) => event.type === "notification_target").length, eventsBefore.iconTargets + 1);
  assert.equal(h.petEvents("bubble").filter((event) => event.type === "notification_target").length, eventsBefore.bubbleTargets + 1);

  // Same notice clicked again hits DesktopNotifications' claimed dedupe.
  const duplicate = await h.desktopNotifications.clickToast(toast.notice);
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.code, "STALE_TARGET");
  assert.equal(h.rawMainEvents.filter((event) => event.type === "notification_target").length, eventsBefore.mainTargets + 1);
  assert.equal(h.petEvents("icon").filter((event) => event.type === "notification_target").length, eventsBefore.iconTargets + 1);
  assert.equal(h.desktopNotifications.targets.length, 1);
});

test("stale read/answered/new-task toast clicks return STALE_TARGET without activating Pet or restoring main", async () => {
  const read = createHarness({ useRealNotifications: true });
  const readToast = seedRealTerminalToast(read, { sessionId: "B", taskId: "tRead" });
  await read.integration.toggle("topbar");
  read.mainWindow.visible = false;
  read.mainWindow.focused = false;
  readToast.row.unread = false;
  const readRestore = read.calls.restoreMain;
  const readResult = await read.callIpc("activateNotification", { id: readToast.id, sessionId: "B" });
  assert.equal(readResult.ok, false);
  assert.equal(readResult.code, "STALE_TARGET");
  assert.equal(read.integration.currentSession(), "A");
  assert.equal(read.integration.controller.state, PET_STATE.PET_COLLAPSED);
  assert.equal(read.mainWindow.visible, false);
  assert.equal(read.calls.restoreMain, readRestore);
  assert.equal(read.rawMainEvents.filter((event) => event.type === "notification_target").length, 0);
  assert.equal(read.petEvents("icon").filter((event) => event.type === "notification_target").length, 0);
  assert.equal(read.desktopNotifications.targets.length, 0);
  assert.equal(read.desktopNotifications.toasts.has(readToast.id), false);

  const answered = createHarness({ useRealNotifications: true });
  const waitingToast = seedRealWaitingToast(answered, { sessionId: "B", taskId: "tW", attentionId: "q" });
  await answered.integration.toggle("topbar");
  answered.mainWindow.visible = false;
  answered.mainWindow.focused = false;
  waitingToast.row.attentionIds = [];
  const answeredRestore = answered.calls.restoreMain;
  const answeredResult = await answered.callIpc("activateNotification", { id: waitingToast.id, sessionId: "B" });
  assert.equal(answeredResult.ok, false);
  assert.equal(answeredResult.code, "STALE_TARGET");
  assert.equal(answered.integration.currentSession(), "A");
  assert.equal(answered.integration.controller.state, PET_STATE.PET_COLLAPSED);
  assert.equal(answered.mainWindow.visible, false);
  assert.equal(answered.calls.restoreMain, answeredRestore);
  assert.equal(answered.rawMainEvents.filter((event) => event.type === "notification_target").length, 0);
  assert.equal(answered.desktopNotifications.targets.length, 0);

  const overwritten = createHarness({ useRealNotifications: true });
  const oldToast = seedRealTerminalToast(overwritten, { sessionId: "B", taskId: "tOld" });
  await overwritten.integration.toggle("topbar");
  overwritten.mainWindow.visible = false;
  overwritten.mainWindow.focused = false;
  oldToast.row.taskId = "tNew";
  oldToast.row.terminalNotice = {
    sessionId: "B",
    taskId: "tNew",
    kind: "completed",
    replyKey: "bNew",
    target: { sessionId: "B", taskId: "tNew", key: "task:tNew:completed", kind: "completed", replyKey: "bNew" },
    clickable: true,
  };
  const overwrittenRestore = overwritten.calls.restoreMain;
  const overwrittenResult = await overwritten.callIpc("activateNotification", { id: oldToast.id, sessionId: "B" });
  assert.equal(overwrittenResult.ok, false);
  assert.equal(overwrittenResult.code, "STALE_TARGET");
  assert.equal(overwritten.integration.currentSession(), "A");
  assert.equal(overwritten.integration.controller.state, PET_STATE.PET_COLLAPSED);
  assert.equal(overwritten.mainWindow.visible, false);
  assert.equal(overwritten.calls.restoreMain, overwrittenRestore);
  assert.equal(overwritten.rawMainEvents.filter((event) => event.type === "notification_target").length, 0);
  assert.equal(overwritten.petEvents("icon").filter((event) => event.type === "notification_target").length, 0);
  assert.equal(overwritten.desktopNotifications.targets.length, 0);
});

test("real DesktopNotifications normal and native click flows preserve activation and validated target queue", async () => {
  const normal = createHarness({ useRealNotifications: true });
  const toast = seedRealTerminalToast(normal, { sessionId: "B", taskId: "tB" });
  const restoredBefore = normal.calls.restoreMain;
  const normalResult = await normal.integration.activateNotification({ id: toast.id, sessionId: "B" });
  assert.equal(normalResult.ok, true);
  assert.equal(normalResult.action, "main");
  assert.equal(normal.notificationCalls.originalActivate.length, 1);
  assert.ok(normal.calls.restoreMain > restoredBefore, "normal mode still restores main on activate");
  assert.equal(normal.rawMainEvents.filter((event) => event.type === "notification_target" && event.sessionId === "B").length, 1);
  assert.equal(normal.petEventsAll().filter((event) => event.type === "notification_target").length, 0);
  assert.equal(normal.desktopNotifications.targets.length, 1);
  const taken = normal.desktopNotifications.takeTarget();
  assert.equal(taken.row.sessionId, "B");
  assert.equal(taken.notice.target.replyKey, "b2");

  const native = createHarness({ useRealNotifications: true });
  const nativeToast = seedRealTerminalToast(native, { sessionId: "B", taskId: "tNative" });
  await native.integration.toggle("topbar");
  native.mainWindow.visible = false;
  native.mainWindow.focused = false;
  const nativeRestore = native.calls.restoreMain;
  const clicked = native.desktopNotifications.handleClick(nativeToast.notice, "native");
  assert.equal(clicked, true);
  await waitFor(
    () => native.integration.currentSession() === "B" && native.integration.controller.state === PET_STATE.PET_EXPANDED,
    "native click routes Pet binding",
  );
  assert.equal(native.notificationCalls.originalActivate.length, 0, "Pet active native click must not run legacy main activation");
  assert.equal(native.mainWindow.visible, false);
  assert.equal(native.calls.restoreMain, nativeRestore);
  assert.equal(native.desktopNotifications.targets.length, 1, "native validated target stays queued");
  assert.equal(native.rawMainEvents.filter((event) => event.type === "notification_target" && event.sessionId === "B").length, 1);
  assert.equal(native.petEvents("icon").filter((event) => event.type === "notification_target" && event.sessionId === "B").length, 1);
  assert.equal(native.petEvents("bubble").filter((event) => event.type === "notification_target" && event.sessionId === "B").length, 1);
});
