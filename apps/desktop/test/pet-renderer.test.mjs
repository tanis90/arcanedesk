import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { createMiniDom } from "./fixtures/mini-dom.mjs";

const root = new URL("../src/renderer/", import.meta.url);
const utilsSource = readFileSync(new URL("pet-renderer-utils.js", root), "utf8");
const htmlSource = readFileSync(new URL("pet.html", root), "utf8");
const cssSource = readFileSync(new URL("pet.css", root), "utf8");
const jsSource = readFileSync(new URL("pet.js", root), "utf8");

const context = vm.createContext({ setTimeout, clearTimeout, console });
vm.runInContext(utilsSource, context);
const U = context.ArcanePetUtils;
const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

test("role and locale resolution prefer query, then snapshot, then storage and navigator", () => {
  assert.equal(U.resolvePetRole("?role=popover&lang=en-US"), "popover");
  assert.equal(U.resolvePetRole("?surface=bubble"), "popover");
  assert.equal(U.resolvePetRole("?surface=icon"), "icon");
  assert.equal(U.resolvePetRole("?role=icon"), "icon");
  assert.equal(U.resolvePetRole(""), "icon");
  assert.equal(U.resolveLocale({ search: "?lang=en-US", snapshotLocale: "zh-CN", storedLocale: "zh-CN", navigatorLocale: "zh-CN" }), "en-US");
  assert.equal(U.resolveLocale({ search: "", snapshotLocale: "zh-CN", storedLocale: "en-US", navigatorLocale: "en-US" }), "zh-CN");
  assert.equal(U.resolveLocale({ search: "", snapshotLocale: null, storedLocale: "zh-CN", navigatorLocale: "en-US" }), "zh-CN");
  assert.equal(U.resolveLocale({ search: "", snapshotLocale: null, storedLocale: null, navigatorLocale: "zh-CN" }), "zh-CN");
  assert.equal(U.resolveLocale({ search: "", snapshotLocale: null, storedLocale: null, navigatorLocale: "en-US" }), "en-US");
  assert.equal(U.translate("en-US", "notif.badge", { count: 3 }), "+3");
  assert.equal(U.translate("zh-CN", "state.queued"), "等待槽位");
});

test("every pet message key exists in both zh-CN and en-US", () => {
  const zh = Object.keys(U.PET_MESSAGES["zh-CN"]).sort();
  const en = Object.keys(U.PET_MESSAGES["en-US"]).sort();
  assert.deepEqual(en, zh);
  for (const key of zh) {
    assert.ok(U.PET_MESSAGES["zh-CN"][key].trim(), `empty zh key ${key}`);
    assert.ok(U.PET_MESSAGES["en-US"][key].trim(), `empty en key ${key}`);
  }
});

test("snapshot normalization maps every task state and tolerates missing or broken input", () => {
  const empty = U.normalizeSnapshot(null);
  assert.equal(empty.state, "idle");
  assert.equal(empty.sessionId, "");
  assert.equal(empty.messages.length, 0);
  assert.equal(empty.onboardingVersion, 1);
  assert.equal(empty.onboardingSeen, false);
  assert.equal(U.normalizeSnapshot("broken").state, "idle");

  const cases = [
    [{ task: { state: "running" } }, "running"],
    [{ task: { state: "thinking" } }, "thinking"],
    [{ task: { state: "queued" } }, "queued"],
    [{ task: { state: "waiting_user" } }, "waiting"],
    [{ task: { state: "completed" } }, "completed"],
    [{ task: { state: "failed" } }, "failed"],
    [{ task: { state: "stopped" } }, "idle"],
    [{ status: { state: "streaming" } }, "running"],
    [{ running: true }, "running"],
  ];
  for (const [raw, expected] of cases) {
    assert.equal(U.normalizeSnapshot(raw).state, expected, JSON.stringify(raw));
  }
  const withAttention = U.normalizeSnapshot({ attention: { id: "a1", question: "要改吗？", options: ["是", { label: "否", value: "no" }] } });
  assert.equal(withAttention.state, "waiting");
  assert.equal(withAttention.waiting, true);
  assert.deepEqual(plain(withAttention.attention.options), [
    { label: "是", value: "是" },
    { label: "否", value: "no" },
  ]);
  const withMessages = U.normalizeSnapshot({
    sessionId: "s1",
    messages: [{ id: "m1", role: "attention", question: "继续？" }],
  });
  assert.equal(withMessages.state, "waiting");
  assert.equal(withMessages.attention.question, "继续？");
});

test("command-service pet snapshot shape maps history tools, attentions, queue and pet UI state", () => {
  const raw = {
    ok: true,
    sessionId: "S1",
    mode: "prep",
    generation: 7,
    session: { id: "S1", name: "酒馆战役" },
    busy: true,
    task: { id: "T1", state: "running", error: null },
    attentions: [
      { id: "a1", taskId: "T1", question: "要建卡吗？", options: ["通用人类", "平民"], state: "pending" },
      { id: "a0", taskId: "T0", question: "旧问题", options: [], state: "answered" },
    ],
    queued: [{ id: "in-1", commandId: "c1", text: "先掷先攻", imageCount: 0 }],
    queue: undefined,
    history: [
      { key: "h1", role: "user", text: "看看酒馆" },
      {
        key: "h2",
        role: "assistant",
        text: "已读取。",
        toolCalls: [
          { id: "call-1", name: "foundry_scene_get", hasResult: true, isError: false, argsSummary: "scene: 酒馆", resultSummary: "4 人" },
          { id: "call-2", name: "foundry_actor_get", hasResult: false, isError: true, argsSummary: "actor: ?" },
        ],
      },
    ],
    requiresFullChat: { approvals: 1, needed: true },
    pet: {
      state: "PET_EXPANDED",
      mode: "PET_EXPANDED",
      sessionId: "S1",
      pinned: true,
      dnd: true,
      dragging: false,
      onboardingRequired: false,
      onboardingVersion: 1,
      taskState: "running",
    },
  };
  const snap = U.normalizeSnapshot(raw);
  assert.equal(snap.sessionId, "S1");
  assert.equal(snap.sessionTitle, "酒馆战役");
  assert.equal(snap.state, "running");
  assert.equal(snap.mode, "prep");
  assert.equal(snap.generation, 7);
  assert.equal(snap.expanded, true);
  assert.equal(snap.pinned, true);
  assert.equal(snap.dnd, true);
  assert.equal(snap.onboardingSeen, true);
  assert.equal(snap.onboardingVersion, 1);
  assert.equal(snap.requiresFullChat, true);
  assert.equal(snap.attention.id, "a1");
  assert.equal(snap.attention.question, "要建卡吗？");
  assert.equal(snap.attention.options.length, 2);
  assert.equal(snap.queued.length, 1);
  assert.equal(snap.queued[0].steerable, true);
  assert.equal(snap.messages.length, 4);
  assert.equal(snap.messages[0].role, "user");
  assert.equal(snap.messages[0].id, "h1");
  assert.equal(snap.messages[1].text, "已读取。");
  assert.equal(snap.messages[2].role, "tool");
  assert.equal(snap.messages[2].tool.name, "foundry_scene_get");
  assert.equal(snap.messages[2].tool.status, "ok");
  assert.equal(snap.messages[2].tool.callId, "call-1");
  assert.equal(snap.messages[3].tool.status, "err");
  assert.equal(snap.messages[3].tool.callId, "call-2");
});

test("recent messages keep only the last 20 and expose plain text plus compact tool cards", () => {
  const messages = Array.from({ length: 26 }, (_, i) => ({
    id: `m${i}`,
    role: i === 25 ? "tool" : i % 2 ? "assistant" : "user",
    text: i === 25 ? "" : `**msg ${i}**`,
    tool: { name: "foundry_scene_get", input: { scene: "鸦巢酒馆" }, state: "ok", output: "4 名角色" },
  }));
  const snap = U.normalizeSnapshot({ messages });
  const recent = U.selectRecentMessages(snap.messages, 20);
  assert.equal(recent.length, 20);
  assert.equal(recent[0].id, "m6");
  assert.equal(recent[0].text, "**msg 6**", "renderer keeps text raw so no markdown chain is loaded");
  const tool = recent.at(-1);
  assert.equal(tool.role, "tool");
  assert.equal(tool.tool.name, "foundry_scene_get");
  assert.equal(tool.tool.status, "ok");
  assert.match(tool.tool.arg, /鸦巢酒馆/);
  assert.equal(tool.tool.output, "4 名角色");

  const failedTool = U.normalizeSnapshot({ messages: [{ role: "tool", tool: "foundry_actor_get", state: "failed", error: "boom" }] }).messages[0];
  assert.equal(failedTool.tool.status, "err");
  assert.equal(failedTool.tool.output, "boom");
});

test("complex attentions stay pointable to full chat while ordinary questions are answerable", () => {
  const question = U.normalizeAttention({ id: "q1", kind: "request_user_input", question: "选哪个？", options: [{ label: "A", value: "a" }] });
  assert.equal(question.complex, false);
  assert.equal(question.pending, true);
  const approval = U.normalizeAttention({ id: "a1", kind: "tool_approval", question: "允许？" });
  assert.equal(approval.complex, true);
  const display = U.normalizeAttention({ id: "d1", kind: "display_source", question: "共享屏幕" });
  assert.equal(display.complex, true);
  const resolved = U.normalizeAttention({ id: "r1", question: "ok", state: "answered" });
  assert.equal(resolved.pending, false);
  const snap = U.normalizeSnapshot({ attention: resolved });
  assert.equal(snap.attention, null);
});

test("queued inputs are displayed and only explicit ids can steer", () => {
  const snap = U.normalizeSnapshot({
    task: { state: "queued" },
    queued: [{ id: "in-1", text: "先掷先攻" }, { text: "再看地图" }],
  });
  assert.equal(snap.state, "queued");
  assert.equal(snap.queued.length, 2);
  assert.equal(snap.queued[0].steerable, true);
  assert.equal(snap.queued[1].steerable, false);
});

test("cross-session notifications exclude the current session and aggregate under do-not-disturb", () => {
  const notifications = U.normalizeSnapshot({
    notifications: [
      { id: "n1", sessionId: "A", state: "completed", title: "A done" },
      { id: "n2", sessionId: "B", state: "failed", title: "B failed" },
      { id: "n2", sessionId: "B", state: "failed", title: "duplicate" },
      { id: "n3", sessionId: "B", state: "waiting_user", title: "B waiting" },
    ],
  }).notifications;
  assert.equal(notifications.length, 3);
  assert.equal(notifications[2].kind, "waiting");

  const normal = U.aggregateNotifications(notifications, { currentSessionId: "A", dnd: false });
  assert.equal(normal.badgeCount, 0);
  assert.deepEqual(plain(normal.visible.map((n) => n.id)), ["n2", "n3"]);
  assert.equal(normal.aggregated.length, 0);

  const dnd = U.aggregateNotifications(notifications, { currentSessionId: "A", dnd: true });
  assert.equal(dnd.badgeCount, 2);
  assert.deepEqual(plain(dnd.visible), []);
  assert.deepEqual(plain(dnd.aggregated.map((n) => n.id)), ["n2", "n3"]);
});

test("blur suppression holds for pinned, draft, attachments, running, waiting, picker, menu and notification nav", () => {
  assert.equal(U.shouldHoldBubbleOnBlur({}).hold, false);
  const cases = [
    [{ pinned: true }, "pinned"],
    [{ draft: "  还有字" }, "draft"],
    [{ attachments: [{ name: "a.png" }] }, "attachments"],
    [{ running: true }, "running"],
    [{ waiting: true }, "waiting"],
    [{ filePickerOpen: true }, "filePickerOpen"],
    [{ menuOpen: true }, "menuOpen"],
    [{ notificationNav: true }, "notificationNav"],
    [{ restoring: true }, "restoring"],
  ];
  for (const [input, reason] of cases) {
    const result = U.shouldHoldBubbleOnBlur(input);
    assert.equal(result.hold, true, reason);
    assert.ok(result.reasons.includes(reason), reason);
  }
  assert.equal(U.shouldHoldBubbleOnBlur({ draft: "   " }).hold, false);
});

test("blur close waits 200ms and re-checks suppression when the timer fires", () => {
  let now = 0;
  let timers = [];
  let nextId = 1;
  let closed = 0;
  let hold = false;
  const arbiter = U.createBlurCloseArbiter({
    delayMs: U.GESTURE.BLUR_DELAY_MS,
    setTimeoutFn: (fn, ms) => {
      const id = nextId++;
      timers.push({ id, at: now + ms, fn });
      return id;
    },
    clearTimeoutFn: (id) => {
      timers = timers.filter((timer) => timer.id !== id);
    },
    shouldHold: () => hold,
    onClose: () => {
      closed += 1;
    },
  });
  function advance(ms) {
    const target = now + ms;
    const due = timers.filter((timer) => timer.at <= target).sort((a, b) => a.at - b.at);
    for (const timer of due) {
      timers = timers.filter((item) => item !== timer);
      now = timer.at;
      timer.fn();
    }
    now = target;
  }
  assert.equal(arbiter.schedule(), true);
  advance(199);
  assert.equal(closed, 0);
  advance(1);
  assert.equal(closed, 1);

  hold = true;
  assert.equal(arbiter.schedule(), false);
  advance(300);
  assert.equal(closed, 1);

  hold = false;
  assert.equal(arbiter.schedule(), true);
  advance(100);
  hold = true;
  advance(150);
  assert.equal(closed, 1, "re-checked when the 200ms timer fires");
  arbiter.cancel();
  assert.equal(arbiter.pending(), false);
});

test("onboarding is versioned and only re-appears when the version increases", () => {
  assert.equal(U.shouldShowOnboarding(0, 1), true);
  assert.equal(U.shouldShowOnboarding(1, 1), false);
  assert.equal(U.shouldShowOnboarding(1, 2), true);
  const seen = U.normalizeSnapshot({ onboardingVersion: 2, onboardingSeenVersion: 1 });
  assert.equal(seen.onboardingSeen, false);
  const legacy = U.normalizeSnapshot({ onboardingVersion: 2, onboardingSeen: true });
  assert.equal(legacy.onboardingSeen, true);
});

test("foundry session switching lists only sessions with an active Foundry view", () => {
  const sessions = [
    { id: "A", title: "A", hasFoundry: true },
    { id: "B", title: "B", panelOpen: true },
    { id: "C", title: "C", hasFoundry: false, panelOpen: false },
    { id: "D", title: "D", foundryAvailable: true, active: true },
    { id: "A", title: "dup", hasFoundry: true },
  ];
  assert.deepEqual(U.selectFoundrySessions(sessions).map((s) => s.id), ["D", "A", "B"]);
  assert.deepEqual(U.selectFoundrySessions([]), []);
});

test("prompt/respond payloads and attachments keep shared-host validation inputs intact", () => {
  const snap = U.normalizeSnapshot({
    sessionId: "S1",
    mode: "prep",
    generation: 4,
    taskId: "T1",
    attention: { id: "att1", commandId: "cmd1", question: "继续？" },
  });
  assert.equal(U.buildPromptPayload("  ", [], snap), null);
  const payload = U.buildPromptPayload(" 查一下 NPC ", [{ name: "map.png", mimeType: "image/png", data: "QUJD" }, { name: "bad", data: "" }], snap);
  assert.equal(payload.text, "查一下 NPC");
  assert.deepEqual(plain(payload.images), [{ data: "QUJD", mimeType: "image/png" }]);
  assert.deepEqual(plain(payload.context), { sessionId: "S1", mode: "prep", generation: 4, taskId: "T1" });

  assert.deepEqual(plain(U.buildRespondRequest(snap, "继续")), {
    sessionId: "S1",
    taskId: "T1",
    attentionId: "att1",
    commandId: "cmd1",
    response: "继续",
    mode: "prep",
    generation: 4,
  });

  const attachment = U.dataUrlToAttachment("data:image/png;base64,QUJD", "map.png");
  assert.equal(attachment.mimeType, "image/png");
  assert.equal(attachment.type, "image/png");
  assert.equal(attachment.data, "QUJD");
  assert.equal(attachment.dataUrl, "data:image/png;base64,QUJD");
  assert.equal(U.isImageFile({ type: "image/webp" }), true);
  assert.equal(U.isImageFile({ type: "text/plain" }), false);
  assert.equal(U.formatToolSummary("foundry_scene_get", { scene: "鸦巢酒馆", extra: "a very long argument that should be shortened" }).includes("foundry_scene_get"), true);
  assert.ok(U.formatToolSummary("x", { a: "1".repeat(200) }).length < 90);
});

test("pet bridge adapter maps the whitelist API and fails safely when optional methods are absent", async () => {
  const calls = [];
  const listeners = [];
  const raw = {
    snapshot: async () => ({ sessionId: "S1" }),
    prompt: async (...args) => { calls.push(["prompt", args]); return { ok: true }; },
    abort: async (context) => { calls.push(["abort", context]); },
    respond: async (payload) => { calls.push(["respond", payload]); },
    queuedInput: async (context, inputId, action) => { calls.push(["queuedInput", context, inputId, action]); },
    setComposerState: async (state) => { calls.push(["setComposerState", state]); },
    setExpanded: async (expanded) => { calls.push(["setExpanded", expanded]); },
    exit: async (reason) => { calls.push(["exit", reason]); },
    moveBy: async (dx, dy) => { calls.push(["moveBy", dx, dy]); },
    setPosition: async (x, y) => { calls.push(["setPosition", x, y]); },
    setPinned: async (pinned) => { calls.push(["setPinned", pinned]); },
    setMenuState: async (open) => { calls.push(["setMenuState", open]); },
    openFullChat: async (payload) => { calls.push(["openFullChat", payload]); },
    events: {
      subscribe: (handler) => {
        listeners.push(handler);
        return { unsubscribe: () => { listeners.pop(); } };
      },
    },
  };
  const bridge = U.createPetBridge(raw);
  assert.equal(bridge.available("snapshot"), true);
  assert.equal(bridge.available("setDnd"), false);
  assert.deepEqual(await bridge.snapshot(), { sessionId: "S1" });
  await bridge.prompt("hi", [], { sessionId: "S1" });
  await bridge.abort({ sessionId: "S1" });
  await bridge.respond({ sessionId: "S1", response: "yes" });
  await bridge.queuedInput("q1", "steer", { sessionId: "S1" });
  await bridge.setExpanded(true);
  await bridge.exit("menu");
  await bridge.moveBy(4, -2);
  await bridge.setPosition(120, 80);
  await bridge.setPinned(true);
  await bridge.setMenuState(false);
  await bridge.setComposerState({ hasDraft: true, hasAttachments: true });
  await bridge.openFullChat({ reason: "double-click", sessionId: "S1" });
  const unsubscribe = bridge.subscribe(() => {});
  assert.equal(listeners.length, 1);
  unsubscribe();
  assert.equal(listeners.length, 0);
  assert.deepEqual(calls.map((call) => call[0]), [
    "prompt", "abort", "respond", "queuedInput", "setExpanded", "exit",
    "moveBy", "setPosition", "setPinned", "setMenuState", "setComposerState", "openFullChat",
  ]);
  assert.deepEqual(calls.find((call) => call[0] === "moveBy").slice(1), [4, -2]);
  assert.deepEqual(plain(calls.find((call) => call[0] === "queuedInput").slice(1)), [{ sessionId: "S1" }, "q1", "steer"]);
  assert.deepEqual(plain(calls.find((call) => call[0] === "setComposerState").slice(1)), [{ hasDraft: true, hasAttachments: true }]);

  await assert.rejects(() => bridge.setDnd(true), (error) => error.code === "PET_BRIDGE_UNAVAILABLE" && error.method === "setDnd");
  await assert.rejects(() => bridge.switchSession("B"), (error) => error.code === "PET_BRIDGE_UNAVAILABLE");
  await assert.rejects(() => bridge.confirmOnboarding(1), (error) => error.code === "PET_BRIDGE_UNAVAILABLE");
  const empty = U.createPetBridge(undefined);
  await assert.rejects(() => empty.snapshot(), (error) => error.code === "PET_BRIDGE_UNAVAILABLE");
  assert.throws(() => empty.subscribe(() => {}), (error) => error.code === "PET_BRIDGE_UNAVAILABLE");
});

test("pet bridge adapter supports legacy updateQueuedInput ordering and endDrag commit semantics", async () => {
  const calls = [];
  const raw = {
    updateQueuedInput: async (...args) => { calls.push(["updateQueuedInput", args]); },
    setPosition: async (x, y) => { calls.push(["setPosition", x, y]); },
    endDrag: async (payload) => { calls.push(["endDrag", payload]); },
  };
  const bridge = U.createPetBridge(raw);
  await bridge.queuedInput("in-1", "steer", { sessionId: "S1" });
  assert.deepEqual(plain(calls[0]), ["updateQueuedInput", [{ sessionId: "S1" }, "in-1", "steer"]]);
  await bridge.dragEnd(30, -12, { position: { x: 100, y: 200 } });
  assert.deepEqual(plain(calls[1]), ["endDrag", { dx: 30, dy: -12 }]);
  const withoutEndDrag = U.createPetBridge({
    setPosition: async (x, y) => { calls.push(["setPosition", x, y]); },
  });
  await withoutEndDrag.dragEnd(30, -12, { position: { x: 100, y: 200 } });
  assert.deepEqual(plain(calls.at(-1)), ["setPosition", 130, 188]);
  await withoutEndDrag.dragEnd(5, 6, { position: null });
  assert.deepEqual(plain(calls.at(-1)), ["setPosition", 5, 6]);
});

test("native pickImages selects, cancels, fails and falls back without guessing blur release", async () => {
  const png = { data: "QUJD", mimeType: "image/png" };
  const jpg = { data: "REVG", mimeType: "image/jpeg" };
  const calls = [];
  const bridge = U.createPetBridge({
    pickImages: async () => {
      calls.push("pickImages");
      return { ok: true, cancelled: false, images: [png, jpg] };
    },
  });
  await bridge.pickImages();
  assert.deepEqual(calls, ["pickImages"]);

  const selected = await U.pickNativeImages({
    pickImages: () => bridge.pickImages(),
    existingCount: 0,
    maxAttachments: 6,
  });
  assert.equal(selected.status, "selected");
  assert.deepEqual(plain(selected.attachments), [
    { name: "image-1.png", type: "image/png", mimeType: "image/png", data: "QUJD", dataUrl: "data:image/png;base64,QUJD" },
    { name: "image-2.jpg", type: "image/jpeg", mimeType: "image/jpeg", data: "REVG", dataUrl: "data:image/jpeg;base64,REVG" },
  ]);

  const cancelled = await U.pickNativeImages({
    pickImages: async () => ({ ok: true, cancelled: true, images: [] }),
    existingCount: 2,
    maxAttachments: 6,
  });
  assert.deepEqual(plain(cancelled), { status: "cancelled", attachments: [], skipped: 0 });

  const failedError = Object.assign(new Error("dialog failed"), { code: "IMAGE_PICKER_FAILED" });
  const failed = await U.pickNativeImages({
    pickImages: async () => { throw failedError; },
  });
  assert.equal(failed.status, "error");
  assert.equal(failed.error.message, "dialog failed");
  assert.equal(U.shouldFallbackToFileInput(failedError), false);

  const unavailable = Object.assign(new Error("unavailable"), { code: "IMAGE_PICKER_UNAVAILABLE" });
  const unavailableResult = await U.pickNativeImages({
    pickImages: async () => { throw unavailable; },
  });
  assert.equal(unavailableResult.status, "fallback");
  assert.equal(U.shouldFallbackToFileInput(unavailable), true);

  const missingBridge = await U.pickNativeImages({
    pickImages: async () => { throw new U.PetBridgeUnavailableError("pickImages"); },
  });
  assert.equal(missingBridge.status, "fallback");
  assert.equal(U.shouldFallbackToFileInput(new U.PetBridgeUnavailableError("pickImages")), true);

  const notInPet = Object.assign(new Error("not in pet"), { code: "NOT_IN_PET" });
  const notInPetResult = await U.pickNativeImages({
    pickImages: async () => ({ ok: false, code: "NOT_IN_PET", error: "not in pet" }),
  });
  assert.equal(notInPetResult.status, "error");
  assert.equal(U.shouldFallbackToFileInput(notInPet), false);
  const thrownNotInPet = await U.pickNativeImages({ pickImages: async () => { throw notInPet; } });
  assert.equal(thrownNotInPet.status, "error");

  const limited = await U.pickNativeImages({
    pickImages: async () => ({ ok: true, images: [png, jpg, png] }),
    existingCount: 5,
    maxAttachments: 6,
  });
  assert.equal(limited.status, "selected");
  assert.equal(limited.attachments.length, 1, "UI never exceeds the 6 image cap");
  assert.equal(limited.overflow, 2);
  assert.equal(limited.skipped, 2);

  let calledFull = false;
  const full = await U.pickNativeImages({
    pickImages: async () => { calledFull = true; return { ok: true, images: [png] }; },
    existingCount: 6,
    maxAttachments: 6,
  });
  assert.equal(full.status, "limit");
  assert.equal(full.attachments.length, 0);
  assert.equal(calledFull, false, "picker is not opened when six images are already attached");

  const invalid = await U.pickNativeImages({
    pickImages: async () => ({
      ok: true,
      images: [{ data: "", mimeType: "image/png" }, { data: "WA==", mimeType: "text/plain" }, { data: "QQ==", mimeType: "image/webp" }],
    }),
  });
  assert.equal(invalid.status, "selected");
  assert.equal(invalid.attachments.length, 1);
  assert.equal(invalid.attachments[0].mimeType, "image/webp");
  assert.equal(invalid.invalid, 2);
});

test("pet bridge adapter uses the preload drag lifecycle and surfaces ok:false results as errors", async () => {
  const calls = [];
  const raw = {
    dragStart: async () => { calls.push(["dragStart"]); return { ok: true, position: { x: 1, y: 2 } }; },
    dragMove: async () => { calls.push(["dragMove"]); return { ok: true }; },
    dragEnd: async () => { calls.push(["dragEnd"]); return { ok: true }; },
    dragCancel: async () => { calls.push(["dragCancel"]); return { ok: true }; },
    moveBy: async () => { calls.push(["moveBy"]); return { ok: true }; },
    setPosition: async () => { calls.push(["setPosition"]); return { ok: true }; },
    prompt: async () => ({ ok: false, code: "MODEL_PROVIDER_KEY_REQUIRED", error: "Model provider is not configured" }),
    showMenu: async () => ({ ok: true }),
  };
  const bridge = U.createPetBridge(raw);
  await bridge.dragStart();
  await bridge.dragMove(10, 5);
  await bridge.dragEnd(10, 5, {});
  await bridge.dragCancel(10, 5);
  assert.deepEqual(calls, [["dragStart"], ["dragMove"], ["dragEnd"], ["dragCancel"]]);
  await assert.rejects(
    () => bridge.prompt("hello", [], {}),
    (error) => error.code === "MODEL_PROVIDER_KEY_REQUIRED" && /not configured/.test(error.message),
  );
  await bridge.requestMenu({ x: 1, y: 2 });
  assert.deepEqual(calls.at(-1), ["dragCancel"]);
});

test("event routing accepts full snapshots, partial patches, notification-nav and menu actions", () => {
  const base = { sessionId: "S1", task: { state: "running" }, expanded: false };
  const full = U.applyPetEvent(base, { type: "snapshot", snapshot: { sessionId: "S2" } });
  assert.deepEqual(plain(full.snapshot), { sessionId: "S2" });
  const wrapped = U.applyPetEvent(base, { snapshot: { sessionId: "S2" }, notificationNav: true, action: "restore" });
  assert.equal(wrapped.snapshot.sessionId, "S2");
  assert.equal(wrapped.notificationNav, true);
  assert.equal(wrapped.action, "restore");
  const nav = U.applyPetEvent(base, { type: "notification-nav" });
  assert.equal(nav.notificationNav, true);
  assert.equal(nav.refresh, true);
  const action = U.applyPetEvent(base, { type: "menu-action", action: "exit" });
  assert.equal(action.action, "exit");
  assert.equal(action.menuClosed, true);
  const patch = U.applyPetEvent(base, { type: "state", task: "waiting_user", expanded: true });
  assert.equal(patch.snapshot.task, "waiting_user");
  assert.equal(patch.snapshot.expanded, true);
  assert.equal(patch.snapshot.sessionId, "S1");
  assert.equal(U.normalizeSnapshot(patch.snapshot).state, "waiting");
  const dnd = U.applyPetEvent(base, { type: "dnd", value: true });
  assert.equal(dnd.snapshot.dnd, true);
  const unknown = U.applyPetEvent(base, { type: "message_delta" });
  assert.equal(unknown.refresh, true);

  const petSnapshot = U.applyPetEvent(base, {
    type: "pet_snapshot",
    sessionId: "S1",
    snapshot: { sessionId: "S1", task: { state: "waiting_user" }, attentions: [{ id: "a1", question: "?" }] },
    pet: { state: "PET_EXPANDED", pinned: true, dnd: false, onboardingRequired: true },
  });
  const normalized = U.normalizeSnapshot(petSnapshot.snapshot);
  assert.equal(normalized.state, "waiting");
  assert.equal(normalized.expanded, true);
  assert.equal(normalized.pinned, true);
  assert.equal(normalized.attention.id, "a1");
  assert.equal(normalized.onboardingSeen, false);

  const petState = U.applyPetEvent(base, {
    type: "pet_state",
    sessionId: "S1",
    state: "PET_COLLAPSED",
    pinned: false,
    dnd: true,
    taskState: "queued",
    onboardingRequired: false,
  });
  const collapsed = U.normalizeSnapshot(petState.snapshot);
  assert.equal(collapsed.expanded, false);
  assert.equal(collapsed.dnd, true);
  assert.equal(collapsed.state, "queued");
  assert.equal(collapsed.onboardingSeen, true);

  const toast = U.applyPetEvent(base, {
    type: "task_toast",
    toast: { id: "S2:task:1:completed", sessionId: "S2", kind: "completed", name: "S2", key: "task:1:completed" },
  });
  assert.equal(U.normalizeSnapshot(toast.snapshot).notifications.length, 1);
  const removed = U.applyPetEvent(toast.snapshot, { type: "task_toast", action: "remove", key: "S2:task:1:completed" });
  assert.equal(U.normalizeSnapshot(removed.snapshot).notifications.length, 0);
  const cleared = U.applyPetEvent(toast.snapshot, { type: "task_toast", action: "clear" });
  assert.equal(U.normalizeSnapshot(cleared.snapshot).notifications.length, 0);

  const target = U.applyPetEvent(base, { type: "notification_target", notice: { attentionId: "att-9", sessionId: "S2" } });
  assert.equal(target.notificationNav, true);
  assert.equal(target.locateId, "att-9");
});

test("pet icon and popover markup, styles and scripts satisfy the product contract", () => {
  assert.match(htmlSource, /Content-Security-Policy/);
  assert.match(htmlSource, /default-src 'none'/);
  assert.match(htmlSource, /script-src 'self'/);
  const markdownCssAt = htmlSource.indexOf('<link rel="stylesheet" href="markdown.css">');
  const petCssAt = htmlSource.indexOf('<link rel="stylesheet" href="pet.css">');
  assert.ok(markdownCssAt >= 0, "markdown.css must be linked");
  assert.ok(petCssAt >= 0, "pet.css must be linked");
  assert.ok(markdownCssAt < petCssAt, "markdown.css must load before pet.css");
  let previousScriptAt = -1;
  for (const src of [
    "pet-renderer-utils.js",
    "../../generated/renderer-assets/marked/lib/marked.umd.js",
    "markdown.js",
    "pet.js",
  ]) {
    const tag = `<script src="${src}" defer></script>`;
    const at = htmlSource.indexOf(tag);
    assert.ok(at >= 0, `pet.html must load ${src}`);
    assert.ok(at > previousScriptAt, `${src} must load in product order`);
    previousScriptAt = at;
  }
  assert.doesNotMatch(htmlSource, /https?:\/\//, "pet page loads only local assets");
  for (const fragment of [
    'id="pet-button"',
    '<svg class="pet-svg"',
    'id="dnd-badge"',
    'id="popover-view"',
    'id="b-status-dot"',
    'id="b-session-trigger"',
    'id="b-session"',
    'id="b-session-list"',
    'role="listbox"',
    'id="b-pin"',
    'id="b-dnd"',
    'id="b-expand"',
    'id="b-close"',
    'id="b-onboarding"',
    'id="b-toasts"',
    'id="b-live"',
    'id="b-composer"',
    'id="b-thumbs"',
    'id="b-file" type="file" accept="image/*"',
    'id="b-stop"',
    'id="b-send"',
    'role="dialog"',
    'aria-live="polite"',
  ]) {
    assert.ok(htmlSource.includes(fragment), `pet.html must include ${fragment}`);
  }
  for (const fragment of [
    'id="pet-menu"',
    'id="b-menu"',
    'id="b-state"',
    'id="b-session-switch"',
    'id="b-attach-strip"',
    'id="b-onb-version"',
    'class="b-tail"',
  ]) {
    assert.ok(!htmlSource.includes(fragment), `pet.html must not include legacy markup ${fragment}`);
  }

  assert.match(cssSource, /html\[data-role="icon"\], html\[data-role="icon"\] body\s*\{[^}]*width:\s*84px;[^}]*height:\s*72px;/s);
  assert.match(cssSource, /\.pet-button\s*\{[^}]*width:\s*84px;[^}]*height:\s*72px;/s);
  assert.match(cssSource, /prefers-reduced-motion:\s*reduce/);
  assert.match(cssSource, /\.pet-button\.dnd \.pet-body/);
  for (const state of ["idle", "running", "thinking", "queued", "waiting", "completed", "failed", "dragging"]) {
    assert.match(cssSource, new RegExp(`data-state="${state}"`), `missing state style ${state}`);
  }
  for (const token of ["--bubble-bg", "--bubble-frame", "--bubble-shadow", "--hairline", "--info", "--note-name", "--note-faint", "--note-hover", "--note-guide"]) {
    assert.ok(cssSource.includes(token), `pet.css must define paper-ink token ${token}`);
  }
  assert.equal(U.summarizeToolArg({ scene: "鸦巢酒馆" }), "鸦巢酒馆");
  assert.equal(U.summarizeToolArg('{"actor":"守门人"}'), "守门人");
  for (const selector of [".tool-group", ".tool-note", ".tool-note-body", ".composer", ".composer-thumbs", ".b-body .msg strong"]) {
    assert.ok(cssSource.includes(selector), `pet.css must style ${selector}`);
  }
  assert.doesNotMatch(cssSource, /\.pet-menu\b/, "pet.css should remove legacy menu styling");
  assert.doesNotMatch(cssSource, /\.b-tool\b/, "pet.css should remove legacy b-tool styling");

  assert.match(jsSource, /resolvePetRole\(location\.search\)/);
  assert.match(jsSource, /createPetBridge\(/);
  assert.match(jsSource, /createGestureController\(/);
  assert.match(jsSource, /setPointerCapture/);
  assert.match(jsSource, /pointercancel/);
  assert.match(jsSource, /bridge\.prompt\(/);
  assert.match(jsSource, /bridge\.abort\(/);
  assert.match(jsSource, /bridge\.respond\(/);
  assert.match(jsSource, /bridge\.queuedInput\(/);
  assert.match(jsSource, /bridge\.setExpanded\(/);
  assert.match(jsSource, /bridge\.setPinned\(/);
  assert.match(jsSource, /bridge\.openFullChat\(/);
  assert.match(jsSource, /bridge\.dragStart\(/);
  assert.match(jsSource, /bridge\.dragMove\(/);
  assert.match(jsSource, /bridge\.dragEnd\(/);
  assert.match(jsSource, /bridge\.dragCancel\(/);
  assert.match(jsSource, /bridge\.setMenuState\(/);
  assert.match(jsSource, /bridge\.setComposerState\(/);
  assert.match(jsSource, /bridge\.subscribe\(/);
  assert.match(jsSource, /pickNativeImages\(/);
  assert.match(jsSource, /bridge\.pickImages\(/);
  assert.match(jsSource, /openFallbackPicker\(/);
  assert.match(jsSource, /filePickerSource/);
  assert.match(jsSource, /U\.MAX_ATTACHMENTS/);
  assert.doesNotMatch(jsSource, /,\s*700\s*\)/, "native picker must not release blur protection on a 700ms guess");
  assert.doesNotMatch(jsSource, /setTimeout\([\s\S]{0,120}filePickerOpen[\s\S]{0,60}false/, "picker flag is only cleared by picker outcome or fallback focus");
  assert.match(utilsSource, /moveBy:/);
  assert.match(utilsSource, /pickImages:/);
  assert.match(jsSource, /shouldHoldBubbleOnBlur/);
  assert.match(jsSource, /selectRecentMessages/);
  assert.match(jsSource, /GESTURE\.RECENT_MESSAGE_LIMIT/);
  assert.doesNotMatch(jsSource, /innerHTML\s*=/, "messages and tool data are rendered as plain text");
  assert.doesNotMatch(jsSource, /\beval\s*\(/);
  assert.doesNotMatch(jsSource, /require\s*\(/);
  assert.doesNotMatch(jsSource, /nodeIntegration/);
});

test("groupRenderableMessages groups consecutive tool calls and preserves L1/L2 tool details", () => {
  const longInput = {
    scene: "鸦巢酒馆二层",
    actor: "守门人",
    payload: {
      lines: Array.from({ length: 4 }, (_, index) => `参数行 ${index}: ${"值".repeat(10)}`),
    },
  };
  const longOutput = Array.from({ length: 6 }, (_, index) => `输出行 ${index}: ${"结果".repeat(12)}`).join("\n");
  assert.ok(JSON.stringify(longInput, null, 2).length > 100, "fixture input must exercise L1/L2 truncation");
  assert.ok(longOutput.length > 150, "fixture output must exercise L1/L2 truncation");

  const detailTool = U.normalizeMessage({
    id: "t-detail",
    role: "tool",
    tool: { name: "foundry_scene_get", args: longInput, output: longOutput, state: "ok" },
  }, 0);
  assert.equal(detailTool.tool.name, "foundry_scene_get");
  assert.equal(detailTool.tool.arg.includes("\n"), false, "L1 arg is single-line");
  assert.ok(detailTool.tool.arg.length <= 72, `L1 arg too long: ${detailTool.tool.arg.length}`);
  assert.ok(detailTool.tool.argDetail.includes("\n"), "L2 argDetail preserves newlines");
  assert.ok(detailTool.tool.argDetail.length <= 240, `L2 argDetail too long: ${detailTool.tool.argDetail.length}`);
  assert.equal(detailTool.tool.output.includes("\n"), false, "L1 output is single-line");
  assert.ok(detailTool.tool.output.length <= 120, `L1 output too long: ${detailTool.tool.output.length}`);
  assert.ok(detailTool.tool.outputDetail.includes("\n"), "L2 outputDetail preserves newlines");
  assert.ok(detailTool.tool.outputDetail.length <= 400, `L2 outputDetail too long: ${detailTool.tool.outputDetail.length}`);

  const userMessage = U.normalizeMessage({ id: "u1", role: "user", text: "看看酒馆" }, 0);
  const isolatedTool = U.normalizeMessage({
    id: "t-iso",
    role: "tool",
    tool: { name: "foundry_scene_get", args: { scene: "酒馆" }, output: "ok", state: "ok" },
  }, 1);
  const assistantMessage = U.normalizeMessage({ id: "a1", role: "assistant", text: "已读取。" }, 2);
  const tool1 = U.normalizeMessage({
    id: "t1",
    role: "tool",
    tool: { name: "tool_one", args: { a: 1 }, output: "1", state: "ok" },
  }, 3);
  const tool2 = U.normalizeMessage({
    id: "t2",
    role: "tool",
    tool: { name: "tool_two", args: { b: 2 }, output: "2", state: "running" },
  }, 4);
  const tool3 = U.normalizeMessage({
    id: "t3",
    role: "tool",
    tool: { name: "tool_three", args: { c: 3 }, output: "boom", state: "failed" },
  }, 5);
  const attention = U.normalizeMessage({ id: "att1", role: "attention", question: "继续？" }, 6);

  const groups = Array.from(U.groupRenderableMessages([
    userMessage,
    isolatedTool,
    assistantMessage,
    tool1,
    tool2,
    tool3,
    attention,
  ]));
  assert.deepEqual(plain(groups.map((group) => group.kind)), ["message", "tool", "message", "tool-group"]);
  assert.equal(groups.some((group) => group.message?.role === "attention" || group.key === "msg:att1"), false, "attention rows are filtered out");
  assert.equal(groups[1].kind, "tool");
  assert.equal(groups[1].message.id, "t-iso");
  const runningGroup = groups[3];
  assert.equal(runningGroup.kind, "tool-group");
  assert.equal(runningGroup.count, 3);
  assert.equal(runningGroup.status, "running");
  assert.equal(runningGroup.activeToolName, tool2.tool.name);
  assert.deepEqual(plain(runningGroup.tools.map((tool) => tool.id)), ["t1", "t2", "t3"]);

  const tool2Done = U.normalizeMessage({
    id: "t2",
    role: "tool",
    tool: { name: "tool_two", args: { b: 2 }, output: "2", state: "ok" },
  }, 4);
  const errorGroup = Array.from(U.groupRenderableMessages([tool1, tool2Done, tool3]))[0];
  assert.equal(errorGroup.kind, "tool-group");
  assert.equal(errorGroup.count, 3);
  assert.equal(errorGroup.status, "err");

  const tool3Done = U.normalizeMessage({
    id: "t3",
    role: "tool",
    tool: { name: "tool_three", args: { c: 3 }, output: "done", state: "ok" },
  }, 5);
  const okGroup = Array.from(U.groupRenderableMessages([tool1, tool2Done, tool3Done]))[0];
  assert.equal(okGroup.kind, "tool-group");
  assert.equal(okGroup.count, 3);
  assert.equal(okGroup.status, "ok");
});

test("mini desk markdown pipeline renders bold, inline code and codeblocks via lightweight ArcaneI18n bridge", () => {
  const dom = createMiniDom({ canOpenNotes: false });
  delete dom.window.ArcaneI18n;
  vm.runInContext(utilsSource, dom.context, { filename: "pet-renderer-utils.js" });
  assert.equal(typeof dom.context.ArcaneI18n?.t, "function", "pet-renderer-utils installs the lightweight i18n bridge");
  dom.window.ArcaneI18n = dom.context.ArcaneI18n;
  assert.equal(dom.window.arcane, undefined, "mini desk page does not expose window.arcane.openMdReader");

  const markedSource = readFileSync(
    new URL("../../generated/renderer-assets/marked/lib/marked.umd.js", root),
    "utf8",
  );
  vm.runInContext(markedSource, dom.context, { filename: "marked.umd.js" });
  dom.window.marked = dom.context.marked;
  const markdownSource = readFileSync(new URL("markdown.js", root), "utf8");
  vm.runInContext(markdownSource, dom.context, { filename: "markdown.js" });

  const { document, context, window } = dom;
  document.documentElement.dataset.locale = "zh-CN";
  assert.equal(context.ArcaneI18n.t("md.copy"), "复制");
  document.documentElement.dataset.locale = "en-US";
  assert.equal(context.ArcaneI18n.t("md.copy"), "Copy");
  document.documentElement.dataset.locale = "zh-CN";
  const arcaneMd = window.arcaneMd;
  assert.equal(typeof arcaneMd?.render, "function");

  const container = document.createElement("div");
  document.body.appendChild(container);
  arcaneMd.render(container, "**ok** 和 `inline`");
  const strong = container.querySelector("strong");
  assert.ok(strong, "bold markdown renders a strong node");
  assert.equal(strong.textContent, "ok");
  const inlineCode = container.querySelector("code");
  assert.ok(inlineCode, "inline markdown renders a code node");
  assert.equal(inlineCode.textContent, "inline");
  assert.equal(strong.parentElement?.tagName, "P");
  assert.equal(container.textContent.includes("**ok**"), false, "bold markers must not leak as plain text");

  const codeContainer = document.createElement("div");
  document.body.appendChild(codeContainer);
  arcaneMd.render(codeContainer, "```json\n{\n  \"ok\": true\n}\n```");
  const codeblock = codeContainer.querySelector(".md-codeblock");
  assert.ok(codeblock, "fenced codeblock renders .md-codeblock");
  assert.equal(codeblock.querySelector(".md-codeblock-lang")?.textContent, "json");
  const copyButton = codeblock.querySelector(".md-codeblock-copy");
  assert.ok(copyButton, "codeblock renders a copy button");
  assert.equal(copyButton.textContent, "复制");
  const pre = codeblock.querySelector("pre.md-code");
  assert.ok(pre, "codeblock renders pre.md-code");
  const codeEl = pre.querySelector("code");
  assert.ok(codeEl, "codeblock renders a code element");
  assert.match(codeEl.textContent, /"ok": true/);
  assert.equal(codeblock.querySelector("code.hljs"), null, "without hljs the code stays plain text");

  const degradeContainer = document.createElement("div");
  document.body.appendChild(degradeContainer);
  arcaneMd.render(degradeContainer, "公式 $x$ 见 notes/a.md\n\n```mermaid\ngraph TD; A-->B;\n```");
  const math = degradeContainer.querySelector(".md-katex");
  assert.ok(math, "math degrades into a .md-katex node when KaTeX is absent");
  assert.equal(math.textContent, "$x$");
  assert.equal(degradeContainer.querySelectorAll("a.md-path").length, 0, "note paths stay plain without openMdReader");
  assert.match(degradeContainer.textContent, /notes\/a\.md/);
  assert.equal(degradeContainer.querySelector("div.md-mermaid"), null, "mermaid degrades when the library is absent");
  assert.match(degradeContainer.querySelector("pre.md-code")?.textContent ?? "", /graph TD; A-->B;/);
});

test("mini desk comic mascot layers, dual-skin matte palette and naming copy replace blue placeholder", () => {
  const indexHtmlSource = readFileSync(new URL("index.html", root), "utf8");
  const messagesSource = readFileSync(new URL("../shared/i18n/messages.js", root), "utf8");

  for (const selector of ["desk-rig", "desk-gaze", "layer-idle", "layer-work", "mallet-l", "mallet-r", "cloud-rig", "impact-burst"]) {
    assert.match(htmlSource, new RegExp(`class="[^"]*\\b${selector}\\b`), `missing mini-desk SVG layer ${selector}`);
  }
  assert.doesNotMatch(cssSource, /#1783ff/i, "pet.css should remove placeholder electric blue");
  assert.doesNotMatch(indexHtmlSource, /#1783ff/i, "index.html should remove placeholder electric blue");
  assert.match(cssSource, /:root\[data-theme="light"\][\s\S]*--pet:\s*#[0-9a-f]{6}/i);
  assert.match(indexHtmlSource, /:root\[data-theme="light"\][\s\S]*--pet:\s*#[0-9a-f]{6}/i);

  assert.equal(U.translate("zh-CN", "app.title"), "Arcane 小桌");
  assert.equal(U.translate("en-US", "app.title"), "Arcane Mini Desk");
  assert.equal(U.translate("zh-CN", "menu.exit"), "退出小桌");
  assert.equal(U.translate("en-US", "menu.exit"), "Exit Mini Desk");
  assert.doesNotMatch(messagesSource, /蓝色小人|blue companion/i);
  assert.match(messagesSource, /"header\.pet\.label":\s*"小桌"/);
  assert.match(messagesSource, /"header\.pet\.label":\s*"Mini Desk"/);
});

test("working pose hold enforces 600ms minimum hammering dwell while allowing urgent states immediately", () => {
  let clock = 1000;
  const timers = [];
  const released = [];
  const hold = U.createWorkingPoseHold({
    minDwellMs: 600,
    now: () => clock,
    setTimer: (fn, delay) => {
      const entry = { fn, delay, cancelled: false };
      timers.push(entry);
      return entry;
    },
    clearTimer: (entry) => {
      if (entry) entry.cancelled = true;
    },
    onRelease: (next) => released.push(next),
  });

  assert.equal(hold.resolve("idle"), "idle");
  assert.equal(hold.resolve("running"), "running");
  assert.equal(hold.isHolding(), false);

  // Micro-task completes after 180ms: hold hammering until 600ms, then land on completed
  clock = 1180;
  assert.equal(hold.resolve("completed"), "running");
  assert.equal(hold.isHolding(), true);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 420);

  clock = 1600;
  timers[0].fn();
  assert.deepEqual(released, ["completed"]);
  assert.equal(hold.resolve("completed"), "completed");

  // Urgent states (dragging / waiting / failed) and DND/reducedMotion interrupt immediately
  clock = 2000;
  assert.equal(hold.resolve("thinking"), "thinking");
  clock = 2100;
  assert.equal(hold.resolve("waiting"), "waiting");
  assert.equal(hold.isHolding(), false);

  clock = 3000;
  assert.equal(hold.resolve("queued"), "queued");
  clock = 3050;
  assert.equal(hold.resolve("idle", { dnd: true }), "idle");
  assert.equal(hold.isHolding(), false);
});

test("computeDeskGazeOffset clamps local pointer gaze smoothly within bounds", () => {
  assert.deepEqual(plain(U.computeDeskGazeOffset(42, 44.64, 84, 72, 1.8)), { x: 0, y: 0 });
  const rightBottom = U.computeDeskGazeOffset(200, 200, 84, 72, 1.8);
  assert.equal(rightBottom.x, 1.8);
  assert.ok(rightBottom.y > 0 && rightBottom.y <= 1.3);
  const leftTop = U.computeDeskGazeOffset(-40, -20, 84, 72, 1.8);
  assert.equal(leftTop.x, -1.8);
  assert.ok(leftTop.y < 0 && leftTop.y >= -1.3);
  assert.deepEqual(plain(U.computeDeskGazeOffset(Number.NaN, 10)), { x: 0, y: 0 });
});
