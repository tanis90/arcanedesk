import assert from "node:assert/strict";
import test from "node:test";

import {
  PET_IPC_CHANNELS,
  PET_ONBOARDING_VERSION,
  PET_STATE,
  PetModeController,
  isPetToggleShortcut,
  isTrustedPetIpc,
  registerPetIpcHandlers,
} from "../src/main/pet-mode-controller.js";

const CONTEXT = {
  sessionId: "s1",
  mode: "prep",
  generation: 5,
  panelOpen: true,
  foundryAvailable: true,
  surface: "reader",
};
const DISPLAY_A = {
  id: 1,
  primary: true,
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  workArea: { x: 0, y: 0, width: 1920, height: 1040 },
};
const DISPLAY_B = {
  id: 2,
  primary: false,
  bounds: { x: 1920, y: 0, width: 1920, height: 1080 },
  workArea: { x: 1920, y: 0, width: 1920, height: 1040 },
};
const CONTENT_RECT = { x: 100, y: 36, width: 1000, height: 800 };

function makeUiStore({ pet = null, onboardingVersion = 0 } = {}) {
  return {
    pet,
    onboardingVersion,
    storageError: false,
    setPetCalls: [],
    setOnboardingCalls: [],
    snapshot() {
      return {
        theme: "light",
        locale: "auto",
        pet: this.pet,
        onboardingVersion: this.onboardingVersion,
        storageError: this.storageError,
      };
    },
    getPet() { return this.pet; },
    getOnboardingVersion() { return this.onboardingVersion; },
    async setPet(value) {
      this.setPetCalls.push(structuredClone(value));
      this.pet = structuredClone(value);
      return { ok: true, storageError: false, pet: this.pet };
    },
    async setOnboardingVersion(value) {
      this.setOnboardingCalls.push(value);
      this.onboardingVersion = value;
      return { ok: true, onboardingVersion: value, storageError: false };
    },
  };
}

function makePetWindow() {
  const win = {
    iconBounds: null,
    bubbleBounds: null,
    iconAlive: false,
    bubbleAlive: false,
    iconVisible: false,
    bubbleVisible: false,
    cursor: null,
    displays: [DISPLAY_A],
    focused: false,
    createCalls: [],
    showBubbleCalls: [],
    recreateCalls: [],
    menuCalls: [],
    displayCleanupCalls: 0,
    failShowBubble: false,
    webContents: { mainFrame: { frameTreeNodeId: 77 } },
    create({ position }) {
      this.createCalls.push({ position: { ...position } });
      this.iconAlive = true;
      this.bubbleAlive = true;
      this.iconBounds = { x: position.x, y: position.y, width: 84, height: 72 };
      this.bubbleBounds = null;
      this.iconVisible = false;
      this.bubbleVisible = false;
    },
    showIcon({ focus = false } = {}) {
      this.iconVisible = true;
      if (focus) this.focused = true;
    },
    showBubble({ bounds, focus = true } = {}) {
      if (this.failShowBubble) return false;
      this.showBubbleCalls.push({ bounds, focus });
      if (bounds) this.bubbleBounds = { ...bounds };
      this.bubbleVisible = true;
      if (focus) this.focused = true;
      return true;
    },
    hideBubble() { this.bubbleVisible = false; },
    setIconPosition(position) {
      if (!this.iconAlive) return null;
      this.iconBounds = { x: Math.round(position.x), y: Math.round(position.y), width: 84, height: 72 };
      return { ...this.iconBounds };
    },
    setBubbleBounds(bounds) {
      this.bubbleBounds = { ...bounds };
      return { ...bounds };
    },
    getIconBounds() { return this.iconBounds ? { ...this.iconBounds } : null; },
    getBubbleBounds() { return this.bubbleBounds ? { ...this.bubbleBounds } : null; },
    destroyAll() {
      this.iconAlive = false;
      this.bubbleAlive = false;
      this.iconVisible = false;
      this.bubbleVisible = false;
      this.iconBounds = null;
      this.bubbleBounds = null;
    },
    recreate(target, options = {}) {
      this.recreateCalls.push({ target, ...options });
      if (target === "icon") {
        this.iconAlive = true;
        if (options.position) {
          this.iconBounds = { x: options.position.x, y: options.position.y, width: 84, height: 72 };
        }
        if (options.visible) this.iconVisible = true;
      } else {
        this.bubbleAlive = true;
        if (options.bubbleBounds) this.bubbleBounds = { ...options.bubbleBounds };
        if (options.visible) this.bubbleVisible = true;
      }
    },
    showContextMenu(args) { this.menuCalls.push(args); return true; },
    getCursorScreenPoint() { return this.cursor; },
    getDisplays() { return this.displays; },
    anyWindowFocused() { return this.focused; },
    attachDisplayListeners() {
      return () => { this.displayCleanupCalls += 1; };
    },
    allWebContents() { return [this.webContents]; },
  };
  return win;
}

function makeProjector() {
  return {
    enterCalls: [],
    exitCalls: [],
    switchCalls: [],
    enterResult: { ok: true },
    exitResult: { ok: true },
    switchResult: { ok: true },
    async enterPet(args) {
      this.enterCalls.push(args);
      return this.enterResult;
    },
    async exitPet(args) {
      this.exitCalls.push(args);
      return this.exitResult;
    },
    async switchPetSession(args) {
      this.switchCalls.push(args);
      return this.switchResult;
    },
  };
}

function createHarness({ context = CONTEXT, uiStore = makeUiStore(), petWindow = makePetWindow() } = {}) {
  const projector = makeProjector();
  const mainEvents = [];
  const petEvents = [];
  const snapshots = [];
  const locateCalls = [];
  const bindCalls = [];
  const restoreSceneCalls = [];
  const hookCalls = { restoreMain: 0, onNoFallback: 0, onNotification: 0, onState: 0, onBinding: 0 };
  const contextMap = new Map(context?.sessionId ? [[context.sessionId, context]] : []);
  let currentContext = context;
  let contentRect = { ...CONTENT_RECT };
  let displays = [DISPLAY_A];
  let hiddenOrMinimized = false;
  let fileDialog = false;
  const hooks = {
    getSessionContext: () => currentContext,
    resolveSessionContext: async (id) => contextMap.get(id) ?? null,
    getFoundryContentRect: () => contentRect,
    getDisplays: () => displays,
    captureMainWindow: () => ({
      normalBounds: { x: 10, y: 20, width: 1500, height: 900 },
      maximized: false,
      fullScreen: false,
      chatWidthPx: 480,
    }),
    restoreMainWindowScene: (scene) => { restoreSceneCalls.push(scene); },
    isMainWindowHiddenOrMinimized: () => hiddenOrMinimized,
    restoreMainWindow: () => { hookCalls.restoreMain += 1; },
    bindSession: async (id, meta) => { bindCalls.push({ id, meta }); return { ok: true }; },
    locateInMainChat: async (id, notice, meta) => { locateCalls.push({ id, notice, meta }); },
    findFallbackSession: async () => null,
    loadPetSnapshot: async (id, meta) => {
      snapshots.push({ id, meta });
      return { sessionId: id, busy: false, task: null, attentions: [], requiresFullChat: { approvals: 0, needed: false } };
    },
    emitToMain: (event) => mainEvents.push(event),
    emitToPet: (event) => petEvents.push(event),
    getMenuLabels: () => ({ expand: "Open full chat" }),
    isFileDialogOpen: () => fileDialog,
    onNotificationTarget: () => { hookCalls.onNotification += 1; },
    onNoFallbackSession: () => { hookCalls.onNoFallback += 1; },
    onStateChanged: () => { hookCalls.onState += 1; },
    onBindingChanged: () => { hookCalls.onBinding += 1; },
  };
  const timers = new Map();
  let timerSeq = 0;
  const clock = { now: 1000 };
  const controller = new PetModeController({
    uiStore,
    petWindow,
    projector,
    hooks,
    setTimeout: (fn, ms) => {
      const timer = { id: ++timerSeq, ms, fn };
      timers.set(timer.id, timer);
      return timer;
    },
    clearTimeout: (timer) => { if (timer) timers.delete(timer.id); },
    now: () => clock.now,
  });
  return {
    controller,
    uiStore,
    petWindow,
    projector,
    hooks,
    mainEvents,
    petEvents,
    snapshots,
    locateCalls,
    bindCalls,
    restoreSceneCalls,
    hookCalls,
    timers,
    clock,
    contextMap,
    setContext(next) {
      currentContext = next;
      if (next?.sessionId) contextMap.set(next.sessionId, next);
    },
    addContext(next) { contextMap.set(next.sessionId, next); },
    setContentRect(rect) { contentRect = rect; },
    setDisplays(list) { displays = list; petWindow.displays = list; },
    setHidden(value) { hiddenOrMinimized = value; },
    setFileDialog(value) { fileDialog = value; },
    runTimers() {
      const entries = [...timers.values()];
      timers.clear();
      for (const timer of entries) timer.fn();
    },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("entry requires an open panel with an available Foundry view and never auto-navigates", async () => {
  const closed = createHarness({ context: { ...CONTEXT, panelOpen: false } });
  const refused = await closed.controller.enter();
  assert.equal(refused.ok, false);
  assert.equal(refused.code, "NO_ACTIVE_FOUNDRY");
  assert.equal(refused.noAutoNavigate, true);
  assert.equal(closed.projector.enterCalls.length, 0);
  assert.equal(closed.petWindow.createCalls.length, 0);
  assert.equal(closed.controller.state, PET_STATE.NORMAL);

  const unavailable = createHarness({ context: { ...CONTEXT, foundryAvailable: false } });
  assert.equal((await unavailable.controller.enter()).code, "NO_ACTIVE_FOUNDRY");

  const missing = createHarness({ context: null });
  assert.equal((await missing.controller.enter()).code, "NO_ACTIVE_FOUNDRY");
});

test("entry saves the scene, projects Foundry, creates the icon window and loads a snapshot", async () => {
  const h = createHarness();
  const result = await h.controller.enter({ source: "topbar" });
  assert.equal(result.ok, true);
  assert.equal(result.state, PET_STATE.PET_COLLAPSED);
  assert.equal(result.sessionId, "s1");
  assert.equal(result.onboardingRequired, true);
  assert.equal(h.controller.mode, PET_STATE.PET_COLLAPSED);
  assert.equal(h.controller.sessionId, "s1");
  assert.deepEqual(h.projector.enterCalls[0], {
    sessionId: "s1",
    mode: "prep",
    generation: 5,
    savedScene: {
      sessionId: "s1",
      mode: "prep",
      generation: 5,
      normalBounds: { x: 10, y: 20, width: 1500, height: 900 },
      maximized: false,
      fullScreen: false,
      chatWidthPx: 480,
      panelOpen: true,
      surface: "reader",
    },
  });
  assert.equal(h.petWindow.createCalls.length, 1);
  assert.deepEqual(h.petWindow.createCalls[0].position, { x: 988, y: 704 });
  assert.equal(h.petWindow.iconVisible, true);
  assert.equal(h.petWindow.bubbleVisible, false);
  assert.equal(h.controller.savedScene.surface, "reader");
  assert.equal(h.hookCalls.onBinding, 1);
  assert.equal(h.snapshots[0].id, "s1");
  assert.equal(h.petEvents.some((event) => event.type === "pet_state" && event.state === PET_STATE.PET_COLLAPSED), true);
  assert.equal(h.petEvents.some((event) => event.type === "pet_snapshot" && event.sessionId === "s1"), true);
  assert.equal(h.petEvents.some((event) => event.type === "pet_onboarding" && event.version === PET_ONBOARDING_VERSION), true);
  assert.equal(h.mainEvents.some((event) => event.type === "pet_mode" && event.mode === PET_STATE.PET_COLLAPSED), true);
  assert.equal(h.controller.getCommandContext().sessionId, "s1");
  assert.deepEqual(await h.controller.enter(), { ok: true, already: true, state: PET_STATE.PET_COLLAPSED, sessionId: "s1" });
});

test("failed projection or icon window creation rolls back without entering pet mode", async () => {
  const failProject = createHarness();
  failProject.projector.enterResult = { ok: false, code: "PROJECTION_FAILED", error: "no foundry" };
  const result = await failProject.controller.enter();
  assert.equal(result.ok, false);
  assert.equal(result.code, "PROJECTION_FAILED");
  assert.equal(failProject.controller.state, PET_STATE.NORMAL);
  assert.equal(failProject.petWindow.createCalls.length, 0);

  const failWindow = createHarness();
  failWindow.petWindow.create = () => { throw new Error("window failed"); };
  const failed = await failWindow.controller.enter();
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "PET_WINDOW_FAILED");
  assert.equal(failWindow.controller.state, PET_STATE.NORMAL);
  assert.equal(failWindow.projector.exitCalls.length, 1);
  assert.equal(failWindow.restoreSceneCalls.length, 1);
});

test("expand/collapse keeps the icon window fixed and toggles the independent bubble window", async () => {
  const h = createHarness();
  assert.equal((await h.controller.setExpanded(true)).code, "NOT_IN_PET");
  await h.controller.enter();
  const expanded = await h.controller.setExpanded(true);
  assert.equal(expanded.ok, true);
  assert.equal(h.controller.state, PET_STATE.PET_EXPANDED);
  assert.equal(h.petWindow.bubbleVisible, true);
  assert.equal(h.petWindow.showBubbleCalls.length, 1);
  const bubbleBounds = h.petWindow.showBubbleCalls[0].bounds;
  assert.equal(bubbleBounds.width, 360);
  assert.equal(bubbleBounds.height, 510);
  assert.deepEqual(h.petWindow.getIconBounds(), { x: 988, y: 704, width: 84, height: 72 });

  const collapsed = await h.controller.setExpanded(false);
  assert.equal(collapsed.ok, true);
  assert.equal(h.controller.state, PET_STATE.PET_COLLAPSED);
  assert.equal(h.petWindow.bubbleVisible, false);
  assert.deepEqual(h.petWindow.getIconBounds(), { x: 988, y: 704, width: 84, height: 72 });
});

test("exit restores the saved scene and restores/show/focuses a hidden or minimized main window", async () => {
  const h = createHarness();
  await h.controller.enter();
  await h.controller.setExpanded(true);
  const exited = await h.controller.exit({ reason: "double-click" });
  assert.equal(exited.ok, true);
  assert.equal(exited.state, PET_STATE.NORMAL);
  assert.equal(h.controller.state, PET_STATE.NORMAL);
  assert.equal(h.controller.sessionId, null);
  assert.equal(h.restoreSceneCalls.length, 1);
  assert.equal(h.restoreSceneCalls[0].normalBounds.x, 10);
  assert.equal(h.projector.exitCalls.length, 1);
  assert.equal(h.projector.exitCalls[0].sessionId, "s1");
  assert.equal(h.projector.exitCalls[0].switched, false);
  assert.equal(h.projector.exitCalls[0].restoreSessionScene, true);
  assert.deepEqual(h.projector.exitCalls[0].restoreSurface, { panelOpen: true, surface: "reader" });
  assert.equal(h.hookCalls.restoreMain, 1);
  assert.equal(h.petWindow.iconAlive, false);
  assert.equal(h.petWindow.bubbleAlive, false);
  assert.equal(h.petWindow.displayCleanupCalls, 1);
  assert.equal(h.mainEvents.at(-1).type, "pet_mode");
  assert.equal(h.mainEvents.at(-1).mode, PET_STATE.NORMAL);
  assert.equal(h.mainEvents.at(-1).reason, "double-click");
  assert.equal((await h.controller.exit()).noop, true);

  const hidden = createHarness();
  await hidden.controller.enter();
  hidden.setHidden(true);
  await hidden.controller.exit({ restoreMain: false });
  assert.equal(hidden.hookCalls.restoreMain, 1);
});

test("blur collapse waits 200ms and is suppressed by pin, draft, attachments, running/waiting, menu and file dialog", async () => {
  const cases = [
    ["pinned", (h) => h.controller.setPinned(true)],
    ["draft", (h) => h.controller.setComposerState({ hasDraft: true })],
    ["attachments", (h) => h.controller.setComposerState({ hasAttachments: true })],
    ["running", (h) => h.controller.observeSnapshot({ task: { state: "running" } })],
    ["waiting_user", (h) => h.controller.observeSnapshot({ task: { state: "waiting_user" } })],
    ["pending attention", (h) => h.controller.observeSessionEvent({
      sessionId: "s1", type: "attention", attention: { id: "a1", state: "pending" },
    })],
    ["pending approval", (h) => h.controller.observeSessionEvent({
      sessionId: "s1", type: "approval_request", approvalId: "appr-1",
    })],
    ["menu open", (h) => h.controller.setMenuState(true)],
    ["notification nav", (h) => h.controller.setMenuState({ notificationNav: true })],
    ["file dialog flag", (h) => h.controller.setFileDialogOpen(true)],
    ["file dialog hook", (h) => h.setFileDialog(true)],
    ["window focused", (h) => { h.petWindow.focused = true; }],
  ];
  for (const [name, setup] of cases) {
    const h = createHarness();
    await h.controller.enter();
    await h.controller.setExpanded(true);
    setup(h);
    h.controller.handlePetBlur();
    const timer = [...h.timers.values()][0];
    assert.equal(timer.ms, 200, name);
    h.runTimers();
    assert.equal(h.controller.state, PET_STATE.PET_EXPANDED, name);
  }

  const collapse = createHarness();
  await collapse.controller.enter();
  await collapse.controller.setExpanded(true);
  collapse.controller.setPinned(true);
  collapse.controller.handlePetBlur();
  collapse.runTimers();
  assert.equal(collapse.controller.state, PET_STATE.PET_EXPANDED);
  collapse.controller.setPinned(false);
  collapse.petWindow.focused = false;
  collapse.controller.handlePetBlur();
  collapse.runTimers();
  assert.equal(collapse.controller.state, PET_STATE.PET_COLLAPSED);
  assert.equal(collapse.petWindow.bubbleVisible, false);

  const explicit = createHarness();
  await explicit.controller.enter();
  await explicit.controller.setExpanded(true);
  explicit.controller.setPinned(true);
  const exited = await explicit.controller.exit({ reason: "explicit" });
  assert.equal(exited.ok, true);
  assert.equal(explicit.controller.state, PET_STATE.NORMAL);
});

test("drag moves with screen cursor DIP, clamps to work areas and persists exactly once on drag-end", async () => {
  assert.equal(createHarness().controller.beginDrag().code, "NOT_IN_PET");
  const h = createHarness();
  await h.controller.enter();
  h.petWindow.cursor = { x: 1000, y: 500 };
  const started = h.controller.beginDrag();
  assert.equal(started.ok, true);
  assert.deepEqual(started.grabOffset, { x: 12, y: -204 });
  h.petWindow.cursor = { x: 990, y: 720 };
  const moved = h.controller.dragMove();
  assert.equal(moved.ok, true);
  assert.deepEqual({ x: moved.x, y: moved.y }, { x: 978, y: 924 });
  assert.equal(h.uiStore.setPetCalls.length, 0);
  h.setDisplays([DISPLAY_A, DISPLAY_B]);
  h.petWindow.cursor = { x: 3830, y: 300 };
  const crossScreen = h.controller.dragMove();
  assert.equal(crossScreen.displayId, 2);
  h.petWindow.cursor = { x: 990, y: 720 };
  const ended = await h.controller.dragEnd();
  assert.equal(ended.ok, true);
  assert.equal(h.uiStore.setPetCalls.length, 1);
  assert.equal(h.uiStore.setPetCalls[0].mode, "absolute");
  assert.deepEqual(ended.storage.ok, true);
  assert.equal((await h.controller.dragEnd()).code, "INVALID_DRAG");
  assert.equal(h.uiStore.setPetCalls.length, 1);

  const cancel = createHarness();
  await cancel.controller.enter();
  cancel.petWindow.cursor = { x: 1000, y: 500 };
  cancel.controller.beginDrag();
  cancel.petWindow.cursor = { x: 100, y: 100 };
  cancel.controller.dragMove();
  const cancelled = cancel.controller.dragCancel();
  assert.equal(cancelled.cancelled, true);
  assert.deepEqual(cancel.petWindow.getIconBounds(), { x: 988, y: 704, width: 84, height: 72 });
  assert.equal(cancel.uiStore.setPetCalls.length, 0);
});

test("moveBy/setPosition clamp within displays; geometry changes recompute inside anchors", async () => {
  const h = createHarness();
  await h.controller.enter();
  const clamped = h.controller.moveBy(-5000, -5000);
  assert.equal(clamped.nudged, true);
  assert.deepEqual({ x: clamped.x, y: clamped.y }, { x: -21, y: -18 });
  const maxed = h.controller.setPosition({ x: 5000, y: 5000 });
  assert.deepEqual({ x: maxed.x, y: maxed.y }, { x: 1857, y: 986 });
  assert.equal(h.uiStore.setPetCalls.length, 0);

  const geom = createHarness();
  await geom.controller.enter();
  geom.setContentRect({ x: 100, y: 36, width: 800, height: 600 });
  const moved = geom.controller.handleMainWindowGeometryChanged();
  assert.equal(moved.fallback, false);
  // center at 100 + 800 - 0.07*800, 36 + 600 - 0.12*600 minus half icon
  assert.deepEqual({ x: moved.x, y: moved.y }, { x: 802, y: 528 });

  geom.setDisplays([DISPLAY_B]);
  const fallback = geom.controller.handleMainWindowGeometryChanged();
  assert.equal(fallback.fallback, true);
  assert.equal(fallback.displayId, 2);
  assert.equal(geom.petEvents.some((event) => event.type === "pet_position_fallback"), true);
});

test("notification deep links bind foundry sessions, stay in pet, or exit to full chat without Foundry", async () => {
  const h = createHarness();
  h.setHidden(true);
  const normal = await h.controller.activateNotification({ sessionId: "s1", key: "task:t:completed", kind: "completed" }, { caller: "main" });
  assert.equal(normal.action, "main");
  assert.equal(h.hookCalls.restoreMain, 1);
  assert.equal(h.locateCalls[0].id, "s1");

  const current = createHarness();
  await current.controller.enter();
  const same = await current.controller.activateNotification({ sessionId: "s1", key: "question:a", kind: "waiting_user", attentionId: "a" });
  assert.equal(same.action, "pet-bound");
  assert.equal(current.controller.state, PET_STATE.PET_EXPANDED);
  assert.equal(current.controller.notificationNav, true);
  assert.ok(current.petEvents.some((event) => event.type === "notification_target" && event.sessionId === "s1"));
  assert.equal(current.hookCalls.onNotification, 1);
  current.controller.completeNavigation();
  assert.equal(current.controller.notificationNav, false);

  const other = createHarness();
  other.addContext({ sessionId: "s2", mode: "prep", generation: 3, panelOpen: true, foundryAvailable: true, surface: "foundry" });
  await other.controller.enter();
  const bound = await other.controller.activateNotification({ sessionId: "s2", key: "task:t:completed", kind: "completed" });
  assert.equal(bound.action, "pet-bound");
  assert.equal(bound.sessionId, "s2");
  assert.equal(other.controller.sessionId, "s2");
  assert.equal(other.bindCalls.at(-1).id, "s2");
  assert.equal(other.projector.switchCalls.at(-1).fromSessionId, "s1");
  assert.equal(other.projector.switchCalls.at(-1).sessionId, "s2");
  assert.equal(other.snapshots.at(-1).id, "s2");
  await other.controller.exit({ reason: "switch-test" });
  assert.equal(other.projector.exitCalls[0].switched, true);
  assert.equal(other.projector.exitCalls[0].restoreSessionScene, false);
  assert.equal(other.projector.exitCalls[0].restoreSurface, null);

  const noFoundry = createHarness();
  noFoundry.addContext({ sessionId: "s3", mode: "prep", generation: 2, panelOpen: false, foundryAvailable: false, surface: "foundry" });
  await noFoundry.controller.enter();
  const exited = await noFoundry.controller.activateNotification({ sessionId: "s3", key: "task:t:completed", kind: "completed" });
  assert.equal(exited.action, "exited-to-main");
  assert.equal(noFoundry.controller.state, PET_STATE.NORMAL);
  assert.equal(noFoundry.hookCalls.restoreMain, 1);
  assert.equal(noFoundry.locateCalls.at(-1).id, "s3");
  assert.equal(noFoundry.locateCalls.at(-1).meta.exitedPet, true);

  const missing = createHarness();
  await missing.controller.enter();
  const gone = await missing.controller.activateNotification({ sessionId: "nope" });
  assert.equal(gone.code, "SESSION_NOT_FOUND");
  assert.equal(missing.controller.state, PET_STATE.PET_COLLAPSED);

  const failedSwitch = createHarness();
  failedSwitch.addContext({ sessionId: "s2", mode: "prep", generation: 3, panelOpen: true, foundryAvailable: true });
  failedSwitch.projector.switchResult = { ok: false, code: "PROJECTION_FAILED" };
  await failedSwitch.controller.enter();
  const fallback = await failedSwitch.controller.activateNotification({ sessionId: "s2" });
  assert.equal(fallback.action, "exited-to-main");
  assert.equal(failedSwitch.controller.state, PET_STATE.NORMAL);
  assert.equal(failedSwitch.locateCalls.at(-1).meta.exitedPet, true);
});

test("second-instance restores full chat and exits pet first", async () => {
  const active = createHarness();
  await active.controller.enter();
  const result = await active.controller.handleSecondInstance();
  assert.equal(result.action, "exited-pet");
  assert.equal(active.controller.state, PET_STATE.NORMAL);
  assert.equal(active.hookCalls.restoreMain, 1);

  const normal = createHarness();
  const restored = await normal.controller.handleSecondInstance();
  assert.equal(restored.action, "restored-main");
  assert.equal(normal.hookCalls.restoreMain, 1);
});

test("deleting the bound session rebinds to an available Foundry session or exits to normal", async () => {
  const rebound = createHarness();
  rebound.addContext({ sessionId: "s2", mode: "prep", generation: 3, panelOpen: true, foundryAvailable: true });
  await rebound.controller.enter();
  rebound.hooks.findFallbackSession = async () => ({ sessionId: "s2", mode: "prep", generation: 3, panelOpen: true, foundryAvailable: true });
  const result = await rebound.controller.handleSessionDeleted("s1");
  assert.equal(result.action, "rebound");
  assert.equal(result.sessionId, "s2");
  assert.equal(rebound.controller.sessionId, "s2");
  assert.equal(rebound.bindCalls.at(-1).id, "s2");
  assert.equal((await rebound.controller.handleSessionDeleted("other")).noop, true);

  const exit = createHarness();
  await exit.controller.enter();
  const exited = await exit.controller.handleSessionDeleted("s1");
  assert.equal(exited.action, "exited");
  assert.equal(exit.controller.state, PET_STATE.NORMAL);
  assert.equal(exit.hookCalls.onNoFallback, 1);
});

test("renderer crashes rebuild a bounded number of times then fall back to normal mode", async () => {
  const h = createHarness();
  await h.controller.enter();
  const first = await h.controller.handlePetRendererGone({ target: "icon", reason: "crashed" });
  assert.equal(first.action, "rebuilt");
  assert.equal(h.petWindow.recreateCalls[0].target, "icon");
  assert.deepEqual(h.petWindow.recreateCalls[0].position, { x: 988, y: 704 });
  const second = await h.controller.handlePetRendererGone({ target: "bubble", reason: "crashed" });
  assert.equal(second.action, "rebuilt");
  const third = await h.controller.handlePetRendererGone({ target: "icon", reason: "crashed" });
  assert.equal(third.action, "fallback");
  assert.equal(third.code, "PET_CRASH_LOOP");
  assert.equal(h.controller.state, PET_STATE.NORMAL);
  assert.equal(h.hookCalls.restoreMain, 1);

  const broken = createHarness();
  await broken.controller.enter();
  broken.petWindow.recreate = () => { throw new Error("cannot recreate"); };
  const fallback = await broken.controller.handlePetRendererGone({ target: "icon" });
  assert.equal(fallback.action, "fallback");
  assert.equal(fallback.code, "PET_REBUILD_FAILED");
  assert.equal(broken.controller.state, PET_STATE.NORMAL);
});

test("window events drive ready snapshots, blur collapse, menu state and window-closed exits", async () => {
  const h = createHarness();
  await h.controller.enter();
  const before = h.snapshots.length;
  h.controller.handleWindowEvent({ type: "pet_ready", target: "icon" });
  await tick();
  assert.ok(h.snapshots.length > before);

  await h.controller.setExpanded(true);
  h.petWindow.focused = false;
  h.controller.handleWindowEvent({ type: "pet_blur", target: "bubble" });
  h.runTimers();
  assert.equal(h.controller.state, PET_STATE.PET_COLLAPSED);

  h.controller.handleWindowEvent({ type: "pet_menu", open: true });
  assert.equal(h.controller.menuOpen, true);
  h.controller.handleWindowEvent({ type: "pet_menu", open: false });
  assert.equal(h.controller.menuOpen, false);

  h.controller.handleWindowEvent({ type: "pet_window_closed", target: "bubble" });
  assert.equal(h.controller.state, PET_STATE.PET_COLLAPSED);
  h.controller.handleWindowEvent({ type: "pet_window_closed", target: "icon" });
  await tick();
  assert.equal(h.controller.state, PET_STATE.NORMAL);
});

test("onboarding acknowledgement persists once; dnd and context menu actions stay Pet-local", async () => {
  const h = createHarness();
  await h.controller.enter();
  assert.equal(h.controller.snapshot().onboardingRequired, true);
  assert.equal((await h.controller.ackOnboarding()).ok, true);
  assert.deepEqual(h.uiStore.setOnboardingCalls, [PET_ONBOARDING_VERSION]);
  assert.equal(h.controller.snapshot().onboardingRequired, false);

  const dnd = h.controller.setDnd(true);
  assert.equal(dnd.ok, true);
  assert.equal(h.controller.dnd, true);
  assert.equal(h.petEvents.some((event) => event.type === "pet_dnd" && event.dnd === true), true);
  assert.equal(h.controller.state, PET_STATE.PET_COLLAPSED);
  await h.controller.setDnd(false);

  const menu = h.controller.showContextMenu();
  assert.equal(menu.ok, true);
  assert.equal(h.petWindow.menuCalls.length, 1);
  const onAction = h.petWindow.menuCalls[0].onAction;
  onAction("bubble");
  await tick();
  assert.equal(h.controller.state, PET_STATE.PET_EXPANDED);
  onAction("dnd");
  assert.equal(h.controller.dnd, true);
  onAction("expand");
  await tick();
  assert.equal(h.controller.state, PET_STATE.NORMAL);
});

test("pickImages holds file-dialog blur suppression while the picker is open", async () => {
  const h = createHarness();
  await h.controller.enter();
  await h.controller.setExpanded(true);
  let seen = null;
  h.hooks.pickImages = async (args) => {
    seen = { fileDialogOpen: h.controller.fileDialogOpen, args };
    return { ok: true, images: [{ data: "abc", mimeType: "image/png", extra: "drop" }] };
  };
  const picked = await h.controller.pickImages();
  assert.equal(picked.ok, true);
  assert.deepEqual(picked.images, [{ data: "abc", mimeType: "image/png" }]);
  assert.equal(seen.fileDialogOpen, true);
  assert.equal(seen.args.sessionId, "s1");
  assert.equal(h.controller.fileDialogOpen, false);
  assert.equal(h.controller.state, PET_STATE.PET_EXPANDED);

  const unavailable = createHarness();
  await unavailable.controller.enter();
  assert.equal((await unavailable.controller.pickImages()).code, "IMAGE_PICKER_UNAVAILABLE");
});

test("hidden main window in pet mode emits the tray hint only once per entry", async () => {
  const h = createHarness();
  await h.controller.enter();
  assert.equal(h.controller.noteMainWindowHiddenInPet().emitted, true);
  assert.equal(h.controller.noteMainWindowHiddenInPet().emitted, false);
  assert.equal(h.petEvents.filter((event) => event.type === "pet_tray_hint").length, 1);
});

test("toggle hotkey matches Ctrl/Cmd+Shift+D and binds to before-input-event", async () => {
  assert.equal(isPetToggleShortcut({ type: "keyDown", key: "D", control: true, shift: true }, { platform: "win32" }), true);
  assert.equal(isPetToggleShortcut({ type: "keyDown", key: "d", meta: true, shift: true }, { platform: "darwin" }), true);
  assert.equal(isPetToggleShortcut({ type: "keyDown", key: "d", meta: true, shift: true }, { platform: "win32" }), false);
  assert.equal(isPetToggleShortcut({ type: "keyDown", key: "d", control: true, shift: true, alt: true }, { platform: "win32" }), false);
  assert.equal(isPetToggleShortcut({ type: "keyDown", key: "d", control: true, shift: true, isAutoRepeat: true }, { platform: "win32" }), false);
  assert.equal(isPetToggleShortcut({ type: "keyUp", key: "d", control: true, shift: true }, { platform: "win32" }), false);

  const h = createHarness();
  const listeners = new Map();
  const fakeContents = {
    on: (event, listener) => listeners.set(event, listener),
    removeListener: (event) => listeners.delete(event),
  };
  const detach = h.controller.attachToggleHotkey(fakeContents);
  let prevented = 0;
  listeners.get("before-input-event")(
    { preventDefault: () => { prevented += 1; } },
    { type: "keyDown", key: "D", control: true, shift: true },
  );
  await tick();
  assert.equal(prevented, 1);
  assert.equal(h.controller.state, PET_STATE.PET_COLLAPSED);
  detach();
  assert.equal(listeners.has("before-input-event"), false);
});

test("isTrustedPetIpc requires the Pet webContents sender and its main frame", () => {
  const contents = { mainFrame: { frameTreeNodeId: 11 } };
  const event = { sender: contents, senderFrame: { frameTreeNodeId: 11 } };
  assert.equal(isTrustedPetIpc(event, [contents]), true);
  assert.equal(isTrustedPetIpc(event, () => [contents]), true);
  assert.equal(isTrustedPetIpc({ sender: contents, senderFrame: { frameTreeNodeId: 99 } }, [contents]), false);
  assert.equal(isTrustedPetIpc({ sender: contents, senderFrame: null }, [contents]), false);
  assert.equal(isTrustedPetIpc({ sender: {}, senderFrame: { frameTreeNodeId: 11 } }, [contents]), false);
  assert.equal(isTrustedPetIpc(event, []), false);
});

test("registerPetIpcHandlers enforces main-frame trust, bound session checks and exposes no approval channel", async () => {
  const h = createHarness();
  await h.controller.enter();
  const handlers = new Map();
  const ipcMain = {
    handle: (channel, handler) => handlers.set(channel, handler),
    removeHandler: (channel) => handlers.delete(channel),
  };
  const serviceCalls = [];
  const commandService = {
    snapshot: async (args) => { serviceCalls.push(["snapshot", args]); return { ok: true, sessionId: "s1", history: [] }; },
    submit: async (ctx, payload) => { serviceCalls.push(["submit", ctx, payload]); return { ok: true, commandId: payload.commandId }; },
    abort: async (ctx) => { serviceCalls.push(["abort", ctx]); return { ok: true }; },
    respond: async (ctx, payload) => { serviceCalls.push(["respond", ctx, payload]); return { ok: true }; },
    queuedInput: async (ctx, payload) => { serviceCalls.push(["queuedInput", ctx, payload]); return { ok: true }; },
  };
  const extraCalls = [];
  const unregister = registerPetIpcHandlers({
    ipcMain,
    controller: h.controller,
    commandService,
    getPetWebContents: () => [h.petWindow.webContents],
    extraHandlers: {
      activateNotification: (request) => { extraCalls.push(["activateNotification", request]); return { ok: true }; },
      dismissNotification: (request) => { extraCalls.push(["dismissNotification", request]); return { ok: true }; },
      retry: (request) => { extraCalls.push(["retry", request]); return { ok: true }; },
    },
  });
  for (const [name, channel] of Object.entries(PET_IPC_CHANNELS)) {
    if (name === "event") continue;
    assert.equal(handlers.has(channel), true, `missing handler ${channel}`);
  }
  assert.equal([...handlers.keys()].some((channel) => /approval/i.test(channel)), false);

  const untrustedEvent = { sender: {}, senderFrame: { frameTreeNodeId: 77 } };
  assert.equal((await handlers.get(PET_IPC_CHANNELS.snapshot)(untrustedEvent, {})).code, "UNTRUSTED_CALLER");
  const trustedEvent = { sender: h.petWindow.webContents, senderFrame: { frameTreeNodeId: 77 } };

  const snapshot = await handlers.get(PET_IPC_CHANNELS.snapshot)(trustedEvent, { historyQuery: { limit: 20 } });
  assert.equal(snapshot.ok, true);
  assert.equal(snapshot.pet.sessionId, "s1");
  assert.equal(serviceCalls.at(-1)[0], "snapshot");
  assert.equal(serviceCalls.at(-1)[1].caller, "pet");
  assert.equal(serviceCalls.at(-1)[1].sessionId, "s1");
  assert.equal(serviceCalls.at(-1)[1].generation, 5);

  const wrongSession = await handlers.get(PET_IPC_CHANNELS.prompt)(trustedEvent, { sessionId: "s2", text: "x" });
  assert.equal(wrongSession.code, "SESSION_NOT_BOUND");
  const prompt = await handlers.get(PET_IPC_CHANNELS.prompt)(trustedEvent, { text: "hi", commandId: "c1" });
  assert.equal(prompt.ok, true);
  assert.equal(serviceCalls.at(-1)[0], "submit");
  assert.equal(serviceCalls.at(-1)[1].caller, "pet");
  assert.equal(serviceCalls.at(-1)[2].submitMethod, "pet");

  await handlers.get(PET_IPC_CHANNELS.respond)(trustedEvent, { commandId: "c", attentionId: "a", response: "ok" });
  assert.equal(serviceCalls.at(-1)[0], "respond");
  await handlers.get(PET_IPC_CHANNELS.abort)(trustedEvent, {});
  assert.equal(serviceCalls.at(-1)[0], "abort");
  await handlers.get(PET_IPC_CHANNELS.queuedInput)(trustedEvent, { inputId: "q1", action: "cancel" });
  assert.equal(serviceCalls.at(-1)[0], "queuedInput");
  h.hooks.pickImages = async () => ({ ok: true, images: [{ data: "abc", mimeType: "image/png" }] });
  const picked = await handlers.get(PET_IPC_CHANNELS.pickImages)(trustedEvent, {});
  assert.equal(picked.ok, true);
  assert.deepEqual(picked.images, [{ data: "abc", mimeType: "image/png" }]);

  const switched = await handlers.get(PET_IPC_CHANNELS.switchSession)(trustedEvent, { sessionId: "s1" });
  assert.equal(switched.ok, true);
  assert.equal(switched.changed, false);
  assert.equal((await handlers.get(PET_IPC_CHANNELS.activateNotification)(trustedEvent, { sessionId: "s1" })).ok, true);
  assert.equal((await handlers.get(PET_IPC_CHANNELS.dismissNotification)(trustedEvent, { id: "n1" })).ok, true);
  assert.equal((await handlers.get(PET_IPC_CHANNELS.retry)(trustedEvent, { sessionId: "s1" })).ok, true);
  assert.deepEqual(extraCalls.map(([name]) => name), ["activateNotification", "dismissNotification", "retry"]);

  await handlers.get(PET_IPC_CHANNELS.setExpanded)(trustedEvent, { expanded: true });
  assert.equal(h.controller.state, PET_STATE.PET_EXPANDED);
  await handlers.get(PET_IPC_CHANNELS.setPinned)(trustedEvent, { pinned: true });
  assert.equal(h.controller.pinned, true);
  await handlers.get(PET_IPC_CHANNELS.setMenuState)(trustedEvent, { state: { menuOpen: true } });
  assert.equal(h.controller.menuOpen, true);
  await handlers.get(PET_IPC_CHANNELS.setComposerState)(trustedEvent, { hasDraft: true, hasAttachments: false });
  assert.equal(h.controller.hasDraft, true);
  await handlers.get(PET_IPC_CHANNELS.setDnd)(trustedEvent, { dnd: true });
  assert.equal(h.controller.dnd, true);
  await handlers.get(PET_IPC_CHANNELS.moveBy)(trustedEvent, { dx: 1, dy: 2 });
  await handlers.get(PET_IPC_CHANNELS.setPosition)(trustedEvent, { x: 400, y: 300 });
  assert.equal(h.petWindow.getIconBounds().x, 400);
  await handlers.get(PET_IPC_CHANNELS.ackOnboarding)(trustedEvent, {});
  assert.equal(h.uiStore.onboardingVersion, PET_ONBOARDING_VERSION);
  await handlers.get(PET_IPC_CHANNELS.navigationDone)(trustedEvent, {});
  assert.equal(h.controller.notificationNav, false);
  await handlers.get(PET_IPC_CHANNELS.exit)(trustedEvent, {});
  assert.equal(h.controller.state, PET_STATE.NORMAL);

  unregister();
  assert.equal(handlers.size, 0);
});

test("openFullChat forwards full attention/message/tool/task notice and target to locateInMainChat", async () => {
  const h = createHarness();
  await h.controller.enter();
  h.locateCalls.length = 0;
  const result = await h.controller.openFullChat({
    reason: "complex-attention",
    sessionId: "s1",
    attentionId: "att-1",
    messageId: "m-1",
    toolCallId: "tc-1",
    targetId: "td-1",
    taskId: "task-1",
    target: { messageId: "m-1" },
  });
  assert.equal(result.ok, true);
  assert.equal(h.controller.state, PET_STATE.NORMAL);
  assert.equal(h.locateCalls.length, 1);
  const call = h.locateCalls[0];
  assert.equal(call.id, "s1");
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
  assert.equal(call.notice.target.sessionId, "s1");
  assert.equal(call.meta.fromPet, true);
  assert.equal(call.meta.notice.attentionId, "att-1");
  assert.equal(call.meta.target.attentionId, "att-1");
});

test("handleNotificationTarget drives Pet binding/expansion without emitting a duplicate target or locate call", async () => {
  const h = createHarness();
  h.addContext({ sessionId: "s2", mode: "prep", generation: 3, panelOpen: true, foundryAvailable: true });
  await h.controller.enter();
  h.locateCalls.length = 0;
  const beforeTargets = h.petEvents.filter((event) => event.type === "notification_target").length;
  const bound = await h.controller.handleNotificationTarget({
    sessionId: "s2",
    key: "task:t2:completed",
    kind: "completed",
    taskId: "t2",
    target: { sessionId: "s2", taskId: "t2", key: "task:t2:completed", kind: "completed", replyKey: "r2" },
  }, { caller: "pet" });
  assert.equal(bound.ok, true);
  assert.equal(bound.action, "pet-bound");
  assert.equal(h.controller.sessionId, "s2");
  assert.equal(h.controller.state, PET_STATE.PET_EXPANDED);
  assert.equal(h.locateCalls.length, 0);
  assert.equal(h.petEvents.filter((event) => event.type === "notification_target").length, beforeTargets);
  assert.ok(h.petEvents.some((event) => event.type === "pet_snapshot" && event.sessionId === "s2"));

  h.addContext({ sessionId: "s3", mode: "prep", generation: 3, panelOpen: false, foundryAvailable: false });
  const exited = await h.controller.handleNotificationTarget({
    sessionId: "s3",
    key: "task:t3:completed",
    kind: "completed",
    taskId: "t3",
  }, { caller: "pet" });
  assert.equal(exited.ok, true);
  assert.equal(exited.action, "exited-to-main");
  assert.equal(h.controller.state, PET_STATE.NORMAL);
  assert.equal(h.locateCalls.length, 0);
  assert.equal(h.petEvents.filter((event) => event.type === "notification_target").length, beforeTargets);
});
