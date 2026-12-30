import assert from "node:assert/strict";
import test from "node:test";

import { createMainBrowserAdapter } from "../src/main/main-browser-adapter.js";
import { BrowserCookieMemory } from "../src/main/browser-session-store.js";
import { READER_CONTENT_CHANNEL, STATE } from "../src/main/panel-surface-controller.js";

const BOUNDS = { x: 462, y: 36, width: 1052, height: 884 };

class FakeEmitter {
  constructor() { this.listeners = new Map(); }
  on(name, fn) {
    if (!this.listeners.has(name)) this.listeners.set(name, []);
    this.listeners.get(name).push(fn);
    return this;
  }
  once(name, fn) {
    const wrapped = (...args) => { this.off(name, wrapped); fn(...args); };
    return this.on(name, wrapped);
  }
  off(name, fn) {
    const list = this.listeners.get(name);
    if (!list) return this;
    this.listeners.set(name, list.filter((item) => item !== fn));
    return this;
  }
  emit(name, ...args) {
    for (const fn of [...(this.listeners.get(name) ?? [])]) fn(...args);
    return true;
  }
}

function stateForUrl(url, profileId) {
  let parsed;
  try { parsed = new URL(url); } catch { parsed = new URL("https://invalid.example/"); }
  const isMt = String(profileId) === "mtcompat" || /\/user-files\/compat/.test(parsed.pathname);
  if (isMt) {
    return {
      url: hrefOf(url),
      path: parsed.pathname,
      title: "ArcaneMap",
      hasGame: true,
      mtReady: true,
      hasMtAgentRuntime: false,
      detected: false,
      ready: true,
      gm: true,
      user: "DM",
      world: "w",
      runtimeReady: false,
    };
  }
  const isGame = parsed.pathname.replace(/\/+$/, "") === "/game";
  return {
    url: hrefOf(url),
    path: parsed.pathname,
    title: "Foundry Virtual Tabletop",
    hasGame: isGame,
    mtReady: false,
    hasMtAgentRuntime: false,
    detected: true,
    ready: isGame,
    gm: isGame,
    user: isGame ? "GM" : null,
    world: isGame ? "world" : null,
    runtimeReady: isGame,
    hasJoinForm: parsed.pathname.includes("/join"),
    hasSetup: parsed.pathname.includes("/setup"),
  };
}

function hrefOf(value) {
  try { return new URL(value).href; } catch { return String(value); }
}

let seq = 0;
function fakeFoundryView(options) {
  const calls = { loads: [], files: [], execute: [], filesList: [] };
  const view = {
    id: ++seq,
    visible: null,
    bounds: null,
    destroyed: false,
    crashed: false,
    calls,
    setVisible(value) { view.visible = Boolean(value); },
    setBounds(bounds) { view.bounds = { ...bounds }; calls.bounds = { ...bounds }; },
    webContents: null,
  };
  const jar = new Map();
  let currentUrl = "about:blank";
  const emitter = new FakeEmitter();
  const contents = {
    id: ++seq,
    session: {
      cookies: {
        async get({ url, name }) {
          const entry = jar.get(`${url}|${name}`);
          return entry ? [{ name: entry.name, value: entry.value, expirationDate: entry.expirationDate }] : [];
        },
        async set(entry) {
          jar.set(`${entry.url}|${entry.name}`, { ...entry });
        },
        async remove(url, name) {
          return jar.delete(`${url}|${name}`);
        },
      },
    },
    isDestroyed: () => view.destroyed === true,
    isCrashed: () => view.crashed === true,
    getURL: () => currentUrl,
    openDevTools: () => {},
    on: (name, fn) => { emitter.on(name, fn); return contents; },
    once: (name, fn) => { emitter.once(name, fn); return contents; },
    off: (name, fn) => { emitter.off(name, fn); return contents; },
    emit: (name, ...args) => emitter.emit(name, ...args),
    async loadURL(url) {
      calls.loads.push(url);
      currentUrl = url;
      emitter.emit("did-start-loading");
      emitter.emit("did-start-navigation", {}, url, false, true);
      emitter.emit("did-stop-loading");
      return undefined;
    },
    async loadFile(file, loadOptions = {}) {
      calls.files.push({ file, query: loadOptions.query ?? null });
      currentUrl = `file://${file}`;
      emitter.emit("did-finish-load");
      return undefined;
    },
    async executeJavaScript(code) {
      calls.execute.push(code);
      if (/document\.getElementById\(['"]reader-scroll['"]\)/.test(code) && /scrollTop\s*=\s*\d+/.test(code)) return true;
      if (/document\.getElementById\(['"]reader-scroll['"]\)/.test(code)) return options.readerScrollTop ?? 0;
      if (code.includes("window.game?.user?.isGM")) return currentUrl.includes("/game");
      if (code.includes("window.game") || code.includes("document.title")) {
        const profileId = options.profileFor?.(currentUrl);
        return options.stateForUrl?.(currentUrl, profileId) ?? stateForUrl(currentUrl, profileId);
      }
      if (code.includes("__MT_AGENT_RUNTIME_SOURCE__")) return { source: null, handle: false };
      return true;
    },
  };
  view.webContents = contents;
  view.close = () => { view.destroyed = true; };
  contents.close = () => { view.destroyed = true; emitter.emit("destroyed"); };
  view.simulateNavigate = (url) => {
    currentUrl = url;
    emitter.emit("did-start-navigation", {}, url, false, true);
  };
  view.simulateCrash = (reason = "crashed") => {
    view.crashed = true;
    emitter.emit("render-process-gone", {}, { reason });
  };
  view.simulateScroll = (top) => { options.readerScrollTop = top; };
  return view;
}

function fakeReaderView() {
  const view = {
    id: ++seq,
    visible: null,
    bounds: null,
    sent: [],
    scrollTop: 0,
    destroyed: false,
    loads: 0,
    setVisible(value) { view.visible = Boolean(value); },
    setBounds(bounds) { view.bounds = { ...bounds }; },
    webContents: {
      isDestroyed: () => view.destroyed === true,
      isCrashed: () => false,
      send: (channel, payload) => view.sent.push({ channel, payload }),
      setIgnoreMouseEvents: (value) => { view.ignoreMouse = Boolean(value); },
      async executeJavaScript(code) {
        if (/scrollTop/.test(code)) return view.scrollTop;
        return true;
      },
    },
  };
  return view;
}

function makeHarness(overrides = {}) {
  const events = [];
  const focusEvents = [];
  const notes = [];
  const rereads = [];
  const navigationRows = {};
  const viewCalls = { created: 0, destroyed: 0 };
  const foundryViews = [];
  const readerViews = [];
  const permissionPolicy = {
    pending: new Map(),
    snapshots: [],
    cancelled: [],
    cleared: [],
    pendingRequestsFor: (sessionId) => permissionPolicy.pending.get(sessionId) ?? [],
    emitPendingSnapshot: (sessionId) => { permissionPolicy.snapshots.push(sessionId); return 0; },
    cancelPending: (reason, options = {}) => { permissionPolicy.cancelled.push({ reason, sessionId: options.sessionId }); },
    clearSessionGrants: (reason, options = {}) => { permissionPolicy.cleared.push({ reason, sessionId: options.sessionId }); },
  };
  const display = {
    pending: new Map(),
    snapshots: [],
    cancelled: [],
    pendingForSession: (sessionId) => display.pending.get(sessionId) ?? [],
    emitPendingSnapshot: (sessionId) => { display.snapshots.push(sessionId); return 0; },
    cancelSession: (sessionId, reason) => { display.cancelled.push({ sessionId, reason }); },
    cancelAll: (reason) => { display.cancelled.push({ sessionId: null, reason }); },
  };
  const window = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    getContentSize: () => [1520, 920],
    contentView: {
      children: [],
      addChildView(view) { this.children.push(view); },
      removeChildView(view) { this.children = this.children.filter((child) => child !== view); },
    },
  };
  const navigation = {
    rows: navigationRows,
    get(id) { return { ...(navigationRows[id] ?? {}) }; },
    patch(id, change) {
      navigationRows[id] = { ...(navigationRows[id] ?? {}), ...change };
      return navigationRows[id];
    },
  };
  const cookies = new BrowserCookieMemory({
    load: () => ({ "https://legacy.example": { name: "session", value: "legacy-cookie", expirationDate: 123 } }),
  });
  const adapter = createMainBrowserAdapter({
    getWindow: () => window,
    computeLayout: () => ({ bounds: BOUNDS, chatWidth: 456, gutter: 6 }),
    emit: (event) => events.push(event),
    createWebContentsView: () => {
      viewCalls.created += 1;
      const view = fakeFoundryView({
        profileFor: (url) => adapter?.resolveExplicitProfile?.(url)?.id,
        stateForUrl: overrides.stateForUrl,
      });
      foundryViews.push(view);
      return view;
    },
    detachView: (view) => {
      viewCalls.destroyed += 1;
      window.contentView.removeChildView(view);
      view.close?.();
    },
    cookies,
    navigation,
    panelProfileOverrides: overrides.panelProfileOverrides ?? { resolve: () => null },
    getPermissions: () => ({ policy: permissionPolicy, display }),
    readNote: async (sessionId, rawPath) => {
      notes.push([sessionId, rawPath]);
      return {
        name: rawPath.split("/").pop(),
        text: `# ${sessionId} ${rawPath}`,
        truncated: false,
        absolute: `/abs/${sessionId}/${rawPath}`,
        baseDir: `/abs/${sessionId}`,
      };
    },
    rereadNote: async (sessionId, absolute, baseDir) => {
      rereads.push([sessionId, absolute, baseDir]);
      return { name: "reread.md", text: `reread ${sessionId}`, absolute, baseDir };
    },
    createReaderView: () => {
      const view = fakeReaderView();
      readerViews.push(view);
      return view;
    },
    destroyReaderView: (view) => { view.destroyed = true; },
    getTheme: () => "light",
    getLocale: () => "en-US",
    getTaskState: () => null,
    isPetBound: () => false,
    isSessionAlive: () => true,
    isSessionForeground: overrides.isSessionForeground ?? null,
    onBackgroundRequest: (event) => focusEvents.push(event),
    onPanelProfile: (event) => events.push(event),
    legacyPanelTarget: () => overrides.legacyPanelTarget ?? "https://legacy-global.example/game",
    allowLegacyPanelTargetFallback: overrides.allowLegacyPanelTargetFallback ?? false,
    mtRuntimeSource: { source: "(async (action, args) => ({ action }))", origin: "bundled", file: "bundled.js" },
    log: () => {},
    createWebContentsViewOverride: null,
  });
  return {
    adapter,
    window,
    events,
    focusEvents,
    notes,
    rereads,
    navigationRows,
    navigation,
    permissionPolicy,
    display,
    foundryViews,
    readerViews,
    viewCalls,
    cookies,
  };
}

test("sessions own isolated hidden views, runtimes and lobby clients without projecting background work", async () => {
  const h = makeHarness();
  await h.adapter.activateSession("A");
  const openedA = await h.adapter.openFoundry("A", "https://a.example/game");
  assert.equal(openedA.ok, true);
  const viewA = h.adapter.manager.getViewForSession("A");
  assert.ok(viewA);
  assert.equal(viewA.visible, true);
  assert.equal(viewA.bounds.y, 36);
  assert.ok(viewA.bounds.width > 0 && viewA.bounds.height > 0);
  const ctxA = h.adapter.manager.getContext("A");
  assert.ok(ctxA.runtime);
  assert.equal(ctxA.lobbyClient, null);
  assert.equal(ctxA.permissionOrigin, "https://a.example");

  // Background B open happens in its own hidden view and never touches A's projection.
  const openedB = await h.adapter.openFoundry("B", "https://arcanemap.cn/user-files/compat/lobby.html");
  assert.equal(openedB.ok, true);
  const viewB = h.adapter.manager.getViewForSession("B");
  const ctxB = h.adapter.manager.getContext("B");
  assert.ok(viewB && viewB !== viewA);
  assert.equal(viewB.visible, false, "background open stays hidden");
  assert.equal(viewA.visible, true, "A keeps its projection");
  assert.equal(ctxB.runtime !== ctxA.runtime, true, "runtimes are per session");
  assert.ok(ctxB.lobbyClient, "mtcompat session owns its lobby client");
  assert.equal(ctxA.lobbyClient, null);
  assert.equal(ctxA.lastUrl, "https://a.example/game");
  assert.ok(ctxB.lastUrl.startsWith("https://arcanemap.cn/"));
  assert.equal(h.adapter.projector.activeSessionId, "A");
  assert.equal(h.adapter.manager.currentGeneration("A"), ctxA.generation);
  assert.equal(h.adapter.manager.currentGeneration("B"), ctxB.generation);

  // Per-session runtime source and worldInfo state are isolated.
  assert.equal(ctxA.runtimeSourceState.origin, "bundled");
  assert.equal(ctxB.runtimeSourceState.origin, "bundled");
  ctxA.worldInfoState = { id: "world-a" };
  assert.equal(ctxB.worldInfoState, null);
  assert.equal(h.adapter.worldInfoFor("A"), null);
  assert.equal(h.adapter.worldInfoFor("B"), null);
});

test("projector reuses the session's own view, loads foundry-empty only for new sessions, and close only hides", async () => {
  const h = makeHarness();
  await h.adapter.activateSession("A");
  const opened = await h.adapter.topbarAction({ action: "open", sessionId: "A" });
  assert.equal(opened.ok, true);
  const viewA = h.adapter.manager.getViewForSession("A");
  assert.ok(viewA);
  assert.equal(viewA.visible, true);
  assert.equal(viewA.calls.files.some((item) => item.file.endsWith("foundry-empty.html")), true);
  assert.equal(viewA.calls.loads.length, 0, "empty session never navigates to another world");
  assert.equal(h.adapter.projector.state, STATE.FOUNDRY);

  const closed = await h.adapter.topbarAction({ action: "close", sessionId: "A" });
  assert.equal(closed.ok, true);
  assert.equal(viewA.visible, false);
  assert.equal(h.adapter.manager.getContext("A") !== null, true, "closing keeps Foundry alive");
  const filesBefore = viewA.calls.files.length;
  const reopened = await h.adapter.topbarAction({ action: "open", sessionId: "A" });
  assert.equal(reopened.ok, true);
  assert.equal(h.adapter.manager.getViewForSession("A"), viewA, "reopen reuses the same view");
  assert.equal(viewA.calls.files.length, filesBefore, "reopen does not reload the empty page");
  assert.equal(viewA.visible, true);

  // New session B has no URL and no inherited legacy target.
  await h.adapter.activateSession("B");
  assert.equal(h.adapter.projector.state, STATE.CLOSED, "B starts with no panel");
  const openedB = await h.adapter.topbarAction({ action: "open", sessionId: "B" });
  assert.equal(openedB.ok, true);
  const viewB = h.adapter.manager.getViewForSession("B");
  assert.ok(viewB && viewB !== viewA);
  assert.equal(viewB.calls.files.some((item) => item.file.endsWith("foundry-empty.html")), true);
  assert.equal(viewB.calls.loads.length, 0, "no legacy panel-target fallback for a new session");
  assert.equal(viewA.visible, false, "A hidden after switching");
  assert.equal(viewB.visible, true);
});

test("reader is single-instance across sessions, restores full snapshot/scrollTop without reread or reload", async () => {
  const h = makeHarness();
  await h.adapter.activateSession("A");
  const openedA = await h.adapter.handleMdReader("notes/a.md", {});
  assert.equal(openedA.ok, true);
  assert.equal(h.readerViews.length, 1);
  const reader = h.readerViews[0];
  assert.equal(h.notes.length, 1);
  assert.equal(h.notes[0][0], "A");
  assert.equal(h.adapter.manager.panelState("A").readerSnapshot.rawPath, "notes/a.md");
  reader.scrollTop = 120;

  await h.adapter.activateSession("B");
  assert.equal(reader.visible, false);
  assert.equal(h.adapter.manager.panelState("A").readerSnapshot.scrollTop, 120);
  assert.equal(h.adapter.projector.state, STATE.CLOSED);

  const openedB = await h.adapter.handleMdReader("notes/b.md", { sessionId: "B" });
  assert.equal(openedB.ok, true);
  assert.equal(h.notes.length, 2);
  assert.equal(h.notes[1][0], "B");
  assert.equal(h.readerViews.length, 1, "reader view is reused");
  reader.scrollTop = 7;

  const notesBefore = h.notes.length;
  const rereadsBefore = h.rereads.length;
  await h.adapter.activateSession("A");
  assert.equal(h.notes.length, notesBefore, "switching never re-reads disk");
  assert.equal(h.rereads.length, rereadsBefore);
  assert.equal(h.readerViews.length, 1);
  assert.equal(reader.visible, true);
  assert.equal(h.adapter.manager.panelState("B").readerSnapshot.scrollTop, 7);
  const snapshotA = h.adapter.manager.panelState("A").readerSnapshot;
  assert.equal(snapshotA.rawPath, "notes/a.md");
  assert.equal(snapshotA.payload.text, "# A notes/a.md");
  assert.equal(snapshotA.absolute, "/abs/A/notes/a.md");
  assert.equal(snapshotA.baseDir, "/abs/A");
  assert.equal(snapshotA.scrollTop, 120);
  const content = reader.sent.filter((item) => item.channel === READER_CONTENT_CHANNEL).at(-1);
  assert.equal(content.payload.path, "notes/a.md");
  assert.equal(content.payload.scrollTop, 120);
});

test("loading, download, media, pointer and navigation listeners are bound to captured sessionId/generation", async () => {
  const h = makeHarness();
  await h.adapter.activateSession("A");
  await h.adapter.openFoundry("A", "https://a.example/game");
  const view = h.adapter.manager.getViewForSession("A");
  const context = h.adapter.manager.getContext("A");
  const generation = context.generation;

  view.webContents.emit("did-start-loading");
  assert.equal(context.loadingCount, 1);
  view.webContents.emit("did-stop-loading");
  assert.equal(context.loadingCount, 0);

  let downloadDone = null;
  view.webContents.emit("will-download", {}, {
    once(name, fn) { if (name === "done") downloadDone = fn; },
    getState: () => "progressing",
  });
  assert.equal(context.downloads.size, 1);
  downloadDone?.();
  assert.equal(context.downloads.size, 0);

  view.webContents.emit("media-started-playing");
  assert.equal(context.mediaPlaying, true);
  view.webContents.emit("media-paused");
  assert.equal(context.mediaPlaying, false);

  view.webContents.emit("before-mouse-event", {}, { type: "mouseDown" });
  const pointer = h.events.filter((event) => event.type === "panel_pointer").at(-1);
  assert.equal(pointer.sessionId, "A");
  assert.equal(pointer.generation, generation);

  view.simulateNavigate("https://other.example/game");
  assert.equal(context.lastUrl, "https://other.example/game");
  assert.equal(h.navigationRows.A.lastPanelUrl, "https://other.example/game");
  assert.equal(context.generation, generation, "navigation does not recreate the view generation");

  // A stale captured generation cannot emit events after crash/replacement.
  const oldPointer = h.events.length;
  view.simulateCrash("crashed");
  await new Promise((resolve) => setTimeout(resolve, 0));
  await h.adapter.manager.idle();
  const rebuilt = h.adapter.manager.getContext("A");
  assert.ok(rebuilt);
  assert.notEqual(rebuilt.generation, generation);
  assert.equal(rebuilt.view !== view, true);
  const stalePointerBefore = h.events.filter((event) => event.type === "panel_pointer").length;
  view.webContents.emit("before-mouse-event", {}, { type: "mouseDown" });
  assert.equal(h.events.filter((event) => event.type === "panel_pointer").length, stalePointerBefore);
  assert.ok(h.events.length >= oldPointer);
});

test("permissions resolve sessions, pending snapshots and background notices per session", async () => {
  const h = makeHarness();
  h.permissionPolicy.pending.set("A", [{ requestId: "p-a", sessionId: "A" }]);
  h.display.pending.set("A", [{ requestId: "d-a", sessionId: "A" }]);
  h.permissionPolicy.pending.set("B", [{ requestId: "p-b", sessionId: "B" }]);
  await h.adapter.activateSession("A");
  await h.adapter.openFoundry("A", "https://a.example/game");
  await h.adapter.openFoundry("B", "https://b.example/game");
  const viewA = h.adapter.manager.getViewForSession("A");
  const viewB = h.adapter.manager.getViewForSession("B");

  assert.deepEqual(h.adapter.resolvePermissionSession(viewA.webContents), {
    sessionId: "A",
    generation: h.adapter.manager.generationFor("A"),
    origin: "https://a.example",
  });
  assert.deepEqual(h.adapter.resolvePermissionSession(viewB.webContents), {
    sessionId: "B",
    generation: h.adapter.manager.generationFor("B"),
    origin: "https://b.example",
  });
  const listed = h.adapter.listPermissionSessions();
  assert.deepEqual(listed.map((entry) => [entry.sessionId, entry.origin]).sort(), [
    ["A", "https://a.example"],
    ["B", "https://b.example"],
  ]);
  assert.equal(h.adapter.resolvePermissionSession({ id: 999 }), null);

  assert.equal(h.adapter.isSessionForeground("A"), true);
  assert.equal(h.adapter.isSessionForeground("B"), false);
  const genA = h.adapter.manager.generationFor("A");
  const genB = h.adapter.manager.generationFor("B");
  const statusA = h.events.filter((event) => event.type === "panel_status" && event.sessionId === "A").at(-1);
  assert.deepEqual(statusA.pendingPermissionRequests, [{ requestId: "p-a", sessionId: "A", generation: genA }]);
  assert.deepEqual(statusA.pendingDisplayRequests, [{ requestId: "d-a", sessionId: "A", generation: genA }]);

  await h.adapter.activateSession("B");
  assert.equal(h.permissionPolicy.snapshots.at(-1), "B");
  assert.equal(h.display.snapshots.at(-1), "B");
  const statusB = h.events.filter((event) => event.type === "panel_status" && event.sessionId === "B").at(-1);
  assert.deepEqual(statusB.pendingPermissionRequests, [{ requestId: "p-b", sessionId: "B", generation: genB }]);
  assert.deepEqual(statusB.pendingDisplayRequests, []);

  h.adapter.handleBackgroundRequest({ type: "permission_request", sessionId: "A", requestId: "p-a" });
  assert.equal(h.focusEvents.at(-1).sessionId, "A");
  assert.equal(h.focusEvents.at(-1).generation, genA);
  const backgroundNotice = h.events.find((event) => event.type === "background_permission_request");
  assert.equal(backgroundNotice.sessionId, "A");
  assert.equal(backgroundNotice.generation, genA);
  assert.equal(backgroundNotice.background, true);

  // Navigation cancels/clears only the owning session's pending permissions.
  h.permissionPolicy.cleared.length = 0;
  const viewAContext = h.adapter.manager.getContext("A");
  h.adapter.manager.noteNavigation("A", { generation: viewAContext.generation, url: "https://a2.example/game" });
  assert.ok(h.permissionPolicy.cleared.some((entry) => entry.sessionId === "A"));
  assert.equal(h.permissionPolicy.cleared.some((entry) => entry.sessionId === "B"), false);
});

test("topbar/md IPC requests reject stale session/generation and lastPanelUrl is per-session navigation", async () => {
  const h = makeHarness();
  await h.adapter.activateSession("A");
  const genA = h.adapter.manager.generationFor("A");
  const mismatched = await h.adapter.topbarAction({ action: "open", sessionId: "B", generation: genA });
  assert.equal(mismatched.ok, false);
  assert.equal(mismatched.code, "SESSION_MISMATCH");
  const stale = await h.adapter.topbarAction({ action: "open", sessionId: "A", generation: genA + 10 });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, "STALE_GENERATION");
  const staleReader = await h.adapter.handleMdReader("notes/x.md", { sessionId: "A", generation: genA + 10 });
  assert.equal(staleReader.ok, false);
  assert.equal(staleReader.code, "STALE_GENERATION");

  await h.adapter.openFoundry("A", "https://a.example/game");
  await h.adapter.openFoundry("B", "https://b.example/game");
  assert.equal(h.navigationRows.A.lastPanelUrl, "https://a.example/game");
  assert.equal(h.navigationRows.B.lastPanelUrl, "https://b.example/game");

  // Same-origin page reuse contract: no second loadURL and no credential reset.
  const viewA = h.adapter.manager.getViewForSession("A");
  const loadsBefore = viewA.calls.loads.length;
  const reused = await h.adapter.openFoundry("A", "https://a.example/game");
  assert.equal(reused.ok, true);
  assert.equal(reused.reused, true);
  assert.equal(viewA.calls.loads.length, loadsBefore, "same-origin idempotent open does not refresh");

  // Cross-origin open navigates in A's own view and persists A's new target only.
  await h.adapter.openFoundry("A", "https://a2.example/game");
  assert.equal(viewA.calls.loads.length, loadsBefore + 1);
  assert.equal(h.navigationRows.A.lastPanelUrl, "https://a2.example/game");
  assert.equal(h.navigationRows.B.lastPanelUrl, "https://b.example/game");

  // Explicit legacy migration is the only way panel-target.json reaches a session.
  await h.adapter.activateSession("C");
  assert.equal(h.adapter.manager.lastUrlFor("C"), null);
  assert.equal(h.adapter.migrateLegacyPanelTarget("C"), true);
  assert.equal(h.navigationRows.C.lastPanelUrl, "https://legacy-global.example/game");
  assert.equal(h.adapter.manager.lastUrlFor("C"), "https://legacy-global.example/game");

  // Cookie memory compatibility: old foundry-sessions.json entries hydrate.
  assert.equal(h.cookies.get("https://legacy.example")?.entry.value, "legacy-cookie");
});

test("deleting a session tombstones and destroys only that space; disposeAll cleans the rest", async () => {
  const h = makeHarness();
  await h.adapter.activateSession("A");
  await h.adapter.openFoundry("A", "https://a.example/game");
  await h.adapter.openFoundry("B", "https://b.example/game");
  const viewA = h.adapter.manager.getViewForSession("A");
  const viewB = h.adapter.manager.getViewForSession("B");
  assert.ok(viewA && viewB);

  const deleted = await h.adapter.deleteSession("A", "deleted");
  assert.equal(deleted.ok, true);
  assert.equal(viewA.destroyed, true);
  assert.equal(viewB.destroyed, false);
  assert.equal(h.adapter.manager.isTombstoned("A"), true);
  assert.equal(h.adapter.manager.hasContext("B"), true);
  assert.equal(h.adapter.projector.activeSessionId, null);
  const late = await h.adapter.manager.ensure("A", { fallbackUrl: "https://a.example/game" });
  assert.equal(late.ok, false);
  assert.equal(late.code, "SESSION_DELETED");
  const lateOpen = await h.adapter.openFoundry("A", "https://a.example/game");
  assert.equal(lateOpen.ok, false);
  assert.equal(lateOpen.code, "SESSION_DELETED");

  await h.adapter.disposeAll("exit");
  assert.equal(viewB.destroyed, true);
  assert.equal(h.adapter.manager.hasContext("B"), false);
});

test("window visibility and minimize control projection without destroying spaces", async () => {
  const h = makeHarness();
  await h.adapter.activateSession("A");
  await h.adapter.openFoundry("A", "https://a.example/game");
  const view = h.adapter.manager.getViewForSession("A");
  assert.equal(view.visible, true);
  h.adapter.setWindowVisible(false);
  assert.equal(view.visible, false);
  h.adapter.setWindowVisible(true);
  assert.equal(view.visible, true);
  h.adapter.handleWindowClosed();
  assert.equal(h.adapter.projector.activeSessionId, null);
  assert.equal(view.visible, false);
});

test("browser-session loadPage returns describePanel summaries, /join guidance and mtcompat login-in-progress", async () => {
  const h = makeHarness({
    stateForUrl: (url, profileId) => {
      const state = stateForUrl(url, profileId);
      if (
        profileId === "mtcompat"
        && /\/user-files\/compat\/(?:lobby|play)\.html/.test(state.path)
      ) {
        // Simulate an mtcompat page still waiting on Keycloak/world bootstrap.
        return {
          ...state,
          hasGame: false,
          mtReady: false,
          detected: false,
          ready: false,
          gm: false,
          world: null,
          runtimeReady: false,
        };
      }
      return state;
    },
  });
  await h.adapter.activateSession("A");
  const bindingA = h.adapter.manager.forSession("A");
  const joined = await bindingA.openMyFoundry("https://a.example/join");
  assert.equal(joined.ok, true);
  assert.ok(joined.summary, "foundry_open summary must be present on the manager path");
  assert.match(joined.summary, /panel at https:\/\/a\.example\/join/);
  assert.match(joined.summary, /If path is \/join, ask the user to select their GM account/);
  assert.match(joined.summary, /GM account and enter any world password directly in the Foundry panel/);

  const ensured = await h.adapter.manager.ensure("B", { fallbackUrl: "https://b.example/join" });
  assert.equal(ensured.ok, true);
  assert.ok(ensured.summary);
  assert.match(ensured.summary, /If path is \/join, ask the user to select their GM account/);

  await h.adapter.activateSession("C");
  const bindingC = h.adapter.manager.forSession("C");
  const game = await bindingC.openMyFoundry("https://c.example/game");
  assert.equal(game.ok, true);
  assert.ok(game.summary);
  assert.match(game.summary, /runtimeReady is true only after a GM has entered a ready \/game world/);
  const reused = await bindingC.openMyFoundry("https://c.example/game");
  assert.equal(reused.ok, true);
  assert.equal(reused.reused, true);
  assert.ok(reused.summary, "reuse path must also return a real summary");
  assert.match(reused.summary, /panel at https:\/\/c\.example\/game/);

  await h.adapter.activateSession("D");
  const bindingD = h.adapter.manager.forSession("D");
  const mtTarget = "https://arcanemap.cn/user-files/compat/lobby.html";
  const firstMt = await bindingD.openMyFoundry(mtTarget);
  assert.equal(firstMt.ok, true);
  assert.ok(firstMt.summary);
  assert.match(firstMt.summary, /profile mtcompat authenticates through Keycloak inside the panel/);
  const waiting = await bindingD.openMyFoundry(mtTarget);
  assert.equal(waiting.ok, true);
  assert.equal(waiting.reused, true);
  assert.ok(waiting.summary);
  assert.match(waiting.summary, /Keycloak login\/world bootstrap has not finished/);
  assert.match(waiting.summary, /no navigation was forced/);
  assert.match(waiting.summary, /never handle credentials through model tools/);
});

test("background notices carry session generation and pending snapshots stay complete", async () => {
  const h = makeHarness();
  await h.adapter.activateSession("A");
  await h.adapter.openFoundry("A", "https://a.example/game");
  await h.adapter.openFoundry("B", "https://b.example/game");
  const genA = h.adapter.manager.generationFor("A");
  const genB = h.adapter.manager.generationFor("B");
  h.permissionPolicy.pending.set("A", [{
    requestId: "p-a",
    sessionId: "A",
    permission: "media",
    mediaTypes: ["audio"],
    canPersist: true,
    origin: "https://a.example",
  }]);
  h.display.pending.set("A", [{
    requestId: "d-a",
    sessionId: "A",
    origin: "https://a.example",
    audioAvailable: true,
    sources: [{ id: "screen:1:0", name: "Screen 1", kind: "screen" }],
  }]);

  h.adapter.handleBackgroundRequest({
    type: "permission_request",
    sessionId: "B",
    requestId: "p-b",
    permission: "media",
    mediaTypes: ["audio"],
    canPersist: true,
    origin: "https://b.example",
  });
  const focus = h.focusEvents.at(-1);
  assert.equal(focus.sessionId, "B");
  assert.equal(focus.generation, genB);
  assert.equal(focus.background, true);
  assert.equal(focus.requestId, "p-b");
  assert.deepEqual(focus.mediaTypes, ["audio"]);
  const permissionNotice = h.events.filter((event) => event.type === "background_permission_request").at(-1);
  assert.equal(permissionNotice.sessionId, "B");
  assert.equal(permissionNotice.generation, genB);
  assert.equal(permissionNotice.requestId, "p-b");
  assert.equal(permissionNotice.permission, "media");
  assert.equal(permissionNotice.canPersist, true);
  assert.equal(permissionNotice.background, true);

  h.adapter.handleBackgroundRequest({
    type: "display_source_request",
    sessionId: "B",
    requestId: "d-b",
    origin: "https://b.example",
    audioAvailable: true,
    sources: [{ id: "screen:2:0", name: "Screen 2", kind: "screen" }],
  });
  const displayNotice = h.events.find((event) => event.type === "background_display_request");
  assert.equal(displayNotice.sessionId, "B");
  assert.equal(displayNotice.generation, genB);
  assert.equal(displayNotice.requestId, "d-b");
  assert.equal(displayNotice.background, true);
  assert.equal(displayNotice.sources[0].id, "screen:2:0");

  await h.adapter.activateSession("A");
  const statusA = h.events.filter((event) => event.type === "panel_status" && event.sessionId === "A").at(-1);
  assert.deepEqual(statusA.pendingPermissionRequests, [{
    requestId: "p-a",
    sessionId: "A",
    generation: genA,
    permission: "media",
    mediaTypes: ["audio"],
    canPersist: true,
    origin: "https://a.example",
  }]);
  assert.deepEqual(statusA.pendingDisplayRequests, [{
    requestId: "d-a",
    sessionId: "A",
    generation: genA,
    origin: "https://a.example",
    audioAvailable: true,
    sources: [{ id: "screen:1:0", name: "Screen 1", kind: "screen" }],
  }]);
});

test("switchSurface foundry lazily rebuilds a reader-preferred session whose space was reclaimed", async () => {
  const h = makeHarness();
  await h.adapter.activateSession("A");
  await h.adapter.openFoundry("A", "https://a.example/game");
  await h.adapter.handleMdReader("notes/a.md", { sessionId: "A" });
  assert.equal(h.adapter.projector.surface, "reader");
  await h.adapter.activateSession("B");
  // A is no longer projected; reclaim its Foundry context while keeping reader metadata.
  await h.adapter.manager.reclaim({ waterline: 0, idleMs: 0, now: Date.now() + 1 });
  assert.equal(h.adapter.manager.hasContext("A"), false);
  assert.equal(h.adapter.manager.lastUrlFor("A"), "https://a.example/game");

  await h.adapter.activateSession("A");
  const viewBefore = h.adapter.manager.getViewForSession("A");
  assert.equal(viewBefore, null);
  assert.equal(h.adapter.projector.surface, "reader");
  const loadsBefore = h.events.length;
  const switched = await h.adapter.topbarAction({ action: "switch", target: "foundry", sessionId: "A" });
  assert.equal(switched.ok, true);
  const view = h.adapter.manager.getViewForSession("A");
  assert.ok(view, "switchSurface must lazily rebuild Foundry from lastUrl");
  assert.equal(view.visible, true);
  assert.equal(view.calls.loads.includes("https://a.example/game"), true);
  assert.equal(h.adapter.projector.surface, "foundry");
  assert.equal(h.adapter.projector.state, STATE.FOUNDRY);
  assert.ok(h.events.length > loadsBefore);

  // A session that never had a target still reports the empty state and never loads.
  await h.adapter.activateSession("C");
  h.adapter.manager.updatePanelState("C", { panelOpen: true, preferredSurface: "reader" });
  h.adapter.manager.setReaderSnapshot("C", {
    rawPath: "notes/c.md",
    absolute: "/abs/C/notes/c.md",
    baseDir: "/abs/C",
    payload: { name: "c.md", text: "c", truncated: false },
    scrollTop: 0,
  });
  const empty = await h.adapter.topbarAction({ action: "switch", target: "foundry", sessionId: "C" });
  assert.equal(empty.ok, false);
  assert.equal(empty.empty, "foundry");
  assert.equal(h.adapter.manager.hasContext("C"), false);
});

test("crash rebuild restores projected Foundry panel visibility", async () => {
  const h = makeHarness();
  await h.adapter.activateSession("A");
  await h.adapter.openFoundry("A", "https://a.example/game");
  const viewA = h.adapter.manager.getViewForSession("A");
  assert.equal(viewA.visible, true);
  assert.equal(h.adapter.manager.projectedSessionId, "A");

  viewA.simulateCrash("crashed");
  await new Promise((resolve) => setTimeout(resolve, 0));
  await h.adapter.manager.idle();
  const rebuilt = h.adapter.manager.getContext("A");
  assert.ok(rebuilt);
  assert.equal(h.adapter.projector.activeSessionId, "A");
  assert.equal(h.adapter.manager.projectedSessionId, "A");
  assert.equal(rebuilt.view.visible, true, "rebuilt projected panel stays visible");
  assert.equal(h.adapter.projector.state, STATE.FOUNDRY);
});

test("rapid A→B→C activation is latest-wins when reader scroll captures resolve out of order", async () => {
  const h = makeHarness();
  await h.adapter.activateSession("A");
  await h.adapter.openFoundry("A", "https://a.example/game");
  await h.adapter.handleMdReader("notes/a.md", {});
  const reader = h.readerViews[0];
  assert.equal(h.adapter.projector.surface, "reader");
  await h.adapter.manager.openFoundry("B", { url: "https://b.example/game" });
  await h.adapter.manager.openFoundry("C", { url: "https://c.example/game" });
  h.adapter.manager.updatePanelState("B", { panelOpen: true, preferredSurface: "foundry" });
  h.adapter.manager.updatePanelState("C", { panelOpen: true, preferredSurface: "foundry" });

  const pending = [];
  reader.webContents.executeJavaScript = (code) => {
    if (/scrollTop\s*=\s*\d+/.test(code)) return Promise.resolve(true);
    if (/reader-scroll/.test(code)) {
      return new Promise((resolve) => {
        pending.push(() => resolve(456));
      });
    }
    return Promise.resolve(true);
  };
  const pendingB = h.adapter.activateSession("B");
  const pendingC = h.adapter.activateSession("C");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(pending.length, 2, "both activations await the live reader scroll capture");

  pending[1]();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(h.adapter.projector.activeSessionId, "C");
  assert.equal(h.adapter.manager.projectedSessionId, "C");
  pending[0]();
  const [resultB, resultC] = await Promise.all([pendingB, pendingC]);
  assert.equal(resultC.ok, true);
  assert.equal(resultB.ok, false);
  assert.equal(resultB.code, "ACTIVATION_SUPERSEDED");
  assert.equal(h.adapter.projector.activeSessionId, "C");
  assert.equal(h.adapter.manager.projectedSessionId, "C");
  assert.equal(h.adapter.projector.surface, "foundry");
  assert.equal(h.adapter.manager.getViewForSession("C").visible, true);
  assert.equal(h.adapter.manager.getViewForSession("B").visible, false);
  const status = h.events.filter((event) => event.type === "panel_status").at(-1);
  assert.equal(status.sessionId, "C");
  assert.equal(status.open, true);
  const profile = h.events.filter((event) => event.type === "panel_profile").at(-1);
  assert.equal(profile.sessionId, "C");
});

test("activateSession rechecks tombstone after a pending reader scroll capture", async () => {
  const h = makeHarness();
  await h.adapter.activateSession("A");
  await h.adapter.openFoundry("A", "https://a.example/game");
  await h.adapter.handleMdReader("notes/a.md", {});
  const reader = h.readerViews[0];
  const pending = [];
  reader.webContents.executeJavaScript = (code) => {
    if (/reader-scroll/.test(code)) {
      return new Promise((resolve) => pending.push(resolve));
    }
    return Promise.resolve(true);
  };
  const activatingB = h.adapter.activateSession("B");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(pending.length, 1);
  await h.adapter.deleteSession("B", "deleted");
  pending[0](50);
  const result = await activatingB;
  assert.equal(result.ok, false);
  assert.equal(result.code, "SESSION_DELETED");
  assert.equal(h.adapter.projector.activeSessionId, "A");
  assert.equal(h.adapter.manager.projectedSessionId, "A");
});

test("topbar reader to foundry switch captures live reader scroll before hiding", async () => {
  const h = makeHarness();
  await h.adapter.activateSession("A");
  await h.adapter.openFoundry("A", "https://a.example/game");
  const opened = await h.adapter.handleMdReader("notes/a.md", {});
  assert.equal(opened.ok, true);
  const reader = h.readerViews[0];
  assert.equal(h.adapter.projector.surface, "reader");
  assert.equal(h.adapter.manager.panelState("A").readerSnapshot.scrollTop, 0);

  reader.scrollTop = 333;
  const switched = await h.adapter.topbarAction({ action: "switch", target: "foundry", sessionId: "A" });
  assert.equal(switched.ok, true);
  assert.equal(h.adapter.projector.surface, "foundry");
  assert.equal(reader.visible, false);
  assert.equal(h.adapter.manager.panelState("A").readerSnapshot.scrollTop, 333, "live scroll captured before hiding reader");

  const sentBefore = reader.sent.filter((item) => item.channel === READER_CONTENT_CHANNEL).length;
  const restored = await h.adapter.topbarAction({ action: "switch", target: "reader", sessionId: "A" });
  assert.equal(restored.ok, true);
  assert.equal(h.adapter.projector.surface, "reader");
  assert.equal(reader.visible, true);
  const contents = reader.sent.filter((item) => item.channel === READER_CONTENT_CHANNEL);
  assert.ok(contents.length > sentBefore);
  assert.equal(contents.at(-1).payload.scrollTop, 333, "reader restore uses the live captured scroll");
});

test("adapter reloadFoundry recovers a crash-cooldown session and restores projection/panel status", async () => {
  const h = makeHarness();
  await h.adapter.activateSession("A");
  await h.adapter.openFoundry("A", "https://a.example/game");
  const view1 = h.adapter.manager.getViewForSession("A");
  assert.equal(view1.visible, true);

  view1.simulateCrash("crashed");
  await new Promise((resolve) => setTimeout(resolve, 0));
  await h.adapter.manager.idle();
  const view2 = h.adapter.manager.getViewForSession("A");
  assert.ok(view2 && view2 !== view1);
  assert.equal(view2.visible, true);

  view2.simulateCrash("crashed");
  await new Promise((resolve) => setTimeout(resolve, 0));
  await h.adapter.manager.idle();
  assert.equal(h.adapter.manager.snapshot("A").needsManualRetry, true);
  assert.equal(h.adapter.manager.projectedSessionId, null);
  assert.equal(h.adapter.manager.hasContext("A"), false);

  const eventsBefore = h.events.length;
  const reloaded = await h.adapter.reloadFoundry("A");
  assert.equal(reloaded.ok, true);
  assert.equal(reloaded.rebuilt, true);
  const recovered = h.adapter.manager.getContext("A");
  assert.ok(recovered);
  assert.equal(h.adapter.manager.snapshot("A").needsManualRetry, false);
  assert.equal(h.adapter.manager.projectedSessionId, "A");
  assert.equal(recovered.view.visible, true, "manual reload restores Foundry visibility");
  assert.equal(h.adapter.projector.activeSessionId, "A");
  const status = h.events.slice(eventsBefore).filter((event) => event.type === "panel_status").at(-1);
  assert.ok(status, "manual reload emits panel_status");
  assert.equal(status.sessionId, "A");
  assert.equal(status.generation, recovered.generation);
  assert.equal(status.open, true);
  assert.equal(status.surface, "foundry");

  const closed = await h.adapter.topbarAction({ action: "close", sessionId: "A" });
  assert.equal(closed.ok, true);
  assert.equal(recovered.view.visible, false);
  const opened = await h.adapter.topbarAction({ action: "open", sessionId: "A" });
  assert.equal(opened.ok, true);
  assert.equal(h.adapter.manager.getViewForSession("A"), recovered.view, "open reuses the recovered view");
  assert.equal(recovered.view.visible, true, "close/open never leaves an invisible existing view");
});

test("adapter reloadFoundry recovery respects projectionEpoch and does not steal another session", async () => {
  const h = makeHarness();
  await h.adapter.activateSession("A");
  await h.adapter.openFoundry("A", "https://a.example/game");
  const view1 = h.adapter.manager.getViewForSession("A");
  view1.simulateCrash("crashed");
  await new Promise((resolve) => setTimeout(resolve, 0));
  await h.adapter.manager.idle();
  const view2 = h.adapter.manager.getViewForSession("A");
  view2.simulateCrash("crashed");
  await new Promise((resolve) => setTimeout(resolve, 0));
  await h.adapter.manager.idle();
  assert.equal(h.adapter.manager.snapshot("A").needsManualRetry, true);
  assert.equal(h.adapter.manager.projectedSessionId, null);

  await h.adapter.activateSession("B");
  await h.adapter.openFoundry("B", "https://b.example/game");
  const viewB = h.adapter.manager.getViewForSession("B");
  assert.equal(h.adapter.projector.activeSessionId, "B");
  assert.equal(h.adapter.manager.projectedSessionId, "B");
  assert.equal(viewB.visible, true);

  const eventsBefore = h.events.length;
  const reloaded = await h.adapter.reloadFoundry("A");
  assert.equal(reloaded.ok, true);
  assert.equal(h.adapter.manager.snapshot("A").needsManualRetry, false);
  assert.equal(h.adapter.manager.projectedSessionId, "B");
  assert.equal(h.adapter.projector.activeSessionId, "B");
  assert.equal(h.adapter.manager.hasContext("A"), true);
  assert.equal(h.adapter.manager.getViewForSession("A").visible, false, "recovery must not steal B's projection");
  assert.equal(viewB.visible, true);
  const statusA = h.events.slice(eventsBefore).filter((event) => event.type === "panel_status" && event.sessionId === "A");
  assert.equal(statusA.length, 0, "inactive recovery must not emit panel_status for A");

  await h.adapter.activateSession("A");
  assert.equal(h.adapter.projector.activeSessionId, "A");
  assert.equal(h.adapter.manager.projectedSessionId, "A");
  assert.equal(h.adapter.manager.getViewForSession("A").visible, true, "switching back shows the recovered view");
});

test("adapter binding.openMyFoundry normalizes trusted mtcompat entry URLs to compat lobby", async () => {
  const h = makeHarness();
  await h.adapter.activateSession("A");
  const binding = h.adapter.manager.forSession("A");

  const opened = await binding.openMyFoundry("https://arcanemap.com/");
  assert.equal(opened.ok, true);
  assert.equal(opened.profile, "mtcompat");
  const view = h.adapter.manager.getViewForSession("A");
  assert.equal(view.calls.loads[0], "https://arcanemap.com/user-files/compat/lobby.html");

  const repeated = await binding.openMyFoundry("https://arcanemap.com/lobby.html?from=agent#top");
  assert.equal(repeated.ok, true);
  assert.equal(repeated.profile, "mtcompat");
  assert.equal(repeated.reused, true);
  assert.equal(view.calls.loads.length, 1, "normalized repeat lobby open reuses the existing mtcompat page");
});
