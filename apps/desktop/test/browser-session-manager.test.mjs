import assert from "node:assert/strict";
import test from "node:test";

import {
  BrowserSessionManager,
  DEFAULT_IDLE_MS,
  DEFAULT_VIEW_BOUNDS,
  DEFAULT_WATERLINE,
  LEASE_KINDS,
} from "../src/main/browser-session-manager.js";
import {
  BrowserCookieMemory,
  BrowserCredentialStore,
} from "../src/main/browser-session-store.js";

let nextWebContentsId = 100;

function fakeView({ sessionId, generation, profileId, defaultBounds }) {
  const view = {
    sessionId,
    generation,
    profileId,
    initialBounds: defaultBounds,
    bounds: null,
    boundsCalls: [],
    visible: null,
    visibilityCalls: [],
    muted: null,
    throttling: null,
    destroyed: false,
    crashed: false,
    sent: [],
    setVisible(value) {
      view.visible = Boolean(value);
      view.visibilityCalls.push(view.visible);
    },
    setBounds(value) {
      view.bounds = { ...value };
      view.boundsCalls.push({ ...value });
    },
    webContents: {
      id: ++nextWebContentsId,
      isDestroyed: () => view.destroyed,
      isCrashed: () => view.crashed,
      setAudioMuted: (value) => { view.muted = Boolean(value); },
      setBackgroundThrottling: (value) => { view.throttling = Boolean(value); },
      setIgnoreMouseEvents: (value) => { view.ignoreMouse = Boolean(value); },
      send: (channel, payload) => view.sent.push({ channel, payload }),
      close: () => { view.destroyed = true; },
    },
  };
  return view;
}

function harness(options = {}) {
  const clock = { t: options.start ?? 1_000_000 };
  const views = [];
  const runtimes = [];
  const lobbies = [];
  const loads = [];
  const events = [];
  const destroyed = [];
  const disposed = [];
  const destroyedInfo = [];
  const nav = [];
  const persisted = { ...(options.persisted ?? {}) };
  const taskStates = new Map();
  const pendingPermissions = {};
  const pendingDisplay = {};
  const manager = new BrowserSessionManager({
    now: () => clock.t,
    waterline: options.waterline ?? DEFAULT_WATERLINE,
    idleMs: options.idleMs ?? DEFAULT_IDLE_MS,
    crashRebuildCooldownMs: options.crashRebuildCooldownMs ?? 60_000,
    computeDefaultBounds: options.computeDefaultBounds,
    createView: (input) => {
      const view = fakeView(input);
      views.push(view);
      return view;
    },
    destroyView: (view, reason) => {
      view.destroyed = true;
      destroyed.push({ sessionId: view.sessionId, generation: view.generation, reason });
    },
    createRuntime: (input) => {
      const runtime = {
        ...input,
        invalidated: 0,
        calls: [],
        invalidate() { this.invalidated += 1; },
        dispose() { disposed.push(input.sessionId); },
      };
      runtimes.push(runtime);
      return runtime;
    },
    disposeRuntime: (_runtime, context) => { disposed.push(context.sessionId); },
    createLobbyClient: (input) => {
      const lobby = {
        ...input,
        disposed: false,
        calls: [],
        dispose() { this.disposed = true; },
      };
      lobbies.push(lobby);
      return lobby;
    },
    loadPage: options.loadPage ?? (async (input) => {
      loads.push({
        sessionId: input.sessionId,
        generation: input.generation,
        url: input.url,
        profileId: input.profileId,
        crashRebuild: input.crashRebuild ?? false,
      });
      return { ok: true, page: { url: input.url } };
    }),
    resolveProfile: options.resolveProfile ?? ((url) => (/mtcompat|mt\./i.test(String(url)) ? { id: "mtcompat" } : { id: "foundry" })),
    onProfileEnter: options.onProfileEnter,
    getTaskState: (sessionId) => taskStates.get(sessionId) ?? null,
    isPetBound: (sessionId) => options.petSession === sessionId,
    onSessionDestroyed: (info) => destroyedInfo.push(info),
    onSessionNavigation: (context, info) => nav.push({ sessionId: context.sessionId, ...info }),
    readPersistedPanelUrl: (sessionId) => persisted[sessionId] ?? null,
    persistPanelUrl: (sessionId, url) => { persisted[sessionId] = url; },
    getPendingPermissions: (sessionId) => pendingPermissions[sessionId] ?? [],
    getPendingDisplayRequests: (sessionId) => pendingDisplay[sessionId] ?? [],
    emitEvent: (event) => events.push(event),
    ...(options.hooks ?? {}),
  });
  return {
    manager,
    clock,
    views,
    runtimes,
    lobbies,
    loads,
    events,
    destroyed,
    disposed,
    destroyedInfo,
    nav,
    persisted,
    taskStates,
    pendingPermissions,
    pendingDisplay,
  };
}

const MIN = 60 * 1000;

test("ensure creates an isolated hidden, muted, throttled view with non-zero 1280x800 default bounds", async () => {
  const h = harness();
  const result = await h.manager.ensure("A", { fallbackUrl: "https://a.example/game" });
  assert.equal(result.ok, true);
  assert.equal(result.created, true);
  assert.equal(h.views.length, 1);
  const view = h.views[0];
  assert.equal(view.sessionId, "A");
  assert.deepEqual(view.initialBounds, DEFAULT_VIEW_BOUNDS);
  assert.deepEqual(view.bounds, { x: 0, y: 0, width: 1280, height: 800 });
  assert.equal(view.visible, false);
  assert.equal(view.muted, true);
  assert.equal(view.throttling, true);
  assert.equal(h.manager.liveCount(), 1);
  assert.equal(h.manager.projectedSessionId, null);
});

test("ensure uses injected panel bounds and normalizes invalid dimensions", async () => {
  const h = harness({
    computeDefaultBounds: () => ({ x: 12, y: 36, width: 900, height: 700 }),
  });
  await h.manager.ensure("A");
  assert.deepEqual(h.views[0].bounds, { x: 12, y: 36, width: 900, height: 700 });

  const h2 = harness({ computeDefaultBounds: () => ({ x: 4, y: 8, width: 0, height: -3 }) });
  await h2.manager.ensure("B");
  assert.deepEqual(h2.views[0].bounds, { x: 4, y: 8, width: 1280, height: 800 });
});

test("per-session view/runtime/lobby/profile/origin/world/navigation are isolated", async () => {
  const h = harness();
  await h.manager.ensure("A");
  await h.manager.ensure("B");
  assert.equal(h.views.length, 2);
  assert.equal(h.runtimes.length, 2);
  const viewA = h.views.find((view) => view.sessionId === "A");
  const viewB = h.views.find((view) => view.sessionId === "B");
  assert.notEqual(viewA, viewB);
  assert.notEqual(viewA.webContents, viewB.webContents);

  const boundA = h.manager.forSession("A");
  const boundB = h.manager.forSession("B");
  assert.equal(boundA.getMyView(), viewA);
  assert.equal(boundB.getMyView(), viewB);
  assert.equal(boundA.getMyRuntime().getWebContents(), viewA.webContents);
  assert.equal(boundB.getMyRuntime().getWebContents(), viewB.webContents);

  // Background open navigates only its own hidden page.
  await boundA.openMyFoundry("https://a.example/game");
  await boundB.openMyFoundry("https://b.example/game");
  assert.deepEqual(h.loads.map((load) => [load.sessionId, load.url]), [
    ["A", "https://a.example/game"],
    ["B", "https://b.example/game"],
  ]);
  assert.equal(h.manager.lastUrlFor("A"), "https://a.example/game");
  assert.equal(h.manager.lastUrlFor("B"), "https://b.example/game");

  // mtcompat profile/lobby is created lazily per session.
  assert.equal(h.lobbies.length, 0);
  await boundA.openMyFoundry("https://mt.example/play");
  assert.equal(h.manager.getContext("A").profileId, "mtcompat");
  assert.equal(h.manager.getContext("B").profileId, "foundry");
  assert.equal(h.lobbies.length, 1);
  assert.equal(h.lobbies[0].sessionId, "A");
  assert.equal(h.lobbies[0].getWebContents(), viewA.webContents);

  h.manager.setWorldInfo("A", { world: "world-a" });
  h.manager.setPermissionOrigin("A", "https://a.example");
  assert.deepEqual(h.manager.getContext("A").worldInfoState, { world: "world-a" });
  assert.equal(h.manager.getContext("B").worldInfoState, null);
  assert.equal(h.manager.getContext("A").permissionOrigin, "https://a.example");
  assert.equal(h.manager.getContext("B").permissionOrigin, null);

  // Destroying A leaves B intact.
  await h.manager.destroy("A", "deleted");
  assert.equal(h.manager.hasContext("A"), false);
  assert.equal(h.manager.getContext("B")?.sessionId, "B");
  assert.equal(boundB.getMyView(), viewB);
  assert.equal(h.destroyed.filter((item) => item.sessionId === "A").length, 1);
});

test("background ensure/open never projects or navigates another chat", async () => {
  const h = harness();
  await h.manager.ensure("A", { fallbackUrl: "https://a.example/game" });
  h.manager.setProjected("A");
  h.manager.setFoundryVisible("A", true);
  const viewA = h.manager.forSession("A").getMyView();
  assert.equal(viewA.visible, true);
  assert.equal(viewA.muted, false);
  assert.equal(viewA.throttling, false);
  const loadsBeforeB = h.loads.length;

  const boundB = h.manager.forSession("B");
  const ensured = await boundB.ensure({ fallbackUrl: "https://b.example/start" });
  assert.equal(ensured.ok, true);
  await boundB.openMyFoundry("https://b.example/game");
  const viewB = boundB.getMyView();
  assert.equal(viewB.visible, false);
  assert.equal(viewB.muted, true);
  assert.equal(viewB.throttling, true);
  assert.equal(h.manager.projectedSessionId, "A");
  assert.equal(viewA.visible, true, "A projection must not change when B runs in background");
  assert.deepEqual(h.loads.slice(loadsBeforeB).map((load) => load.sessionId), ["B", "B"]);
  assert.equal(h.manager.getContext("A").lastUrl, "https://a.example/game");
});

test("forSession binding fails closed after generation change or tombstone", async () => {
  const h = harness();
  await h.manager.ensure("A", { fallbackUrl: "https://a.example/game" });
  const binding = h.manager.forSession("A");
  const oldView = binding.getMyView();
  assert.equal(binding.isCurrent(), true);
  await h.manager.destroy("A", "reclaim");
  assert.equal(binding.getMyView(), null);
  assert.equal(binding.stale, true);
  assert.equal(binding.getMyRuntime(), null);
  assert.equal((await binding.openMyFoundry("https://a.example/game")).code, "STALE_GENERATION");

  await h.manager.ensure("A");
  assert.equal(binding.getMyView(), null, "old binding stays bound to the destroyed generation");
  assert.notEqual(h.manager.forSession("A").getMyView(), oldView);

  await h.manager.deleteSession("A", "deleted");
  assert.equal(h.manager.isTombstoned("A"), true);
  assert.equal(h.manager.panelState("A"), null);
  assert.equal((await h.manager.ensure("A")).code, "SESSION_DELETED");
  assert.equal((await h.manager.openFoundry("A", { url: "https://a.example/game" })).code, "SESSION_DELETED");
  assert.equal(h.manager.forSession("A").getMyView(), null);
  assert.equal(h.manager.emitForSession("A", 1, { type: "panel_pointer" }), false);
  assert.equal(h.manager.acquire("A", "tool"), null);
});

test("tombstone makes late events and panelState fail closed without reviving", async () => {
  const h = harness();
  await h.manager.ensure("A", { fallbackUrl: "https://a.example/game" });
  const generation = h.manager.currentGeneration("A");
  await h.manager.deleteSession("A", "chat-removed");
  assert.equal(h.manager.panelState("A"), null);
  assert.equal(h.manager.noteNavigation("A", { generation, url: "https://a.example/game" }).code, "SESSION_DELETED");
  assert.equal(h.manager.emitForSession("A", generation, { type: "panel_pointer" }), false);
  await h.manager.reclaim({ now: h.clock.t + 10 * 60 * MIN });
  assert.equal(h.manager.hasContext("A"), false);
  assert.equal(h.manager.isTombstoned("A"), true);
});

test("waterline 4 and 30 minute idle window reclaim only LRU eligible space", async () => {
  const h = harness();
  h.clock.t = 0;
  await h.manager.ensure("D"); // lastActivity 0
  h.clock.t = 10 * MIN;
  await h.manager.ensure("A");
  h.clock.t = 20 * MIN;
  await h.manager.ensure("B");
  h.clock.t = 25 * MIN;
  await h.manager.ensure("C"); // idle at 50m is 25m (<30m)
  assert.equal(h.manager.liveCount(), 4);

  h.clock.t = 50 * MIN;
  await h.manager.ensure("E");
  assert.equal(h.manager.liveCount(), 4);
  assert.equal(h.manager.hasContext("D"), false);
  assert.equal(h.manager.hasContext("C"), true);
  assert.equal(h.manager.hasContext("A"), true);
  assert.equal(h.manager.hasContext("B"), true);
  assert.equal(h.manager.hasContext("E"), true);
  // Reclaimed metadata is retained for lazy rebuild.
  assert.equal(h.manager.panelState("D").lastUrl, null);
  const destroyedD = h.destroyed.filter((item) => item.sessionId === "D");
  assert.equal(destroyedD.length, 1);
  assert.equal(destroyedD[0].reason, "ensure");
});

test("no eligible candidate allows temporary excess and later converges", async () => {
  const pet = harness({ waterline: 4, idleMs: 30 * MIN });
  pet.clock.t = 0;
  for (const id of ["A", "B", "C", "D"]) await pet.manager.ensure(id);
  pet.manager.setProjected("A");
  pet.taskStates.set("B", { waitingUser: true });
  pet.manager.acquire("C", "download");
  pet.manager.setPetSession("D");
  pet.clock.t = 60 * MIN;
  await pet.manager.ensure("E");
  assert.equal(pet.manager.liveCount(), 5, "all protected candidates keep the excess");
  assert.equal(pet.manager.panelState("A") !== null, true);

  // Projection is now on a different session and B finishes its task: next pass converges.
  pet.manager.setProjected("E");
  pet.taskStates.delete("B");
  await pet.manager.idle();
  const result = await pet.manager.reclaim({ now: pet.clock.t });
  assert.equal(pet.manager.liveCount(), 4);
  assert.equal(result.excess, 0);
  assert.equal(pet.destroyed.length, 1);
  assert.equal(pet.manager.hasContext("E"), true);
});

test("all protected markers block reclamation: active/projected/pet/tasks/leases/load/download/media", async () => {
  for (const kind of LEASE_KINDS) {
    const h = harness({ waterline: 3 });
    h.clock.t = 0;
    for (const id of ["A", "B", "C", "D"]) await h.manager.ensure(id);
    h.manager.setProjected("A");
    h.taskStates.set("B", "running");
    h.manager.setPetSession("C");
    const lease = h.manager.acquire("D", kind);
    assert.ok(lease);
    h.clock.t = 60 * MIN;
    const result = await h.manager.reclaim({ now: h.clock.t });
    assert.deepEqual(result.reclaimed, [], `${kind} must protect its session`);
    assert.equal(h.manager.liveCount(), 4);
    lease.release();
    await h.manager.idle();
    assert.equal(h.manager.hasContext("D"), true, "lease end refreshes lastActivityAt");
    h.clock.t += 31 * MIN;
    await h.manager.reclaim({ now: h.clock.t });
    assert.equal(h.manager.hasContext("D"), false);
    assert.equal(h.manager.liveCount(), 3);
  }

  const h = harness({ waterline: 2 });
  h.clock.t = 0;
  for (const id of ["A", "B", "C"]) await h.manager.ensure(id);
  h.taskStates.set("A", "waiting_user");
  h.taskStates.set("B", "stopping");
  h.taskStates.set("C", "queued");
  h.clock.t = 60 * MIN;
  assert.deepEqual((await h.manager.reclaim({ now: h.clock.t })).reclaimed, []);

  h.taskStates.clear();
  const load = h.manager.beginLoad("A");
  const download = h.manager.beginDownload("B", "dl-1");
  h.manager.setMediaPlaying("C", true);
  assert.equal(h.manager.getContext("A").loadingCount, 1);
  assert.deepEqual((await h.manager.reclaim({ now: h.clock.t })).reclaimed, []);
  load.release();
  download.release();
  h.manager.setMediaPlaying("C", false);
  h.clock.t += 31 * MIN;
  await h.manager.idle();
  const reclaimed = await h.manager.reclaim({ now: h.clock.t });
  assert.equal(h.manager.liveCount(), 2);
  assert.equal(reclaimed.excess, 0);
  assert.equal(h.destroyed.length, 1);
  assert.equal(h.manager.beginLoad("missing"), null);
  assert.equal(h.manager.endDownload("missing", "dl"), false);
});

test("concurrent ensure/destroy/reclaim are serialized and never double-destroy views", async () => {
  const h = harness();
  h.clock.t = 0;
  for (const id of ["A", "B", "C", "D"]) await h.manager.ensure(id);
  // Same-session concurrent ensure creates exactly one context.
  const [e1, e2] = await Promise.all([h.manager.ensure("X"), h.manager.ensure("X")]);
  assert.equal(e1.generation, e2.generation);
  assert.equal(h.views.filter((view) => view.sessionId === "X").length, 1);
  await h.manager.destroy("X", "cleanup");
  h.clock.t = 60 * MIN;
  // Concurrent ensures beyond the waterline and parallel reclaim calls.
  const results = await Promise.all([
    h.manager.ensure("E"),
    h.manager.ensure("F"),
    h.manager.reclaim({ now: h.clock.t }),
    h.manager.reclaim({ now: h.clock.t }),
  ]);
  assert.equal(results[0].ok, true);
  assert.equal(results[1].ok, true);
  await h.manager.idle();
  assert.equal(h.manager.liveCount(), 4);
  const destroyedCounts = new Map();
  for (const item of h.destroyed) {
    if (["A", "B", "C", "D"].includes(item.sessionId)) {
      destroyedCounts.set(item.sessionId, (destroyedCounts.get(item.sessionId) ?? 0) + 1);
    }
  }
  assert.equal([...destroyedCounts.values()].every((count) => count === 1), true);
  assert.equal(destroyedCounts.size, 2);
});

test("reclaimed metadata supports lazy rebuild with a new generation and lastUrl", async () => {
  const h = harness({ waterline: 0 });
  h.clock.t = 0;
  await h.manager.ensure("A", { fallbackUrl: "https://a.example/game" });
  const oldGeneration = h.manager.currentGeneration("A");
  const oldView = h.manager.forSession("A").getMyView();
  h.manager.updatePanelState("A", { panelOpen: true, preferredSurface: "reader" });
  h.manager.setReaderSnapshot("A", {
    rawPath: "notes/a.md",
    absolute: "C:/a/notes/a.md",
    baseDir: "C:/a",
    payload: { name: "a.md", text: "A", truncated: false },
    scrollTop: 42,
  });
  h.clock.t = 60 * MIN;
  await h.manager.reclaim({ now: h.clock.t });
  assert.equal(h.manager.hasContext("A"), false);
  assert.equal(h.manager.panelState("A").lastUrl, "https://a.example/game");
  assert.equal(h.manager.panelState("A").readerSnapshot.text, undefined);
  assert.equal(h.manager.panelState("A").readerSnapshot.payload.text, "A");

  await h.manager.ensure("A");
  assert.equal(h.manager.hasContext("A"), true);
  assert.ok(h.manager.currentGeneration("A") > oldGeneration);
  assert.notEqual(h.manager.forSession("A").getMyView(), oldView);
  assert.equal(h.manager.lastUrlFor("A"), "https://a.example/game");
  const rebuilt = await h.manager.openFoundry("A", { url: h.manager.lastUrlFor("A") });
  assert.equal(rebuilt.ok, true);
});

test("last panel url is per-session and persisted, no global cross-session default", async () => {
  const h = harness({ persisted: { A: "https://a.example/game" } });
  h.clock.t = 0;
  await h.manager.ensure("B", { fallbackUrl: "https://b.example/game" });
  await h.manager.ensure("A");
  assert.equal(h.manager.lastUrlFor("A"), "https://a.example/game");
  assert.equal(h.manager.lastUrlFor("B"), "https://b.example/game");
  assert.equal(h.persisted.A, "https://a.example/game");
  assert.equal(h.persisted.B, "https://b.example/game");
  // A brand new empty session does not silently inherit another session's world.
  assert.equal(h.manager.lastUrlFor("NEW"), null);
  assert.equal(h.manager.panelState("NEW").lastUrl, null);
});

test("panelState is lightweight: reader-only session creates no view/runtime", async () => {
  const h = harness();
  const state = h.manager.panelState("reader-only");
  assert.equal(state.panelOpen, false);
  assert.equal(state.preferredSurface, "foundry");
  assert.equal(state.readerSnapshot, null);
  assert.equal(h.manager.updatePanelState("reader-only", { panelOpen: true, preferredSurface: "reader" }).panelOpen, true);
  h.manager.setReaderSnapshot("reader-only", {
    rawPath: "notes/r.md",
    absolute: "/tmp/notes/r.md",
    baseDir: "/tmp",
    payload: { name: "r.md", text: "hello", truncated: false },
    scrollTop: 12,
  });
  assert.equal(h.views.length, 0);
  assert.equal(h.runtimes.length, 0);
  assert.equal(h.manager.panelState("reader-only").readerSnapshot.baseDir, "/tmp");
  assert.equal(h.manager.panelState("reader-only").readerSnapshot.scrollTop, 12);
});

test("mute and background throttling follow projection, window visibility and leases", async () => {
  const h = harness();
  await h.manager.ensure("A");
  await h.manager.ensure("B");
  const viewA = h.manager.getViewForSession("A");
  const viewB = h.manager.getViewForSession("B");
  h.manager.setProjected("A");
  h.manager.setFoundryVisible("A", true);
  assert.equal(viewA.visible, true);
  assert.equal(viewA.muted, false);
  assert.equal(viewA.throttling, false);
  assert.equal(viewB.visible, false);
  assert.equal(viewB.muted, true);
  assert.equal(viewB.throttling, true);

  // A hidden page holding a tool lease disables background throttling.
  const lease = h.manager.acquire("B", "tool");
  assert.equal(viewB.throttling, false);
  assert.equal(viewB.muted, true);
  lease.release();
  assert.equal(viewB.throttling, true);

  // Hiding the window turns the projected page into a hidden, muted background page.
  h.manager.setWindowVisible(false);
  assert.equal(viewA.visible, false);
  assert.equal(viewA.muted, true);
  assert.equal(viewA.throttling, true);
  const windowLease = h.manager.acquire("A", "screenshot");
  assert.equal(viewA.throttling, false);
  windowLease.release();
  h.manager.setWindowVisible(true);
  assert.equal(viewA.visible, true);
  assert.equal(viewA.muted, false);

  // Switching projection hides/mutes the previous session.
  h.manager.setProjected("B");
  h.manager.setFoundryVisible("B", true);
  assert.equal(viewA.visible, false);
  assert.equal(viewA.muted, true);
  assert.equal(viewB.visible, true);
  assert.equal(viewB.muted, false);
});

test("page events carry sessionId and generation; stale generations are dropped", async () => {
  const h = harness();
  await h.manager.ensure("A");
  await h.manager.ensure("B");
  const genA = h.manager.currentGeneration("A");
  assert.equal(h.manager.emitForSession("A", genA, { type: "panel_pointer" }), true);
  assert.deepEqual(h.events.at(-1), { type: "panel_pointer", sessionId: "A", generation: genA });
  assert.equal(h.manager.emitForSession("A", genA + 1, { type: "panel_pointer" }), false);
  assert.equal(h.manager.emitForSession("B", 999, { type: "panel_pointer" }), false);
  h.manager.setWorldInfo("A", { world: "w-a" }, genA);
  assert.equal(h.manager.getContext("A").worldInfoState.world, "w-a");
  assert.equal(h.manager.getContext("B").worldInfoState, null);
});

test("crash invalidates only its own generation, rebuilds once with cooldown, no tool replay", async () => {
  const h = harness({ crashRebuildCooldownMs: 60_000 });
  await h.manager.ensure("A", { fallbackUrl: "https://a.example/game" });
  await h.manager.ensure("B");
  await h.manager.openFoundry("B", { url: "https://b.example/game" });
  const genA = h.manager.currentGeneration("A");
  const viewA = h.manager.getViewForSession("A");
  const viewB = h.manager.getViewForSession("B");
  const bindingA = h.manager.forSession("A");
  h.manager.credentialsFor("A", genA).setStaticSnapshot({ world: "a" });
  assert.deepEqual(h.manager.credentials.snapshot("A", genA).staticSnapshot, { world: "a" });

  // Wrong generation is a late crash event and does nothing.
  const stale = await h.manager.handleCrash("A", { generation: genA - 1 });
  assert.equal(stale.code, "STALE_GENERATION");
  assert.equal(h.manager.getViewForSession("A"), viewA);

  const loadsBefore = h.loads.length;
  const result = await h.manager.handleCrash("A", { generation: genA });
  assert.equal(result.rebuilt, true);
  assert.equal(result.needsManualRetry, false);
  assert.ok(h.manager.currentGeneration("A") > genA);
  assert.notEqual(h.manager.getViewForSession("A"), viewA);
  assert.equal(bindingA.getMyView(), null);
  assert.equal(viewA.destroyed, true);
  assert.equal(h.manager.credentials.snapshot("A", genA), null);
  assert.equal(h.manager.getContext("A").lastUrl, "https://a.example/game");
  assert.equal(h.loads.length, loadsBefore + 1);
  assert.equal(h.loads.at(-1).url, "https://a.example/game");
  assert.equal(h.loads.at(-1).crashRebuild, true);
  assert.equal(h.manager.getViewForSession("B"), viewB);
  assert.equal(h.loads.filter((load) => load.sessionId === "B").length, 1, "B is not navigated by A's crash");
  assert.equal(h.destroyedInfo.some((info) => info.sessionId === "B"), false);
  assert.equal(h.manager.getContext("A").profileId, "foundry");
  assert.equal(h.manager.getContext("B").profileId, "foundry");

  // A second crash inside the cooldown does not auto-rebuild.
  const genA2 = h.manager.currentGeneration("A");
  const loadsBeforeSecondCrash = h.loads.length;
  const second = await h.manager.handleCrash("A", { generation: genA2 });
  assert.equal(second.rebuilt, false);
  assert.equal(second.needsManualRetry, true);
  assert.equal(h.loads.length, loadsBeforeSecondCrash);
  assert.equal(h.manager.snapshot("A").needsManualRetry, true);

  // Explicit retry rebuilds once, bypassing cooldown.
  const retry = await h.manager.retryRebuild("A");
  assert.equal(retry.ok, true);
  assert.equal(retry.rebuilt, true);
  assert.equal(h.manager.snapshot("A").needsManualRetry, false);
  assert.equal(h.loads.at(-1).url, "https://a.example/game");
  assert.equal(h.loads.at(-1).crashRebuild, true);
});

test("crash rebuild failure requires manual retry and does not loop", async () => {
  let failNext = false;
  const h = harness({
    loadPage: async (input) => {
      if (failNext && input.crashRebuild) return { ok: false, error: "offline" };
      return { ok: true, page: {} };
    },
  });
  await h.manager.ensure("A", { fallbackUrl: "https://a.example/game" });
  await h.manager.openFoundry("A", { url: "https://a.example/game" });
  const gen = h.manager.currentGeneration("A");
  failNext = true;
  const result = await h.manager.handleCrash("A", { generation: gen });
  assert.equal(result.ok, false);
  assert.equal(result.code, "REBUILD_FAILED");
  assert.equal(result.needsManualRetry, true);
  assert.equal(h.manager.hasContext("A"), false);
  assert.equal(h.manager.snapshot("A").needsManualRetry, true);
  await h.manager.reclaim({ now: h.clock.t + 10 * MIN });
  assert.equal(h.manager.hasContext("A"), false, "no automatic retry loop");
  failNext = false;
  const retry = await h.manager.retryRebuild("A");
  assert.equal(retry.ok, true);
  assert.equal(h.manager.hasContext("A"), true);
});

test("crash rebuild restores prior projection and visibility for auto rebuild and manual retry", async () => {
  const h = harness({ crashRebuildCooldownMs: 60_000 });
  await h.manager.ensure("A", { fallbackUrl: "https://a.example/game" });
  h.manager.updatePanelState("A", { panelOpen: true, preferredSurface: "foundry" });
  h.manager.setProjected("A");
  h.manager.setFoundryVisible("A", true);
  const gen1 = h.manager.currentGeneration("A");
  const view1 = h.manager.getViewForSession("A");
  assert.equal(view1.visible, true);

  const auto = await h.manager.handleCrash("A", { generation: gen1 });
  assert.equal(auto.rebuilt, true);
  assert.equal(h.manager.projectedSessionId, "A");
  const view2 = h.manager.getViewForSession("A");
  assert.notEqual(view2, view1);
  assert.equal(view2.visible, true, "auto rebuild restores its own projected visibility");
  assert.equal(h.manager.getContext("A").panelVisible, true);

  const gen2 = h.manager.currentGeneration("A");
  const manual = await h.manager.handleCrash("A", { generation: gen2 });
  assert.equal(manual.rebuilt, false);
  assert.equal(manual.needsManualRetry, true);
  assert.equal(h.manager.projectedSessionId, null);

  const retry = await h.manager.retryRebuild("A");
  assert.equal(retry.rebuilt, true);
  assert.equal(h.manager.projectedSessionId, "A");
  const view3 = h.manager.getViewForSession("A");
  assert.equal(view3.visible, true, "retry restores its own projected visibility");
});

test("crash rebuild never steals projection after another session became projected", async () => {
  let releaseRebuild = null;
  const h = harness({
    crashRebuildCooldownMs: 60_000,
    loadPage: async (input) => {
      if (input.crashRebuild && releaseRebuild) {
        const gate = releaseRebuild;
        releaseRebuild = null;
        await gate;
      }
      return { ok: true, page: {} };
    },
  });
  await h.manager.ensure("A", { fallbackUrl: "https://a.example/game" });
  await h.manager.ensure("B", { fallbackUrl: "https://b.example/game" });
  h.manager.updatePanelState("A", { panelOpen: true, preferredSurface: "foundry" });
  h.manager.setProjected("A");
  h.manager.setFoundryVisible("A", true);
  const genA = h.manager.currentGeneration("A");
  let resolveGate;
  releaseRebuild = new Promise((resolve) => { resolveGate = resolve; });
  const crashPromise = h.manager.handleCrash("A", { generation: genA });
  await new Promise((resolve) => setTimeout(resolve, 0));
  h.manager.setProjected("B");
  h.manager.setFoundryVisible("B", true);
  resolveGate();
  const auto = await crashPromise;
  assert.equal(auto.rebuilt, true);
  assert.equal(h.manager.projectedSessionId, "B");
  assert.equal(h.manager.getViewForSession("B").visible, true);
  assert.equal(h.manager.getViewForSession("A").visible, false, "auto rebuild must not steal B's projection");

  const h2 = harness({ crashRebuildCooldownMs: 60_000 });
  await h2.manager.ensure("A", { fallbackUrl: "https://a.example/game" });
  await h2.manager.ensure("B", { fallbackUrl: "https://b.example/game" });
  h2.manager.updatePanelState("A", { panelOpen: true, preferredSurface: "foundry" });
  h2.manager.setProjected("A");
  h2.manager.setFoundryVisible("A", true);
  const firstGen = h2.manager.currentGeneration("A");
  await h2.manager.handleCrash("A", { generation: firstGen });
  assert.equal(h2.manager.projectedSessionId, "A");
  const secondGen = h2.manager.currentGeneration("A");
  const manual = await h2.manager.handleCrash("A", { generation: secondGen });
  assert.equal(manual.needsManualRetry, true);
  assert.equal(h2.manager.projectedSessionId, null);
  h2.manager.setProjected("B");
  const retry = await h2.manager.retryRebuild("A");
  assert.equal(retry.rebuilt, true);
  assert.equal(h2.manager.projectedSessionId, "B");
  assert.equal(h2.manager.getViewForSession("A").visible, false, "manual retry must not steal B's projection");
});

test("retryRebuild clears recovering state and restores projection when a context already exists", async () => {
  const h = harness({ crashRebuildCooldownMs: 60_000 });
  await h.manager.ensure("A", { fallbackUrl: "https://a.example/game" });
  h.manager.updatePanelState("A", { panelOpen: true, preferredSurface: "foundry" });
  h.manager.setProjected("A");
  h.manager.setFoundryVisible("A", true);
  await h.manager.handleCrash("A", { generation: h.manager.currentGeneration("A") });
  await h.manager.handleCrash("A", { generation: h.manager.currentGeneration("A") });
  assert.equal(h.manager.snapshot("A").needsManualRetry, true);
  assert.equal(h.manager.projectedSessionId, null);

  await h.manager.ensure("A");
  assert.equal(h.manager.getViewForSession("A").visible, false);
  const retry = await h.manager.retryRebuild("A");
  assert.equal(retry.ok, true);
  assert.equal(retry.already, true);
  assert.equal(h.manager.snapshot("A").needsManualRetry, false);
  assert.equal(h.manager.projectedSessionId, "A");
  assert.equal(h.manager.getViewForSession("A").visible, true);
});

test("navigation clears credentials and temporary state for that session only", async () => {
  const h = harness();
  await h.manager.ensure("A", { fallbackUrl: "https://a.example/game" });
  await h.manager.ensure("B", { fallbackUrl: "https://b.example/game" });
  const genA = h.manager.currentGeneration("A");
  const genB = h.manager.currentGeneration("B");
  h.manager.credentialsFor("A", genA).setStaticSnapshot({ world: "a" });
  h.manager.credentialsFor("B", genB).setStaticSnapshot({ world: "b" });
  h.manager.setPermissionOrigin("A", "https://a.example");
  h.manager.noteNavigation("A", { generation: genA, url: "https://a.example/game2" });
  assert.equal(h.manager.credentials.snapshot("A", genA), null);
  assert.deepEqual(h.manager.credentials.snapshot("B", genB).staticSnapshot, { world: "b" });
  assert.deepEqual(h.nav.at(-1).sessionId, "A");
  assert.equal(h.manager.getContext("A").lastUrl, "https://a.example/game2");
  assert.equal(h.manager.getContext("B").lastUrl, "https://b.example/game");
});

test("credential store binds credentials to generation and auto-clears on mismatch", () => {
  const store = new BrowserCredentialStore();
  store.setStaticSnapshot("A", 2, { world: "w" });
  const ref = store.putReadRef("A", 2, "read-1", { actorUuid: "u1" });
  assert.equal(ref, "read-1");
  assert.equal(store.getReadRef("A", 2, "read-1").actorUuid, "u1");
  assert.equal(store.getStaticSnapshot("A", 2).world, "w");
  // A page generation change drops stale credentials automatically.
  assert.equal(store.get("A", 3), null);
  assert.equal(store.getStaticSnapshot("A", 3), null);
  assert.equal(store.readRefs("A", 3), null);
  assert.equal(store.snapshot("A", 2), null, "old generation slot was invalidated");
});

test("cookie memory serializes per-origin transactions and protects versions", async () => {
  const persisted = [];
  const memory = new BrowserCookieMemory({
    save: (data) => persisted.push(data),
  });
  const origin = "https://foundry.example";
  const first = await memory.capture(origin, { name: "session", value: "v1" });
  assert.equal(first.ok, true);
  assert.equal(first.version, 1);

  let jar = null;
  const restored = await memory.restore(origin, {
    readJar: async () => jar,
    writeJar: async (_origin, entry) => { jar = { ...entry }; },
  });
  assert.equal(restored.ok, true);
  assert.equal(restored.restored, true);
  assert.equal(jar.value, "v1");
  assert.equal(restored.token.version, 1);

  // Another session captures a newer cookie while the first session's drop is queued.
  const second = await memory.capture(origin, { name: "session", value: "v2" });
  assert.equal(second.version, 2);
  const staleDrop = await memory.drop(origin, restored.token);
  assert.equal(staleDrop.dropped, false);
  assert.equal(staleDrop.reason, "stale");
  assert.equal(memory.get(origin).entry.value, "v2");

  // Restoring when the jar already has a newer cookie adopts it instead of overwriting.
  jar = { name: "session", value: "v3" };
  memory.entries.clear();
  await memory.capture(origin, { name: "session", value: "v2" });
  const adopted = await memory.restore(origin, {
    readJar: async () => jar,
    writeJar: async () => { throw new Error("must not overwrite newer jar cookie"); },
  });
  assert.equal(adopted.ok, true);
  assert.equal(adopted.restored, false);
  assert.equal(adopted.adopted, true);
  assert.equal(memory.get(origin).entry.value, "v3");

  // Matching drop removes the entry; a second drop is a no-op.
  const dropped = await memory.drop(origin, adopted.token);
  assert.equal(dropped.dropped, true);
  assert.equal(memory.get(origin), null);
  assert.equal((await memory.drop(origin, adopted.token)).dropped, false);

  // Per-origin requests stay ordered (capture then restore sees the captured entry).
  const ordered = await Promise.all([
    memory.capture(origin, { name: "session", value: "v4" }),
    memory.restore(origin, { readJar: async () => null, writeJar: async (_o, entry) => { jar = { ...entry }; } }),
  ]);
  assert.equal(ordered[0].version, persisted.at(-1)[origin].version);
  assert.equal(jar.value, "v4");
});

test("manager cookie wrappers respect tombstones and stay per-session", async () => {
  const h = harness();
  await h.manager.ensure("A");
  const saved = await h.manager.captureSessionCookie("A", "https://foundry.example", { name: "session", value: "v1" });
  assert.equal(saved.ok, true);
  let jar = null;
  const restored = await h.manager.restoreSessionCookie("B", "https://foundry.example", {
    readJar: async () => jar,
    writeJar: async (_origin, entry) => { jar = { ...entry }; },
  });
  assert.equal(restored.restored, true);
  assert.equal(jar.value, "v1");
  await h.manager.deleteSession("A", "deleted");
  const afterDelete = await h.manager.captureSessionCookie("A", "https://foundry.example", { name: "session", value: "v2" });
  assert.equal(afterDelete.ok, false);
});

test("snapshot exposes per-session pending permissions and panel metadata", async () => {
  const h = harness();
  h.pendingPermissions.A = [{ type: "permission_request", requestId: "p1", sessionId: "A", permission: "media" }];
  h.pendingDisplay.A = [{ type: "display_source_request", requestId: "d1", sessionId: "A" }];
  await h.manager.ensure("A", { fallbackUrl: "https://a.example/game" });
  h.manager.panelState("A").panelOpen = true;
  const snapshot = h.manager.snapshot("A");
  assert.equal(snapshot.sessionId, "A");
  assert.equal(snapshot.live, true);
  assert.equal(snapshot.panel.panelOpen, true);
  assert.equal(snapshot.pendingPermissionRequests.length, 1);
  assert.equal(snapshot.pendingDisplayRequests.length, 1);
  const other = h.manager.snapshot("B");
  assert.equal(other.live, false);
  assert.equal(other.pendingPermissionRequests.length, 0);
});

test("openFoundry reuses an already-matching page without navigation or credential clearing", async () => {
  const reusedArgs = [];
  const h = harness({
    hooks: {
      shouldReusePage: (args) => {
        reusedArgs.push(args);
        return args.context.lastUrl === args.url;
      },
    },
  });
  // Custom loadPage returns summary on success and records the reuse flag.
  h.manager.hooks.loadPage = async (input) => {
    h.loads.push({
      sessionId: input.sessionId,
      generation: input.generation,
      url: input.url,
      profileId: input.profileId,
      reuse: input.reuse ?? false,
    });
    return { ok: true, page: { url: input.url }, summary: `page at ${input.url}` };
  };
  const first = await h.manager.openFoundry("A", { url: "https://a.example/game" });
  assert.equal(first.ok, true);
  assert.equal(first.reused, false);
  assert.equal(first.summary, "page at https://a.example/game");
  const gen = h.manager.currentGeneration("A");
  const view = h.manager.getViewForSession("A");
  assert.equal(h.loads.length, 1);
  assert.equal(h.loads[0].reuse, false);
  assert.equal(h.nav.length, 1);

  // Bind read credentials to the current page generation.
  const creds = h.manager.credentialsFor("A", gen);
  creds.setStaticSnapshot({ world: "w1" });
  creds.putReadRef("ref-1", { actorUuid: "u1" });
  const invalidationsBefore = h.runtimes.find((runtime) => runtime.sessionId === "A").invalidated;

  const second = await h.manager.openFoundry("A", { url: "https://a.example/game" });
  assert.equal(second.ok, true);
  assert.equal(second.reused, true);
  assert.equal(second.summary, "page at https://a.example/game");
  assert.equal(h.manager.getViewForSession("A"), view, "the same view object stays alive");
  assert.equal(h.loads.length, 2);
  assert.equal(h.loads[1].reuse, true);
  assert.equal(h.nav.length, 1, "reuse must not emit a navigation");
  assert.deepEqual(h.manager.credentials.snapshot("A", gen).staticSnapshot, { world: "w1" });
  assert.equal(h.manager.credentials.getReadRef("A", gen, "ref-1").actorUuid, "u1");
  assert.equal(h.runtimes.find((runtime) => runtime.sessionId === "A").invalidated, invalidationsBefore);
  assert.equal(reusedArgs.length, 1);
  assert.equal(reusedArgs[0].sessionId, "A");
  assert.equal(reusedArgs[0].generation, gen);
  assert.equal(reusedArgs[0].url, "https://a.example/game");
  assert.equal(reusedArgs[0].profileId, "foundry");
  assert.equal(reusedArgs[0].context, h.manager.getContext("A"));
});

test("openFoundry still navigates and clears credentials for a different target", async () => {
  const h = harness({
    hooks: {
      shouldReusePage: ({ context, url }) => context.lastUrl === url,
    },
  });
  h.manager.hooks.loadPage = async (input) => {
    h.loads.push({
      sessionId: input.sessionId,
      generation: input.generation,
      url: input.url,
      profileId: input.profileId,
      reuse: input.reuse ?? false,
    });
    return { ok: true, page: { url: input.url }, summary: `loaded ${input.url}` };
  };
  await h.manager.ensure("A");
  await h.manager.openFoundry("A", { url: "https://a.example/game" });
  const gen = h.manager.currentGeneration("A");
  const view = h.manager.getViewForSession("A");
  h.manager.credentialsFor("A", gen).setStaticSnapshot({ world: "w1" });

  const moved = await h.manager.openFoundry("A", { url: "https://a.example/join" });
  assert.equal(moved.ok, true);
  assert.equal(moved.reused, false);
  assert.equal(moved.summary, "loaded https://a.example/join");
  assert.equal(h.manager.getViewForSession("A"), view);
  assert.equal(h.loads.length, 2);
  assert.equal(h.loads[1].reuse, false);
  assert.equal(h.nav.length, 2);
  assert.equal(h.nav.at(-1).url, "https://a.example/join");
  assert.equal(h.manager.credentials.snapshot("A", gen), null);
  assert.equal(h.manager.lastUrlFor("A"), "https://a.example/join");
});

test("adapter may perform an actual reload after a failed reuse inspection and clear credentials via navigation event", async () => {
  const h = harness({
    hooks: {
      shouldReusePage: ({ context, url }) => context.lastUrl === url,
    },
  });
  await h.manager.ensure("A");
  await h.manager.openFoundry("A", { url: "https://a.example/game" });
  const gen = h.manager.currentGeneration("A");
  h.manager.credentialsFor("A", gen).setStaticSnapshot({ world: "w1" });
  const navBefore = h.nav.length;
  const invalidationsBefore = h.runtimes.find((runtime) => runtime.sessionId === "A").invalidated;

  let inspections = 0;
  h.manager.hooks.loadPage = async (input) => {
    h.loads.push({
      sessionId: input.sessionId,
      generation: input.generation,
      url: input.url,
      profileId: input.profileId,
      reuse: input.reuse ?? false,
    });
    if (input.reuse) {
      inspections += 1;
      if (inspections === 1) {
        // Inspection failed; the adapter decides to reload for real and reports
        // the navigation so credentials and session events are cleared.
        h.manager.noteNavigation(input.sessionId, { generation: input.generation, url: input.url });
        return { ok: true, page: { url: input.url }, summary: "reloaded after failed inspection" };
      }
      return { ok: true, page: { url: input.url }, summary: "inspected without reload" };
    }
    return { ok: true, page: { url: input.url }, summary: "loaded" };
  };

  const reloaded = await h.manager.openFoundry("A", { url: "https://a.example/game" });
  assert.equal(reloaded.ok, true);
  assert.equal(reloaded.reused, true);
  assert.equal(reloaded.summary, "reloaded after failed inspection");
  assert.equal(inspections, 1);
  assert.equal(h.loads.at(-1).reuse, true);
  assert.equal(h.nav.length, navBefore + 1, "adapter reload emitted the session navigation event");
  assert.equal(h.manager.credentials.snapshot("A", gen), null);
  assert.ok(
    h.runtimes.find((runtime) => runtime.sessionId === "A").invalidated > invalidationsBefore,
    "real reload invalidates the page runtime",
  );

  // A successful reuse inspection afterwards leaves credentials untouched.
  h.manager.credentialsFor("A", gen).setStaticSnapshot({ world: "w2" });
  const inspected = await h.manager.openFoundry("A", { url: "https://a.example/game" });
  assert.equal(inspected.ok, true);
  assert.equal(inspected.reused, true);
  assert.equal(inspected.summary, "inspected without reload");
  assert.equal(inspections, 2);
  assert.equal(h.nav.length, navBefore + 1);
  assert.deepEqual(h.manager.credentials.snapshot("A", gen).staticSnapshot, { world: "w2" });
});

test("ensure builds a new context, loads lastPanelUrl after reclaim, stays hidden, and can continue", async () => {
  const h = harness({
    waterline: 0,
    persisted: {
      C: "https://c.example/game?campaign=c1",
    },
  });
  h.manager.hooks.loadPage = async (input) => {
    h.loads.push({
      sessionId: input.sessionId,
      generation: input.generation,
      url: input.url,
      profileId: input.profileId,
      reuse: input.reuse ?? false,
    });
    return { ok: true, page: { url: input.url }, summary: `ready ${input.url}` };
  };
  h.clock.t = 0;
  const first = await h.manager.ensure("A", {
    fallbackUrl: "https://a.example/game?campaign=a1#fragment",
  });
  assert.equal(first.ok, true);
  assert.equal(first.summary, "ready https://a.example/game?campaign=a1");
  assert.equal(h.loads.length, 1);
  assert.deepEqual(h.loads[0], {
    sessionId: "A",
    generation: h.manager.currentGeneration("A"),
    url: "https://a.example/game?campaign=a1",
    profileId: "foundry",
    reuse: false,
  });
  assert.equal(h.nav.length, 1);
  assert.equal(h.manager.panelState("A").lastUrl, "https://a.example/game?campaign=a1");
  assert.equal(h.persisted.A, "https://a.example/game?campaign=a1");
  const firstView = h.manager.getViewForSession("A");
  assert.equal(firstView.visible, false);
  assert.equal(firstView.muted, true);
  assert.equal(firstView.throttling, true);
  assert.equal(h.manager.projectedSessionId, null);

  // Idle reclamation destroys the view but retains per-session metadata.
  h.clock.t = 60 * MIN;
  await h.manager.reclaim({ now: h.clock.t });
  assert.equal(h.manager.hasContext("A"), false);
  assert.equal(firstView.destroyed, true);

  // First web use after reclaim loads the session's own lastPanelUrl, still hidden.
  const rebuilt = await h.manager.ensure("A");
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.created, true);
  assert.equal(rebuilt.summary, "ready https://a.example/game?campaign=a1");
  assert.equal(h.loads.length, 2);
  assert.equal(h.loads[1].url, "https://a.example/game?campaign=a1");
  assert.notEqual(h.manager.getViewForSession("A"), firstView);
  const rebuiltView = h.manager.getViewForSession("A");
  assert.equal(rebuiltView.visible, false);
  assert.equal(rebuiltView.muted, true);
  assert.equal(h.manager.projectedSessionId, null);

  // The rebuilt page is usable for subsequent flow and reuse does not reload.
  h.manager.hooks.shouldReusePage = ({ context, url }) => context.lastUrl === url;
  const gen = h.manager.currentGeneration("A");
  h.manager.credentialsFor("A", gen).setStaticSnapshot({ world: "w-a" });
  const binding = h.manager.forSession("A");
  assert.equal(binding.getMyView(), rebuiltView);
  const lease = binding.acquire("tool");
  assert.ok(lease);
  lease.release();
  const existing = await h.manager.ensure("A");
  assert.equal(existing.ok, true);
  assert.equal(existing.created, false);
  assert.equal(h.loads.length, 2, "an existing usable context does not reload");
  const reused = await binding.openMyFoundry("https://a.example/game?campaign=a1");
  assert.equal(reused.ok, true);
  assert.equal(reused.reused, true);
  assert.equal(h.loads.length, 3);
  assert.equal(h.loads[2].reuse, true);
  assert.deepEqual(h.manager.credentials.snapshot("A", gen).staticSnapshot, { world: "w-a" });

  // A session with only a persisted (already sanitized) lastPanelUrl loads it too.
  const persistedOnly = await h.manager.ensure("C");
  assert.equal(persistedOnly.ok, true);
  assert.equal(h.loads.at(-1).sessionId, "C");
  assert.equal(h.loads.at(-1).url, "https://c.example/game?campaign=c1");
  assert.equal(h.manager.getViewForSession("C").visible, false);
});

test("ensure without a URL creates an empty hidden view and never borrows another session's URL", async () => {
  const h = harness();
  await h.manager.ensure("A", { fallbackUrl: "https://a.example/game" });
  assert.equal(h.loads.length, 1);
  const loadsBeforeB = h.loads.length;

  const empty = await h.manager.ensure("B");
  assert.equal(empty.ok, true);
  assert.equal(empty.created, true);
  assert.equal(empty.page, null);
  assert.equal(h.loads.length, loadsBeforeB, "no URL means no navigation");
  const viewB = h.manager.getViewForSession("B");
  assert.ok(viewB);
  assert.equal(viewB.visible, false);
  assert.equal(h.manager.getContext("B").lastUrl, null);
  assert.equal(h.manager.panelState("B").lastUrl, null);
  assert.equal(h.manager.lastUrlFor("B"), null);
  assert.equal(h.manager.projectedSessionId, null);
  assert.equal(h.manager.getContext("A").lastUrl, "https://a.example/game");

  // An explicit target on the empty-state context loads it without replacing the view.
  const explicit = await h.manager.ensure("B", { fallbackUrl: "https://b.example/game" });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.created, false);
  assert.equal(h.loads.length, loadsBeforeB + 1);
  assert.equal(h.loads.at(-1).sessionId, "B");
  assert.equal(h.loads.at(-1).url, "https://b.example/game");
  assert.equal(h.manager.getViewForSession("B"), viewB);
  assert.equal(viewB.visible, false);

  // Once page-loaded, repeat ensure keeps the page and credentials untouched.
  const genB = h.manager.currentGeneration("B");
  h.manager.credentialsFor("B", genB).setStaticSnapshot({ world: "b" });
  const repeat = await h.manager.ensure("B", { fallbackUrl: "https://other.example/game" });
  assert.equal(repeat.ok, true);
  assert.equal(repeat.created, false);
  assert.equal(h.loads.length, loadsBeforeB + 1);
  assert.deepEqual(h.manager.credentials.snapshot("B", genB).staticSnapshot, { world: "b" });
  assert.equal(h.manager.getContext("B").lastUrl, "https://b.example/game");
});

test("ensure load failure is not ready, keeps the page for explicit retry, and does not auto-reload", async () => {
  let failNext = true;
  const h = harness({
    waterline: 0,
    hooks: {
      loadPage: async (input) => {
        h.loads.push({
          sessionId: input.sessionId,
          generation: input.generation,
          url: input.url,
          profileId: input.profileId,
        });
        if (failNext) {
          return { ok: false, code: "PAGE_DOWN", error: "server offline", summary: "could not load page" };
        }
        return { ok: true, page: { url: input.url }, summary: "page ready" };
      },
    },
  });
  h.clock.t = 0;
  const failed = await h.manager.ensure("A", { fallbackUrl: "https://a.example/game" });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "PAGE_DOWN");
  assert.equal(failed.error, "server offline");
  assert.equal(failed.summary, "could not load page");
  assert.equal(failed.created, true);
  assert.equal(h.loads.length, 1);
  assert.equal(h.nav.length, 1);

  // The failed hidden page is retained and normal lifecycle/reclaim does not break it.
  const failedView = h.manager.getViewForSession("A");
  assert.ok(failedView);
  assert.equal(failedView.destroyed, false);
  assert.equal(failedView.visible, false);
  assert.equal(h.manager.hasContext("A"), true);
  assert.equal(h.manager.panelState("A").lastUrl, "https://a.example/game");
  await h.manager.reclaim({ now: h.clock.t });
  assert.equal(h.manager.hasContext("A"), true, "fresh failure is not reclaimed immediately");
  assert.equal(h.manager.getViewForSession("A"), failedView);

  // A repeat ensure without a target must not present the failed page as ready or auto-reload.
  const repeat = await h.manager.ensure("A");
  assert.equal(repeat.ok, false);
  assert.equal(repeat.error, "server offline");
  assert.equal(repeat.summary, "could not load page");
  assert.equal(h.loads.length, 1);
  assert.equal(h.manager.getViewForSession("A"), failedView);

  // Explicit retry with a target loads again and reuses the same failed view context.
  failNext = false;
  const retried = await h.manager.ensure("A", { fallbackUrl: "https://a.example/game" });
  assert.equal(retried.ok, true);
  assert.equal(retried.summary, "page ready");
  assert.equal(h.loads.length, 2);
  assert.equal(h.manager.getViewForSession("A"), failedView);
  const ensured = await h.manager.ensure("A");
  assert.equal(ensured.ok, true);
  assert.equal(ensured.created, false);
  assert.equal(h.loads.length, 2, "an existing usable context is not reloaded");
});

test("openFoundry clears a previous ensure failure marker after an explicit successful reload", async () => {
  let failNext = true;
  const h = harness({
    hooks: {
      loadPage: async (input) => {
        h.loads.push({ sessionId: input.sessionId, url: input.url, reuse: input.reuse ?? false });
        if (failNext) return { ok: false, error: "offline", summary: "failed ensure" };
        return { ok: true, page: { url: input.url }, summary: "recovered" };
      },
    },
  });
  const failed = await h.manager.ensure("A", { fallbackUrl: "https://a.example/game" });
  assert.equal(failed.ok, false);
  failNext = false;
  const recovered = await h.manager.openFoundry("A", { url: "https://a.example/game" });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.summary, "recovered");
  assert.equal(h.loads.length, 2);
  assert.equal(h.loads[1].reuse, false);
  const ensured = await h.manager.ensure("A");
  assert.equal(ensured.ok, true);
  assert.equal(ensured.created, false);
  assert.equal(h.loads.length, 2);
});

test("openFoundry and binding.openMyFoundry normalize target URL before resolving profile and loading", async () => {
  const seenReuseUrls = [];
  const h = harness({
    resolveProfile: (url) => (/\/user-files\/compat\/lobby\.html(?:\?|#|$)/.test(String(url)) ? { id: "mtcompat" } : { id: "foundry" }),
    hooks: {
      normalizeUrl: (url) => {
        const parsed = new URL(url);
        if (parsed.origin === "https://arcanemap.com" && (parsed.pathname === "/" || parsed.pathname === "/lobby.html")) {
          const next = new URL("/user-files/compat/lobby.html", parsed.origin);
          next.search = parsed.search;
          next.hash = parsed.hash;
          return next.href;
        }
        return url;
      },
      shouldReusePage: ({ url, profileId }) => {
        seenReuseUrls.push({ url, profileId });
        return url.startsWith("https://arcanemap.com/user-files/compat/lobby.html") && profileId === "mtcompat";
      },
    },
  });
  const binding = h.manager.forSession("A");
  const opened = await binding.openMyFoundry("https://arcanemap.com/");
  assert.equal(opened.ok, true);
  assert.equal(opened.profile, "mtcompat");
  assert.equal(h.views[0].profileId, "mtcompat");
  assert.equal(h.loads[0].url, "https://arcanemap.com/user-files/compat/lobby.html");
  assert.equal(h.loads[0].profileId, "mtcompat");
  assert.equal(h.persisted.A, "https://arcanemap.com/user-files/compat/lobby.html");

  const repeated = await binding.openMyFoundry("https://arcanemap.com/lobby.html?from=agent#top");
  assert.equal(repeated.ok, true);
  assert.equal(repeated.reused, true);
  assert.equal(repeated.profile, "mtcompat");
  assert.deepEqual(seenReuseUrls, [{
    url: "https://arcanemap.com/user-files/compat/lobby.html?from=agent",
    profileId: "mtcompat",
  }]);
  assert.equal(h.loads[1].url, "https://arcanemap.com/user-files/compat/lobby.html?from=agent");
  assert.equal(h.loads[1].profileId, "mtcompat");
});

test("ensure normalizes explicit and persisted URLs before creating view context", async () => {
  const h = harness({
    persisted: { B: "https://arcanemap.com/" },
    resolveProfile: (url) => (/\/user-files\/compat\/lobby\.html(?:\?|#|$)/.test(String(url)) ? { id: "mtcompat" } : { id: "foundry" }),
    hooks: {
      normalizeUrl: (url) => {
        const parsed = new URL(url);
        if (parsed.origin === "https://arcanemap.com" && (parsed.pathname === "/" || parsed.pathname === "/lobby.html")) {
          return new URL("/user-files/compat/lobby.html", parsed.origin).href;
        }
        return url;
      },
    },
  });
  const first = await h.manager.ensure("A", { fallbackUrl: "https://arcanemap.com/lobby.html" });
  assert.equal(first.ok, true);
  assert.equal(h.views[0].profileId, "mtcompat");
  assert.equal(h.loads[0].url, "https://arcanemap.com/user-files/compat/lobby.html");

  const second = await h.manager.ensure("B");
  assert.equal(second.ok, true);
  assert.equal(h.views[1].profileId, "mtcompat");
  assert.equal(h.loads[1].url, "https://arcanemap.com/user-files/compat/lobby.html");
});
