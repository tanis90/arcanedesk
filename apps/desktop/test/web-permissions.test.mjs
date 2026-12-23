import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { DisplayMediaController } from "../src/main/permissions/display-media.js";
import { WebPermissionPolicy } from "../src/main/permissions/web-permission-policy.js";
import { WebPermissionStore } from "../src/main/permissions/web-permission-store.js";

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), "arcane-web-permissions-test-"));
  const file = join(dir, "web-permissions.json");
  return { file, store: new WebPermissionStore(file, () => {}) };
}

function requestDetails(overrides = {}) {
  return {
    isMainFrame: true,
    requestingUrl: "https://foundry.example/game",
    securityOrigin: "https://foundry.example",
    ...overrides,
  };
}

function checkDetails(overrides = {}) {
  return { isMainFrame: true, ...overrides };
}

function policyFixture(store = tempStore().store) {
  const chat = { id: 1 };
  const foundry = { id: 2 };
  const events = [];
  let nextId = 0;
  const policy = new WebPermissionPolicy({
    store,
    getChatWebContents: () => chat,
    getFoundryWebContents: () => foundry,
    getFoundryOrigin: () => "https://foundry.example",
    sendToRenderer: (event) => events.push(event),
    idFactory: () => `permission-${++nextId}`,
    requestTimeoutMs: 5_000,
    log: () => {},
  });
  return { chat, foundry, events, policy };
}

test("permission store keeps only exact http(s) origins and persistable keys", () => {
  const { file } = tempStore();
  writeFileSync(file, JSON.stringify({
    version: 99,
    origins: {
      "https://foundry.example/path": {
        "media:audio": "allow",
        "clipboard-read": "allow",
        notifications: "maybe",
      },
      "file:///tmp/test": { "media:video": "allow" },
    },
  }));

  const store = new WebPermissionStore(file, () => {});
  assert.equal(store.get("https://foundry.example", "media:audio"), "allow");
  assert.equal(store.get("https://foundry.example", "clipboard-read"), null);
  assert.equal(store.list().length, 1);
  assert.deepEqual(store.list()[0], {
    origin: "https://foundry.example",
    permissions: [{ key: "media:audio", decision: "allow" }],
  });
});

test("permission store persists, revokes, and clears decisions", () => {
  const { file, store } = tempStore();
  assert.deepEqual(store.set("https://foundry.example:443/game", "media:video", "allow"), { ok: true });
  assert.deepEqual(store.set("https://foundry.example", "notifications", "deny"), { ok: true });
  const persisted = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(persisted.version, 1);
  assert.equal(persisted.origins["https://foundry.example"]["media:video"], "allow");
  assert.equal(persisted.origins["https://foundry.example"].notifications, "deny");

  store.revoke("https://foundry.example", "media:video");
  assert.equal(store.get("https://foundry.example", "media:video"), null);
  store.clear("https://foundry.example");
  assert.deepEqual(store.list(), []);
});

test("chat receives audio only, never camera or unknown media", () => {
  const { chat, policy } = policyFixture();
  assert.equal(policy.check(chat, "media", "null", checkDetails({ mediaType: "audio" })), true);
  assert.equal(policy.check(chat, "media", "null", checkDetails({ mediaType: "video" })), false);

  let audio;
  policy.request(chat, "media", (granted) => { audio = granted; }, { mediaTypes: ["audio"] });
  assert.equal(audio, true);
  // video 在策略层被统一剥离,chat 请求 audio+video 实际只获得 audio
  let combined;
  policy.request(chat, "media", (granted) => { combined = granted; }, { mediaTypes: ["audio", "video"] });
  assert.equal(combined, true);
  let unknown;
  policy.request(chat, "media", (granted) => { unknown = granted; }, {});
  assert.equal(unknown, false);
});

test("chat can write clipboard but not read it", () => {
  const { chat, policy } = policyFixture();
  assert.equal(policy.check(chat, "clipboard-sanitized-write", "null", checkDetails()), true);
  assert.equal(policy.check(chat, "clipboard-read", "null", checkDetails()), false);

  let write;
  policy.request(chat, "clipboard-sanitized-write", (granted) => { write = granted; }, {});
  assert.equal(write, true);
  let read;
  policy.request(chat, "clipboard-read", (granted) => { read = granted; }, {});
  assert.equal(read, false);
});

test("Foundry fixed allows require exact origin and the main frame", () => {
  const { foundry, policy } = policyFixture();
  assert.equal(policy.check(foundry, "fullscreen", "https://foundry.example", checkDetails()), true);
  assert.equal(policy.check(foundry, "fullscreen", "https://foundry.example:444", checkDetails()), false);
  assert.equal(policy.check(foundry, "fullscreen", "https://foundry.example", checkDetails({ isMainFrame: false })), false);
  assert.equal(policy.check({ id: 3 }, "fullscreen", "https://foundry.example", checkDetails()), false);

  let crossOrigin;
  policy.request(foundry, "fullscreen", (granted) => { crossOrigin = granted; }, requestDetails({
    requestingUrl: "https://evil.example/frame",
  }));
  assert.equal(crossOrigin, false);

  let display;
  policy.request(foundry, "display-capture", (granted) => { display = granted; }, requestDetails());
  assert.equal(display, true); // The separate display controller still requires gesture + source choice.
  let unknown;
  policy.request(foundry, "unknown", (granted) => { unknown = granted; }, requestDetails());
  assert.equal(unknown, false);
});

test("Foundry media prompt grants a session without asking again", () => {
  const { foundry, events, policy } = policyFixture();
  let granted;
  policy.request(foundry, "media", (value) => { granted = value; }, requestDetails({ mediaTypes: ["audio", "video"] }));
  assert.equal(granted, undefined);
  assert.deepEqual(events.at(-1).mediaTypes, ["audio"]); // video 不进弹窗:策略层直接剥离
  assert.equal(policy.check(foundry, "media", "https://foundry.example", checkDetails({ mediaType: "audio" })), false);

  assert.deepEqual(policy.respond(events.at(-1).requestId, "allow-session"), { ok: true, granted: true });
  assert.equal(granted, true);
  assert.equal(policy.check(foundry, "media", "https://foundry.example", checkDetails({ mediaType: "audio" })), true);
  // 即使弹窗允许过,摄像头也永远不会被授予
  assert.equal(policy.check(foundry, "media", "https://foundry.example", checkDetails({ mediaType: "video" })), false);

  let second;
  policy.request(foundry, "media", (value) => { second = value; }, requestDetails({ mediaTypes: ["audio"] }));
  assert.equal(second, true);
});

test("video requests are denied outright; audio prompts on its own", () => {
  const { foundry, events, policy } = policyFixture();
  const results = [];
  policy.request(foundry, "media", (value) => results.push(["audio", value]), requestDetails({ mediaTypes: ["audio"] }));
  policy.request(foundry, "media", (value) => results.push(["video", value]), requestDetails({ mediaTypes: ["video"] }));
  // video 同步被拒(不进弹窗、不发事件);audio 仍在等待用户选择
  assert.deepEqual(results, [["video", false]]);
  const prompt = events.filter((event) => event.type === "permission_request").at(-1);
  assert.deepEqual(prompt.mediaTypes, ["audio"]);
  policy.respond(prompt.requestId, "deny");
  assert.deepEqual(results, [["video", false], ["audio", false]]);
  assert.equal(events.filter((event) => event.type === "permission_resolved").length, 1);
});

test("persistent allow survives policy recreation and persistent deny is silent", () => {
  const { store } = tempStore();
  store.set("https://foundry.example", "notifications", "allow");
  store.set("https://foundry.example", "media:video", "deny");
  const { foundry, events, policy } = policyFixture(store);
  assert.equal(policy.check(foundry, "notifications", "https://foundry.example", checkDetails()), true);

  let notification;
  policy.request(foundry, "notifications", (value) => { notification = value; }, requestDetails());
  assert.equal(notification, true);
  let video;
  policy.request(foundry, "media", (value) => { video = value; }, requestDetails({ mediaTypes: ["video"] }));
  assert.equal(video, false);
  assert.equal(events.some((event) => event.type === "permission_request"), false);

  // 历史遗留的 media:video allow 也不再生效:策略层根本不查 video 的授权
  store.set("https://foundry.example", "media:video", "allow");
  assert.equal(policy.check(foundry, "media", "https://foundry.example", checkDetails({ mediaType: "video" })), false);
});

test("same-origin navigation can cancel pending requests without clearing grants", () => {
  const { foundry, events, policy } = policyFixture();
  let first;
  policy.request(foundry, "notifications", (value) => { first = value; }, requestDetails());
  policy.respond(events.at(-1).requestId, "allow-session");
  assert.equal(first, true);

  let pending;
  policy.request(foundry, "clipboard-read", (value) => { pending = value; }, requestDetails());
  policy.cancelPending("same-origin-reload");
  assert.equal(pending, false);
  assert.equal(policy.check(foundry, "notifications", "https://foundry.example", checkDetails()), true);

  policy.clearSessionGrants("panel-closed");
  assert.equal(policy.check(foundry, "notifications", "https://foundry.example", checkDetails()), false);
});

test("three user denials silence prompt spam for the current panel lifecycle", () => {
  const { foundry, events, policy } = policyFixture();
  const results = [];
  for (let index = 0; index < 3; index += 1) {
    policy.request(foundry, "clipboard-read", (value) => results.push(value), requestDetails());
    const prompt = events.filter((event) => event.type === "permission_request").at(-1);
    policy.respond(prompt.requestId, "deny");
  }
  const promptCount = events.filter((event) => event.type === "permission_request").length;
  policy.request(foundry, "clipboard-read", (value) => results.push(value), requestDetails());
  assert.equal(events.filter((event) => event.type === "permission_request").length, promptCount);
  assert.deepEqual(results, [false, false, false, false]);
});

function image(value) {
  return {
    isEmpty: () => !value,
    toDataURL: () => value,
  };
}

function displayFixture() {
  const mainFrame = {
    parent: null,
    frameTreeNodeId: 20,
    origin: "https://foundry.example",
    isDestroyed: () => false,
  };
  const webContents = { mainFrame, isDestroyed: () => false };
  const source = {
    id: "screen:1:0",
    name: "Screen 1",
    thumbnail: image("data:image/png;base64,preview"),
    appIcon: image(""),
  };
  const events = [];
  const controller = new DisplayMediaController({
    desktopCapturer: { getSources: async () => [source] },
    getFoundryWebContents: () => webContents,
    getFoundryOrigin: () => "https://foundry.example",
    sendToRenderer: (event) => events.push(event),
    platform: "win32",
    idFactory: () => "display-1",
    requestTimeoutMs: 5_000,
    log: () => {},
  });
  const request = {
    frame: mainFrame,
    securityOrigin: "https://foundry.example",
    videoRequested: true,
    audioRequested: true,
    userGesture: true,
  };
  return { controller, events, request, source };
}

test("display capture requires user gesture, main frame, and exact origin", async () => {
  const { controller, events, request } = displayFixture();
  let noGesture;
  await controller.handle({ ...request, userGesture: false }, (streams) => { noGesture = streams; });
  assert.deepEqual(noGesture, {});
  let iframe;
  await controller.handle({ ...request, frame: { ...request.frame, parent: {} } }, (streams) => { iframe = streams; });
  assert.deepEqual(iframe, {});
  let wrongOrigin;
  await controller.handle({ ...request, securityOrigin: "https://evil.example" }, (streams) => { wrongOrigin = streams; });
  assert.deepEqual(wrongOrigin, {});
  assert.deepEqual(events, []);
});

test("display capture exposes a source chooser and returns only the selected source", async () => {
  const { controller, events, request, source } = displayFixture();
  let streams;
  await controller.handle(request, (value) => { streams = value; });
  const prompt = events.find((event) => event.type === "display_source_request");
  assert.equal(prompt.sources[0].id, source.id);
  assert.equal(prompt.audioAvailable, true);
  assert.equal(streams, undefined);

  assert.deepEqual(controller.respond(prompt.requestId, source.id, true), { ok: true, granted: true });
  assert.equal(streams.video, source);
  assert.equal(streams.audio, "loopback");
  assert.equal(events.at(-1).type, "display_source_resolved");
});

test("display capture cancellation returns an empty stream selection", async () => {
  const { controller, events, request } = displayFixture();
  let streams;
  await controller.handle(request, (value) => { streams = value; });
  controller.cancelAll("navigation");
  assert.deepEqual(streams, {});
  assert.equal(events.at(-1).reason, "navigation");
});

// ---------- multi-session isolation ----------

function multiSessionPolicyFixture({ sameOrigin = false, requestTimeoutMs = 5_000 } = {}) {
  const store = tempStore().store;
  const chat = { id: 1 };
  const wcA = { id: 2 };
  const wcB = { id: 3 };
  const originA = "https://a.example";
  const originB = sameOrigin ? "https://a.example" : "https://b.example";
  const sessions = new Map([
    [wcA, { sessionId: "A", origin: originA, generation: 11 }],
    [wcB, { sessionId: "B", origin: originB, generation: 22 }],
  ]);
  const events = [];
  const backgroundEvents = [];
  let foreground = "A";
  let nextId = 0;
  const policy = new WebPermissionPolicy({
    store,
    getChatWebContents: () => chat,
    resolveSession: (webContents) => sessions.get(webContents) ?? null,
    getFoundryOrigin: () => null,
    sendToRenderer: (event) => events.push(event),
    isSessionForeground: (sessionId) => sessionId === foreground,
    onBackgroundRequest: (event) => backgroundEvents.push(event),
    idFactory: () => `multi-${++nextId}`,
    requestTimeoutMs,
    log: () => {},
  });
  const details = (origin) => ({
    isMainFrame: true,
    requestingUrl: `${origin}/game`,
    securityOrigin: origin,
  });
  return {
    store,
    chat,
    wcA,
    wcB,
    originA,
    originB,
    sessions,
    events,
    backgroundEvents,
    policy,
    details,
    setForeground: (id) => { foreground = id; },
  };
}

test("permissions are scoped by session: cancellation, grants, and background routing do not leak", () => {
  const f = multiSessionPolicyFixture();
  let grantA;
  let grantB;
  f.policy.request(f.wcA, "clipboard-read", (value) => { grantA = value; }, f.details(f.originA));
  const promptA = f.events.at(-1);
  assert.equal(promptA.type, "permission_request");
  assert.equal(promptA.sessionId, "A");
  assert.equal(promptA.generation, 11);
  assert.equal(promptA.background, undefined);
  assert.equal(f.backgroundEvents.length, 0);

  // Background request from B does not pop into foreground A's chat.
  f.policy.request(f.wcB, "clipboard-read", (value) => { grantB = value; }, f.details(f.originB));
  const promptB = f.events.at(-1);
  assert.equal(promptB.sessionId, "B");
  assert.equal(promptB.generation, 22);
  assert.equal(promptB.background, true);
  assert.equal(f.backgroundEvents.length, 1);
  assert.equal(f.backgroundEvents[0].sessionId, "B");

  assert.equal(f.policy.pendingRequestsFor("A").length, 1);
  assert.equal(f.policy.pendingRequestsFor("B").length, 1);
  assert.equal(f.policy.pendingRequestsFor("C").length, 0);

  // Navigating A cancels only A's pending request.
  f.policy.cancelSession("A", "navigation");
  assert.equal(grantA, false);
  assert.equal(grantB, undefined);
  assert.equal(f.policy.pendingRequestsFor("A").length, 0);
  assert.equal(f.policy.pendingRequestsFor("B").length, 1);

  // Switching back re-pushes B's pending card as a snapshot.
  const beforeSnapshot = f.events.length;
  assert.equal(f.policy.emitPendingSnapshot("B"), 1);
  assert.equal(f.events.length, beforeSnapshot + 1);
  assert.equal(f.events.at(-1).requestId, promptB.requestId);
  assert.equal(f.events.at(-1).sessionId, "B");
  assert.equal(f.policy.emitPendingSnapshot("A"), 0);

  // Granting session B does not grant session A.
  assert.deepEqual(f.policy.respond(promptB.requestId, "allow-session"), { ok: true, granted: true });
  assert.equal(grantB, true);
  assert.equal(f.policy.check(f.wcB, "clipboard-read", f.originB, { isMainFrame: true }), true);
  assert.equal(f.policy.check(f.wcA, "clipboard-read", f.originA, { isMainFrame: true }), false);

  // Explicit session clear drops B's grants/denials without touching A's taint.
  f.policy.clearSession("B", "session-deleted");
  assert.equal(f.policy.check(f.wcB, "clipboard-read", f.originB, { isMainFrame: true }), false);
});

test("same-origin persistent decisions stay shared while temporary grants stay per session", () => {
  const f = multiSessionPolicyFixture({ sameOrigin: true });
  let grantedA;
  f.policy.request(f.wcA, "notifications", (value) => { grantedA = value; }, f.details(f.originA));
  const promptA = f.events.at(-1);
  f.setForeground("B");
  f.policy.request(f.wcB, "notifications", () => {}, f.details(f.originA));
  const promptB = f.events.at(-1);
  assert.equal(promptB.sessionId, "B");

  // Session allow on A does not grant B.
  f.policy.respond(promptA.requestId, "allow-session");
  assert.equal(grantedA, true);
  assert.equal(f.policy.check(f.wcB, "notifications", f.originA, { isMainFrame: true }), false);

  // Persisted allow is shared through the store across sessions.
  f.policy.respond(promptB.requestId, "allow-persist");
  assert.equal(f.store.get(f.originA, "notifications"), "allow");
  assert.equal(f.policy.check(f.wcA, "notifications", f.originA, { isMainFrame: true }), true);
  assert.equal(f.policy.check(f.wcB, "notifications", f.originA, { isMainFrame: true }), true);
});

test("background permission timeouts do not consume the 3-denial lock", async () => {
  const f = multiSessionPolicyFixture({ requestTimeoutMs: 10 });
  f.setForeground("A");
  const results = [];
  for (let index = 0; index < 4; index += 1) {
    f.policy.request(f.wcB, "clipboard-read", (value) => results.push(value), f.details(f.originB));
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.deepEqual(results, [false, false, false, false]);
  assert.equal(f.events.filter((event) => event.type === "permission_request").length, 4,
    "timeouts must not silence further prompts");
  assert.equal(f.events.filter((event) => event.type === "permission_resolved" && event.reason === "timeout").length, 4);

  // Explicit user denials still lock that session after 3 refusals.
  const fresh = multiSessionPolicyFixture();
  for (let index = 0; index < 3; index += 1) {
    fresh.policy.request(fresh.wcA, "clipboard-read", () => {}, fresh.details(fresh.originA));
    const prompt = fresh.events.filter((event) => event.type === "permission_request").at(-1);
    fresh.policy.respond(prompt.requestId, "deny");
  }
  const promptsBefore = fresh.events.filter((event) => event.type === "permission_request").length;
  let locked;
  fresh.policy.request(fresh.wcA, "clipboard-read", (value) => { locked = value; }, fresh.details(fresh.originA));
  assert.equal(locked, false);
  assert.equal(fresh.events.filter((event) => event.type === "permission_request").length, promptsBefore);
  // Denial lock on A does not lock B.
  let bPending;
  fresh.policy.request(fresh.wcB, "clipboard-read", (value) => { bPending = value; }, fresh.details(fresh.originB));
  assert.equal(bPending, undefined);
  assert.equal(fresh.policy.pendingRequestsFor("B").length, 1);
});

function multiSessionDisplayFixture({ deferredSources = null } = {}) {
  const makeFrame = (id, origin) => ({
    parent: null,
    frameTreeNodeId: id,
    origin,
    isDestroyed: () => false,
  });
  const frameA = makeFrame(20, "https://a.example");
  const frameB = makeFrame(30, "https://b.example");
  const wcA = { mainFrame: frameA, isDestroyed: () => false };
  const wcB = { mainFrame: frameB, isDestroyed: () => false };
  const entries = [
    { sessionId: "A", generation: 1, webContents: wcA, origin: "https://a.example" },
    { sessionId: "B", generation: 2, webContents: wcB, origin: "https://b.example" },
  ];
  const source = {
    id: "screen:1:0",
    name: "Screen 1",
    thumbnail: image("data:image/png;base64,preview"),
    appIcon: image(""),
  };
  const events = [];
  const backgroundEvents = [];
  let foreground = "A";
  let nextId = 0;
  const controller = new DisplayMediaController({
    desktopCapturer: {
      getSources: async () => {
        if (deferredSources) return deferredSources;
        return [source];
      },
    },
    listSessions: () => entries,
    sendToRenderer: (event) => events.push(event),
    isSessionForeground: (sessionId) => sessionId === foreground,
    onBackgroundRequest: (event) => backgroundEvents.push(event),
    platform: "win32",
    idFactory: () => `display-multi-${++nextId}`,
    requestTimeoutMs: 5_000,
    log: () => {},
  });
  const requestFor = (frame) => ({
    frame,
    securityOrigin: frame.origin,
    videoRequested: true,
    audioRequested: true,
    userGesture: true,
  });
  return {
    controller,
    entries,
    events,
    backgroundEvents,
    source,
    requestA: requestFor(frameA),
    requestB: requestFor(frameB),
    wcA,
    wcB,
    setForeground: (id) => { foreground = id; },
  };
}

test("display media cancels only the same session and re-pushes background snapshots", async () => {
  const f = multiSessionDisplayFixture();
  let streamA;
  await f.controller.handle(f.requestA, (value) => { streamA = value; });
  const promptA = f.events.find((event) => event.type === "display_source_request");
  assert.equal(promptA.sessionId, "A");
  assert.equal(promptA.generation, 1);
  assert.equal(promptA.background, undefined);

  let firstB;
  await f.controller.handle(f.requestB, (value) => { firstB = value; });
  const promptB = f.events.filter((event) => event.type === "display_source_request").at(-1);
  assert.equal(promptB.sessionId, "B");
  assert.equal(promptB.generation, 2);
  assert.equal(promptB.background, true);
  assert.equal(f.backgroundEvents.length, 1);
  assert.equal(f.backgroundEvents[0].sessionId, "B");
  assert.equal(f.controller.pendingForSession("A").length, 1);
  assert.equal(f.controller.pendingForSession("B").length, 1);

  // A second picker in B supersedes only B's chooser; A's stays alive.
  let secondB;
  await f.controller.handle(f.requestB, (value) => { secondB = value; });
  assert.deepEqual(firstB, {});
  assert.equal(streamA, undefined);
  assert.equal(f.controller.pendingForSession("A").length, 1);
  assert.equal(f.controller.pendingForSession("B").length, 1);

  // Snapshot re-push for B does not emit A's picker.
  const countBefore = f.events.length;
  assert.equal(f.controller.emitPendingSnapshot("B"), 1);
  assert.equal(f.events.length, countBefore + 1);
  assert.equal(f.events.at(-1).type, "display_source_request");
  assert.equal(f.events.at(-1).sessionId, "B");
  assert.equal(f.controller.emitPendingSnapshot("C"), 0);

  // Cancel only B; A still pending and can be answered.
  f.controller.cancelSession("B", "navigation");
  assert.deepEqual(secondB, {});
  assert.equal(streamA, undefined);
  assert.equal(f.controller.pendingForSession("A").length, 1);
  const resolvedA = f.controller.respond(promptA.requestId, f.source.id, true);
  assert.deepEqual(resolvedA, { ok: true, granted: true });
  assert.equal(streamA.video, f.source);
  assert.equal(f.events.at(-1).type, "display_source_resolved");
  assert.equal(f.events.at(-1).sessionId, "A");
});

test("display media rejects a request when its session generation changes while enumerating", async () => {
  let releaseSources;
  const deferred = new Promise((resolve) => { releaseSources = resolve; });
  const f = multiSessionDisplayFixture({ deferredSources: deferred });
  let streams = "pending";
  const pending = f.controller.handle(f.requestB, (value) => { streams = value; });
  // Generation changes before the picker is created (crash/reclaim race).
  f.entries[1].generation = 3;
  releaseSources([f.source]);
  await pending;
  assert.deepEqual(streams, {});
  assert.equal(f.controller.pendingForSession("B").length, 0);
  assert.equal(f.events.filter((event) => event.type === "display_source_request").length, 0);
});

test("permission snapshot replay includes session/generation, clears background on foreground switch, and never re-registers background notices", () => {
  const f = multiSessionPolicyFixture();
  f.setForeground("A");
  f.policy.request(f.wcB, "clipboard-read", () => {}, f.details(f.originB));
  const initial = f.events.at(-1);
  assert.equal(initial.sessionId, "B");
  assert.equal(initial.generation, 22);
  assert.equal(initial.background, true);
  assert.equal(initial.requestId, "multi-1");
  assert.equal(initial.origin, f.originB);
  assert.equal(initial.permission, "clipboard-read");
  assert.equal(initial.canPersist, false);
  assert.equal(f.backgroundEvents.length, 1);

  // Replay while the session is still background: complete snapshot, no duplicate notice.
  const beforeReplay = f.events.length;
  assert.equal(f.policy.emitPendingSnapshot("B"), 1);
  assert.equal(f.events.length, beforeReplay + 1);
  const backgroundReplay = f.events.at(-1);
  assert.equal(backgroundReplay.sessionId, "B");
  assert.equal(backgroundReplay.generation, 22);
  assert.equal(backgroundReplay.background, true);
  assert.equal(backgroundReplay.requestId, initial.requestId);
  assert.equal(f.backgroundEvents.length, 1, "replay must not register onBackgroundRequest again");

  const pendingWhileBackground = f.policy.pendingRequestsFor("B");
  assert.equal(pendingWhileBackground.length, 1);
  assert.equal(pendingWhileBackground[0].sessionId, "B");
  assert.equal(pendingWhileBackground[0].generation, 22);
  assert.equal(pendingWhileBackground[0].background, true);

  // Switching back to B clears background on snapshots and replay events.
  f.setForeground("B");
  const pendingForeground = f.policy.pendingRequestsFor("B");
  assert.equal(pendingForeground.length, 1);
  assert.equal(pendingForeground[0].sessionId, "B");
  assert.equal(pendingForeground[0].generation, 22);
  assert.equal("background" in pendingForeground[0], false);
  const beforeForegroundReplay = f.events.length;
  assert.equal(f.policy.emitPendingSnapshot("B"), 1);
  assert.equal(f.events.length, beforeForegroundReplay + 1);
  const foregroundReplay = f.events.at(-1);
  assert.equal(foregroundReplay.sessionId, "B");
  assert.equal(foregroundReplay.generation, 22);
  assert.equal(foregroundReplay.background, undefined);
  assert.equal("background" in foregroundReplay, false);
  assert.equal(foregroundReplay.requestId, initial.requestId);
  assert.equal(f.backgroundEvents.length, 1, "foreground replay is not a background notice");

  f.policy.respond(initial.requestId, "allow-session");
  const resolved = f.events.at(-1);
  assert.equal(resolved.type, "permission_resolved");
  assert.equal(resolved.sessionId, "B");
  assert.equal(resolved.generation, 22);
  assert.equal("background" in resolved, false);
});

test("display picker snapshots keep full fields and replay without duplicate background notices", async () => {
  const f = multiSessionDisplayFixture();
  f.setForeground("A");
  let streamsB;
  await f.controller.handle(f.requestB, (value) => { streamsB = value; });
  const initial = f.events.filter((event) => event.type === "display_source_request").at(-1);
  assert.equal(initial.sessionId, "B");
  assert.equal(initial.generation, 2);
  assert.equal(initial.background, true);
  assert.equal(initial.origin, "https://b.example");
  assert.equal(initial.audioAvailable, true);
  assert.equal(initial.sources.length, 1);
  assert.equal(initial.requestId, "display-multi-1");
  assert.equal(f.backgroundEvents.length, 1);

  const pendingBackground = f.controller.pendingForSession("B");
  assert.equal(pendingBackground.length, 1);
  assert.equal(pendingBackground[0].sessionId, "B");
  assert.equal(pendingBackground[0].generation, 2);
  assert.equal(pendingBackground[0].background, true);
  assert.equal(pendingBackground[0].sources[0].id, f.source.id);

  // Replay in background: full snapshot, background flag remains, no duplicate notice.
  const beforeReplay = f.events.length;
  assert.equal(f.controller.emitPendingSnapshot("B"), 1);
  assert.equal(f.events.length, beforeReplay + 1);
  const backgroundReplay = f.events.at(-1);
  assert.equal(backgroundReplay.background, true);
  assert.equal(backgroundReplay.sessionId, "B");
  assert.equal(backgroundReplay.generation, 2);
  assert.equal(backgroundReplay.sources[0].id, f.source.id);
  assert.equal(f.backgroundEvents.length, 1, "replay must not register onBackgroundRequest again");

  // Switching back clears background on both snapshot descriptors and replay events.
  f.setForeground("B");
  const pendingForeground = f.controller.pendingForSession("B");
  assert.equal(pendingForeground.length, 1);
  assert.equal(pendingForeground[0].sessionId, "B");
  assert.equal(pendingForeground[0].generation, 2);
  assert.equal("background" in pendingForeground[0], false);
  assert.equal(pendingForeground[0].sources[0].id, f.source.id);
  const beforeForegroundReplay = f.events.length;
  assert.equal(f.controller.emitPendingSnapshot("B"), 1);
  assert.equal(f.events.length, beforeForegroundReplay + 1);
  const foregroundReplay = f.events.at(-1);
  assert.equal(foregroundReplay.sessionId, "B");
  assert.equal(foregroundReplay.generation, 2);
  assert.equal("background" in foregroundReplay, false);
  assert.equal(f.backgroundEvents.length, 1);

  assert.deepEqual(f.controller.respond(initial.requestId, f.source.id, false), { ok: true, granted: true });
  assert.equal(streamsB.video, f.source);
  const resolved = f.events.at(-1);
  assert.equal(resolved.type, "display_source_resolved");
  assert.equal(resolved.sessionId, "B");
  assert.equal(resolved.generation, 2);
  assert.equal("background" in resolved, false);
});
