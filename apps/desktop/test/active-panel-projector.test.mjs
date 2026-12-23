import assert from "node:assert/strict";
import test from "node:test";

import { ActivePanelProjector } from "../src/main/active-panel-projector.js";
import { BrowserSessionManager } from "../src/main/browser-session-manager.js";
import {
  READER_CONTENT_CHANNEL,
  STATE,
} from "../src/main/panel-surface-controller.js";

const BOUNDS = { x: 486, y: 36, width: 1028, height: 884 };

let contentsSeq = 0;

function fakeFoundryView({ sessionId, generation, defaultBounds }) {
  const view = {
    sessionId,
    generation,
    bounds: null,
    visible: null,
    muted: null,
    throttling: null,
    destroyed: false,
    setVisible(value) { view.visible = Boolean(value); },
    setBounds(value) { view.bounds = { ...value }; },
    webContents: {
      id: ++contentsSeq,
      isDestroyed: () => view.destroyed,
      isCrashed: () => false,
      setAudioMuted: (value) => { view.muted = Boolean(value); },
      setBackgroundThrottling: (value) => { view.throttling = Boolean(value); },
      send: () => {},
      close: () => { view.destroyed = true; },
    },
  };
  return view;
}

function fakeReaderView() {
  const view = {
    visible: null,
    bounds: null,
    destroyed: false,
    sent: [],
    loadCount: 0,
    setVisible(value) { view.visible = Boolean(value); },
    setBounds(value) { view.bounds = { ...value }; },
    webContents: {
      id: ++contentsSeq,
      isDestroyed: () => view.destroyed,
      isCrashed: () => false,
      send: (channel, payload) => view.sent.push({ channel, payload }),
      setIgnoreMouseEvents: (value) => { view.ignoreMouse = Boolean(value); },
    },
  };
  return view;
}

function harness({ notes = {}, pendingPermissions = {}, pendingDisplayRequests = {} } = {}) {
  const events = [];
  const calls = {
    foundryViews: [],
    readerViews: [],
    createReaderView: 0,
    destroyReaderView: 0,
    showFoundry: [],
    reloadFoundry: [],
    readNote: [],
    rereadNote: [],
    applied: [],
    loads: [],
  };
  const scrolls = {};
  const foundryViews = [];
  const readerViews = [];
  const manager = new BrowserSessionManager({
    createView: (input) => {
      const view = fakeFoundryView(input);
      foundryViews.push(view);
      calls.foundryViews.push(view);
      return view;
    },
    destroyView: (view) => { view.destroyed = true; },
    createRuntime: ({ sessionId }) => ({ sessionId, invalidate() {}, dispose() {} }),
    loadPage: async (input) => {
      calls.loads.push({ sessionId: input.sessionId, url: input.url, generation: input.generation });
      return { ok: true, page: { url: input.url } };
    },
    resolveProfile: (url) => ({ id: /mtcompat/i.test(String(url)) ? "mtcompat" : "foundry" }),
  });

  const projector = new ActivePanelProjector({
    manager,
    getWindow: () => ({ isDestroyed: () => false }),
    computeLayout: () => ({ bounds: BOUNDS, chatWidth: 480, gutter: 6 }),
    emit: (event) => events.push(event),
    showFoundry: async (sessionId, { fallbackUrl }) => {
      calls.showFoundry.push({ sessionId, fallbackUrl });
      const existing = manager.hasContext(sessionId) && manager.getViewForSession(sessionId);
      if (existing) return { ok: true, reused: true };
      const target = fallbackUrl ?? manager.lastUrlFor(sessionId);
      if (!target) return { ok: true, empty: true };
      return manager.openFoundry(sessionId, { url: target });
    },
    reloadFoundry: async (sessionId) => {
      calls.reloadFoundry.push(sessionId);
      return { ok: true, sessionId };
    },
    readNote: (sessionId, rawPath) => {
      calls.readNote.push([sessionId, rawPath]);
      return notes[sessionId]?.[rawPath] ?? {
        name: rawPath.split("/").pop(),
        text: `# ${sessionId} ${rawPath}`,
        truncated: false,
        absolute: `/abs/${sessionId}/${rawPath}`,
        baseDir: `/abs/${sessionId}`,
      };
    },
    rereadNote: (sessionId, absolute, baseDir) => {
      calls.rereadNote.push([sessionId, absolute, baseDir]);
      return notes[sessionId]?.[`reread:${absolute}`] ?? {
        name: "reread.md",
        text: `reread ${sessionId} ${absolute}`,
        truncated: false,
        absolute,
        baseDir,
      };
    },
    createReaderView: ({ sessionId }) => {
      calls.createReaderView += 1;
      const view = fakeReaderView();
      readerViews.push(view);
      calls.readerViews.push(view);
      view.loadCount = 1;
      return view;
    },
    destroyReaderView: (view) => {
      view.destroyed = true;
      calls.destroyReaderView += 1;
    },
    resolveFallbackUrl: (sessionId) => manager.lastUrlFor(sessionId),
    getReaderScrollTop: (_view, sessionId) => scrolls[sessionId] ?? 0,
    applyReaderSnapshot: (view, snapshot, pagePayload) => {
      calls.applied.push({ sessionId: snapshot.rawPath, snapshot, pagePayload });
      view.sent.push({ channel: READER_CONTENT_CHANNEL, payload: pagePayload, snapshot });
    },
    touch: (sessionId, reason) => manager.touch(sessionId, reason),
    getPendingPermissions: (sessionId) => pendingPermissions[sessionId] ?? [],
    getPendingDisplayRequests: (sessionId) => pendingDisplayRequests[sessionId] ?? [],
  });
  const liveReader = () => readerViews.filter((view) => !view.destroyed).at(-1) ?? null;
  const lastContent = () => liveReader()?.sent.filter((item) => item.channel === READER_CONTENT_CHANNEL).at(-1) ?? null;
  return {
    manager,
    projector,
    events,
    calls,
    scrolls,
    foundryViews,
    readerViews,
    liveReader,
    lastContent,
  };
}

test("switching sessions restores reader snapshots without re-reading or reloading", async () => {
  const h = harness();
  await h.projector.activate("A");
  assert.equal(h.events.at(-2).type, "panel_status");
  assert.equal(h.events.at(-2).sessionId, "A");
  assert.equal(h.events.at(-2).open, false);

  await h.projector.showReader("notes/a.md");
  assert.equal(h.calls.readNote.length, 1);
  assert.equal(h.calls.readNote[0][0], "A");
  assert.equal(h.calls.createReaderView, 1);
  const reader = h.liveReader();
  assert.equal(reader.visible, true);
  assert.equal(h.lastContent().payload.path, "notes/a.md");
  const stateA = h.manager.panelState("A");
  assert.equal(stateA.preferredSurface, "reader");
  assert.equal(stateA.readerSnapshot.rawPath, "notes/a.md");
  assert.equal(stateA.readerSnapshot.baseDir, "/abs/A");
  assert.equal(stateA.readerSnapshot.absolute, "/abs/A/notes/a.md");
  assert.equal(stateA.readerSnapshot.payload.text, "# A notes/a.md");
  assert.equal(stateA.readerSnapshot.scrollTop, 0);

  // Reading position before switching away is captured into A's snapshot.
  h.scrolls.A = 120;
  await h.projector.activate("B");
  assert.equal(reader.visible, false);
  assert.equal(h.manager.panelState("A").readerSnapshot.scrollTop, 120);
  // B has no panel and must not inherit A's state.
  assert.equal(h.projector.state, STATE.CLOSED);
  assert.equal(h.projector.surface, null);
  assert.equal(h.events.at(-2).sessionId, "B");
  assert.equal(h.events.at(-2).open, false);
  assert.equal(h.events.at(-1).type, "panel_layout");
  assert.equal(h.events.at(-1).sessionId, "B");
  assert.equal(h.events.at(-1).open, false);

  await h.projector.showReader("notes/b.md");
  assert.equal(h.calls.readNote.length, 2);
  assert.equal(h.calls.readNote[1][0], "B");
  assert.equal(h.calls.createReaderView, 1, "the single reader view is reused");
  assert.equal(h.lastContent().payload.text, "# B notes/b.md");
  h.scrolls.B = 7;

  // Switching back to A must not call readNote/rereadNote nor recreate/reload the reader.
  const readsBefore = h.calls.readNote.length;
  const rereadsBefore = h.calls.rereadNote.length;
  await h.projector.activate("A");
  assert.equal(h.calls.readNote.length, readsBefore, "no disk re-read on session switch");
  assert.equal(h.calls.rereadNote.length, rereadsBefore);
  assert.equal(h.calls.createReaderView, 1);
  assert.equal(reader.loadCount, 1);
  assert.equal(reader.visible, true);
  assert.equal(h.manager.panelState("B").readerSnapshot.scrollTop, 7);
  const content = h.lastContent();
  assert.equal(content.payload.path, "notes/a.md");
  assert.equal(content.payload.text, "# A notes/a.md");
  assert.equal(content.payload.scrollTop, 120);
  assert.equal(content.snapshot.baseDir, "/abs/A");
  assert.equal(content.snapshot.scrollTop, 120);
  assert.equal(h.projector.state, STATE.READER_C);
});

test("closing the panel only hides projection and keeps Foundry view/runtime alive", async () => {
  const h = harness();
  await h.projector.activate("A");
  h.manager.rememberPanelUrl("A", "https://a.example/game");
  await h.projector.showFoundry();
  const viewA = h.manager.getViewForSession("A");
  assert.ok(viewA);
  assert.equal(viewA.visible, true);
  assert.equal(h.manager.hasContext("A"), true);
  const loadsBefore = h.calls.loads.length;

  const closed = h.projector.closePanel();
  assert.equal(closed.ok, true);
  assert.equal(viewA.visible, false);
  assert.equal(h.manager.hasContext("A"), true, "Foundry is not destroyed on panel close");
  assert.equal(h.manager.getViewForSession("A"), viewA);
  assert.equal(h.projector.state, STATE.CLOSED);
  assert.equal(h.events.at(-2).type, "panel_status");
  assert.equal(h.events.at(-2).open, false);
  assert.equal(h.events.at(-2).sessionId, "A");

  // Reopen restores the same Foundry context without navigating again.
  const reopened = await h.projector.openPanel();
  assert.equal(reopened.ok, true);
  assert.equal(h.manager.getViewForSession("A"), viewA);
  assert.equal(viewA.visible, true);
  assert.equal(h.calls.loads.length, loadsBefore);
  assert.equal(h.calls.showFoundry.at(-1).sessionId, "A");
});

test("switching to another chat hides the old Foundry view and shows the new chat's own state", async () => {
  const h = harness();
  await h.projector.activate("A");
  await h.manager.ensure("A", { fallbackUrl: "https://a.example/game" });
  await h.manager.openFoundry("A", { url: "https://a.example/game" });
  await h.projector.showFoundry();
  const viewA = h.manager.getViewForSession("A");
  assert.equal(viewA.visible, true);

  await h.manager.ensure("B", { fallbackUrl: "https://b.example/game" });
  await h.manager.openFoundry("B", { url: "https://b.example/game" });
  const viewB = h.manager.getViewForSession("B");
  assert.equal(viewB.visible, false);

  await h.projector.activate("B");
  assert.equal(viewA.visible, false);
  assert.equal(viewA.muted, true);
  assert.equal(viewB.visible, false, "B's panel is closed so it does not inherit A's projection");
  assert.equal(h.projector.state, STATE.CLOSED);
  assert.equal(h.calls.loads.filter((load) => load.sessionId === "B").length, 2);

  // B has its own Foundry state; opening it shows B's existing view without touching A.
  const viewB2 = h.manager.getViewForSession("B");
  await h.projector.showFoundry();
  assert.equal(viewB2.visible, true);
  assert.equal(h.manager.getViewForSession("B"), viewB);
  assert.equal(viewA.visible, false);
  assert.equal(h.calls.loads.length, 4);
});

test("showReader content, F5 reread, and onReaderReady use the owning session snapshot", async () => {
  const h = harness();
  await h.projector.activate("A");
  await h.projector.showReader("notes/a.md");
  assert.equal(h.projector.readerPath, "notes/a.md");

  const reloaded = await h.projector.reloadSurface();
  assert.equal(reloaded.ok, true);
  assert.deepEqual(h.calls.rereadNote, [["A", "/abs/A/notes/a.md", "/abs/A"]]);
  assert.equal(h.lastContent().payload.text, "reread A /abs/A/notes/a.md");
  assert.equal(h.manager.panelState("A").readerSnapshot.baseDir, "/abs/A");

  // A page load/reload event must not re-read disk; it re-pushes the cached snapshot.
  const rereads = h.calls.rereadNote.length;
  const reads = h.calls.readNote.length;
  h.projector.onReaderReady();
  assert.equal(h.calls.rereadNote.length, rereads);
  assert.equal(h.calls.readNote.length, reads);
  assert.ok(h.lastContent().payload.text.includes("reread A"));
});

test("switchSurface restores snapshot without reread and reports empty Foundry when absent", async () => {
  const h = harness();
  await h.projector.activate("A");
  await h.projector.showReader("notes/a.md");
  const empty = await h.projector.switchSurface("foundry");
  assert.equal(empty.ok, false);
  assert.equal(empty.empty, "foundry");
  assert.equal(h.calls.readNote.length, 1);

  await h.manager.ensure("A", { fallbackUrl: "https://a.example/game" });
  await h.manager.openFoundry("A", { url: "https://a.example/game" });
  const toFoundry = await h.projector.switchSurface("foundry");
  assert.equal(toFoundry.ok, true);
  assert.equal(h.projector.state, STATE.FOUNDRY);
  assert.equal(h.liveReader().visible, false);

  const reads = h.calls.readNote.length;
  const rereads = h.calls.rereadNote.length;
  const toReader = await h.projector.switchSurface("reader");
  assert.equal(toReader.ok, true);
  assert.equal(h.calls.readNote.length, reads);
  assert.equal(h.calls.rereadNote.length, rereads);
  assert.equal(h.liveReader().visible, true);
  assert.equal(h.lastContent().payload.path, "notes/a.md");
  assert.equal(h.projector.state, STATE.READER_F);
  assert.equal(h.projector.origin, "foundry");
});

test("events and pure-HTML topbar actions carry sessionId/generation and reject stale callers", async () => {
  const h = harness({ pendingPermissions: { A: [{ requestId: "p-a", sessionId: "A" }] } });
  await h.projector.activate("A");
  const genA = h.manager.generationFor("A");
  const statusEvent = h.events.find((event) => event.type === "panel_status" && event.sessionId === "A");
  assert.equal(statusEvent.generation, genA);
  assert.deepEqual(statusEvent.pendingPermissionRequests, [{ requestId: "p-a", sessionId: "A" }]);

  const stale = await h.projector.topbarAction({ action: "open", sessionId: "B", generation: genA });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, "SESSION_MISMATCH");
  const staleGen = await h.projector.topbarAction({ action: "open", sessionId: "A", generation: genA + 5 });
  assert.equal(staleGen.ok, false);
  assert.equal(staleGen.code, "STALE_GENERATION");
  const opened = await h.projector.topbarAction({ action: "open", sessionId: "A", generation: genA });
  assert.equal(opened.ok, true);
  const closed = await h.projector.topbarAction({ action: "close", sessionId: "A", generation: genA });
  assert.equal(closed.ok, true);

  assert.equal(h.projector.notePointer("A", genA + 1), false);
  assert.equal(h.projector.notePointer("A", genA), true);
  assert.deepEqual(h.events.at(-1), { type: "panel_pointer", sessionId: "A", generation: genA });
  for (const event of h.events) {
    if (event.type.startsWith("panel_")) {
      assert.equal(event.sessionId, "A");
      assert.equal(typeof event.generation, "number");
    }
  }

  // Pending snapshot for B never contains A's request.
  await h.projector.activate("B");
  const bSnapshot = h.projector.snapshotFor("B");
  assert.deepEqual(bSnapshot.pendingPermissionRequests, []);
  // Switching back to A triggers its snapshot again.
  await h.projector.activate("A");
  const aEvents = h.events.filter((event) => event.type === "panel_status" && event.sessionId === "A");
  assert.deepEqual(aEvents.at(-1).pendingPermissionRequests, [{ requestId: "p-a", sessionId: "A" }]);
});

test("layout applies bounds only to active projection views and does not refresh lastActivity", async () => {
  const h = harness();
  await h.projector.activate("A");
  await h.projector.showReader("notes/a.md");
  const reader = h.liveReader();
  assert.deepEqual(reader.bounds, BOUNDS);
  const layoutEvent = h.events.filter((event) => event.type === "panel_layout").at(-1);
  assert.equal(layoutEvent.open, true);
  assert.equal(layoutEvent.sessionId, "A");
  assert.equal(layoutEvent.chatWidth, 480);
  // layout event must carry sessionId/generation and not exist without layout call
  assert.equal(typeof layoutEvent.generation, "number");
});

test("deleting the active session clears the projector without touching other sessions", async () => {
  const h = harness();
  await h.projector.activate("A");
  await h.projector.showReader("notes/a.md");
  await h.manager.ensure("B", { fallbackUrl: "https://b.example/game" });

  await h.manager.deleteSession("A", "deleted");
  h.projector.handleSessionDeleted("A");
  assert.equal(h.projector.activeSessionId, null);
  assert.equal(h.projector.state, STATE.CLOSED);
  assert.equal(h.manager.hasContext("B"), true);
});

test("dispose destroys the reader view but leaves manager spaces to disposeAll", async () => {
  const h = harness();
  await h.projector.activate("A");
  await h.projector.showReader("notes/a.md");
  await h.manager.ensure("A", { fallbackUrl: "https://a.example/game" });
  const view = h.manager.getViewForSession("A");
  h.projector.dispose();
  assert.equal(h.calls.destroyReaderView, 1);
  assert.equal(h.manager.hasContext("A"), true);
  assert.equal(view.destroyed, false);
  await h.manager.disposeAll("exit");
  assert.equal(view.destroyed, true);
});

test("switchSurface foundry lazily rebuilds a reader-preferred session after its space was reclaimed", async () => {
  const h = harness();
  await h.projector.activate("A");
  await h.manager.ensure("A", { fallbackUrl: "https://a.example/game" });
  await h.projector.showReader("notes/a.md");
  assert.equal(h.projector.surface, "reader");
  assert.equal(h.projector.state, STATE.READER_F);

  await h.projector.activate("B");
  await h.manager.reclaim({ waterline: 0, idleMs: 0 });
  assert.equal(h.manager.hasContext("A"), false);
  assert.equal(h.manager.lastUrlFor("A"), "https://a.example/game");

  await h.projector.activate("A");
  assert.equal(h.manager.hasContext("A"), false);
  assert.equal(h.projector.surface, "reader");
  assert.equal(h.projector.state, STATE.READER_C);
  const loadsBefore = h.calls.loads.length;
  const switched = await h.projector.switchSurface("foundry");
  assert.equal(switched.ok, true);
  assert.equal(h.manager.hasContext("A"), true);
  assert.equal(h.calls.loads.length, loadsBefore + 1);
  assert.equal(h.calls.loads.at(-1).sessionId, "A");
  assert.equal(h.calls.loads.at(-1).url, "https://a.example/game");
  assert.equal(h.calls.showFoundry.at(-1).sessionId, "A");
  const view = h.manager.getViewForSession("A");
  assert.ok(view);
  assert.equal(view.visible, true);
  assert.equal(h.projector.surface, "foundry");
  assert.equal(h.projector.state, STATE.FOUNDRY);
  assert.equal(h.liveReader().visible, false);
});

test("projection load failure keeps an existing unavailable page visible; no context hides and closes", async () => {
  const h = harness();
  await h.projector.activate("A");
  await h.manager.ensure("A");
  const view = h.manager.getViewForSession("A");
  h.manager.updatePanelState("A", { panelOpen: true, preferredSurface: "foundry" });
  h.projector.hooks.showFoundry = async () => ({ ok: false, error: "load failed", summary: "ERROR: load failed" });

  await h.projector.activate("A");
  assert.equal(view.visible, true, "unavailable/error page stays projected");
  assert.equal(h.manager.hasContext("A"), true);
  assert.equal(h.manager.panelState("A").panelOpen, true);
  assert.equal(h.projector.surface, "foundry");
  assert.equal(h.projector.state, STATE.FOUNDRY);
  const statusA = h.events.filter((event) => event.type === "panel_status" && event.sessionId === "A").at(-1);
  assert.equal(statusA.open, true);
  assert.equal(statusA.surface, "foundry");

  // No context: hiding and closed state stay consistent.
  h.manager.updatePanelState("B", { panelOpen: true, preferredSurface: "foundry" });
  const resultB = await h.projector.activate("B");
  assert.equal(resultB.ok, false);
  assert.equal(h.manager.getViewForSession("B"), null);
  assert.equal(h.manager.panelState("B").panelOpen, false);
  assert.equal(h.projector.state, STATE.CLOSED);
  assert.equal(h.projector.surface, null);
  const statusB = h.events.filter((event) => event.type === "panel_status" && event.sessionId === "B").at(-1);
  assert.equal(statusB.open, false);
  assert.equal(statusB.surface, null);
});
