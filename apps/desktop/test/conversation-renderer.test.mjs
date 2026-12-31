import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const stateSource = readFileSync(new URL("../src/renderer/conversations/session-state.js", import.meta.url), "utf8");
const chatSource = readFileSync(new URL("../src/renderer/chat.js", import.meta.url), "utf8");
function stateClasses() {
  const context = vm.createContext({ structuredClone });
  vm.runInContext(stateSource, context);
  return context.ArcaneConversationState;
}

test("snapshot events exist only during active requests and replay once in order", () => {
  const { SnapshotEvents } = stateClasses(); const inbox = new SnapshotEvents();
  inbox.record({ sessionId: "A", runtimeEpoch: "e", seq: 1 });
  assert.equal(inbox.pending.size, 0);
  const capture = inbox.begin();
  for (const seq of [3, 2, 3]) inbox.record({ sessionId: "A", runtimeEpoch: "e", seq });
  assert.equal(JSON.stringify(inbox.after(capture, "A", "e", 1).map(e => e.seq)), "[2,3]");
  assert.equal(inbox.after(capture, "A", "e", 0), null);
  inbox.end(capture); const count = capture.length;
  inbox.record({ sessionId: "A", runtimeEpoch: "e", seq: 4 });
  assert.equal(capture.length, count); assert.equal(inbox.pending.size, 0);
});

test("snapshot events from a replaced runtime require another snapshot", () => {
  const { SnapshotEvents } = stateClasses(); const inbox = new SnapshotEvents(), capture = inbox.begin();
  inbox.record({ sessionId: "A", runtimeEpoch: "old", seq: 99 });
  inbox.record({ sessionId: "A", runtimeEpoch: "new", seq: 1 });
  assert.equal(inbox.after(capture, "A", "old", 99), null);
  assert.equal(inbox.after(capture, "A", "new", 0).length, 1);
  inbox.end(capture);
});

test("an older completed write cannot discard a newer failed draft", async () => {
  const { WorkspaceStore } = stateClasses(); const store = new WorkspaceStore(null), transactions = [];
  store.open = async () => ({ transaction() {
    const tx = { objectStore: () => ({ put() {} }) }; transactions.push(tx); return tx;
  } });
  const older = store.save("A", { draft: "old" }), newer = store.save("A", { draft: "new" });
  await new Promise(resolve => setImmediate(resolve));
  transactions[0].oncomplete(); await older;
  const rejected = assert.rejects(newer); transactions[1].onerror(); await rejected;
  assert.equal((await store.load("A")).draft, "new");
});

test("completed reads are not retained, and a newer write invalidates an in-flight old read", async () => {
  const { WorkspaceStore } = stateClasses(); const store = new WorkspaceStore(null), reads = [];
  store.open = async () => ({ transaction: () => ({ objectStore: () => ({ get() { const request = {}; reads.push(request); return request; } }) }) });
  const pending = store.load("A"); await new Promise(resolve => setImmediate(resolve));
  store.revisions.set("A", 1);
  reads[0].result = { draft: "old" }; reads[0].onsuccess();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads.length, 2); reads[1].result = { draft: "new" }; reads[1].onsuccess();
  assert.equal((await pending).draft, "new"); assert.equal(store.dirty.size, 0);
  const next = store.load("A"); await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads.length, 3); reads[2].result = { draft: "latest" }; reads[2].onsuccess();
  assert.equal((await next).draft, "latest");
});

test("workspace drafts and attachments are isolated even when persistent storage fails", async () => {
  const { WorkspaceStore } = stateClasses();
  const store = new WorkspaceStore(null);
  const value = { draft: "A", images: [{ data: "image-A" }] };
  await assert.rejects(store.save("A", value));
  await assert.rejects(store.save("B", { draft: "B", images: [] }));
  value.images[0].data = "changed";
  const a = await store.load("A");
  assert.equal(a.images[0].data, "image-A");
  a.draft = "mutated";
  assert.equal((await store.load("A")).draft, "A");
  assert.equal((await store.load("B")).draft, "B");
});

test("history restore preserves a running tool, marks missing results unknown and restores draft", () => {
  const cards = new Map();
  const finished = [];
  const bubbles = new Map();
  let restoredRetry;
  const handler = chatSource.slice(chatSource.indexOf("function renderHistory(entries"), chatSource.indexOf("let currentSessionRequest"));
  const context = vm.createContext({
    resetConversation() {}, showWelcome() {}, closeWorkBlock() {}, addMessage() {}, renderThinkingHistory() {},
    showRetry(value) { restoredRetry = value; },
    setBusy() {}, t: key => key, toolCards: cards, messages: { querySelectorAll: () => [] },
    workBlock: null,
    ensureToolCard(id) {
      if (!cards.has(id)) {
        const classes = new Set(["card", "tool", "running"]);
        cards.set(id, {
          startAt: 999,
          card: {
            dataset: {},
            classList: {
              add(name) { classes.add(name); },
              remove(name) { classes.delete(name); },
              contains(name) { return classes.has(name); },
            },
            querySelector: () => ({ textContent: "" }),
          },
        });
      }
      return cards.get(id);
    },
    finishToolCard: (...args) => finished.push(args),
    streamBubble(key) { const body = {}; bubbles.set(key, body); return { querySelector: () => body }; },
    thinkBlock: () => ({ body: {} }),
  });
  vm.runInContext(handler, context);
  context.renderHistory([{ role: "assistant", ts: 1, toolCalls: [
    { id: "running", name: "bash", hasResult: false },
    { id: "unknown", name: "bash", hasResult: false },
    { id: "done", name: "bash", hasResult: true, resultText: "ok" },
  ] }], { tools: [{ toolCallId: "running", state: "running", startedAt: 42 }],
    streaming: [{ key: "m", text: "partial" }], retry: { attempt: 1, maxAttempts: 2 } }, true);
  assert.deepEqual(restoredRetry, { attempt: 1, maxAttempts: 2 });
  assert.equal(cards.get("running").startAt, 42);
  assert.equal(cards.get("running").card.classList.contains("running"), true);
  assert.equal(cards.get("running").card.dataset.receipt, undefined);
  assert.equal("state" in cards.get("unknown"), false);
  assert.equal(cards.get("unknown").card.classList.contains("running"), false);
  assert.equal(cards.get("unknown").card.dataset.receipt, "indeterminate");
  assert.equal(finished.length, 1);
  assert.equal(finished[0][0], "done");
  assert.equal(bubbles.get("m").textContent, "partial");
});

// chat.js 的 forgetSession + reconcileWorkspaces 原样切片,依赖全部桩掉;只验证对账的时序语义。
function reconcileHarness() {
  const source = chatSource.slice(chatSource.indexOf("function forgetSession("), chatSource.indexOf("let workspaceSaveTimer;"));
  const reset = [], notes = [];
  const context = vm.createContext({
    stopRequests: new Map(), deletedSessions: new Set(), workspaceReady: new Set(), syncingSessions: new Map(),
    outboxBySession: new Map(), workspaceStore: { keys: async () => [], remove: async () => {} },
    selectedSessionId: "old", selectedTaskId: null, snapshotRequest: 0, historyPageRequest: 0,
    historyPage: null, historyRetry: null, draftRevision: 0, attentionDrafts: new Map(), attentionAttempts: new Map(),
    input: {}, resetConversation() { reset.push("reset"); }, renderAttachStrip() {}, showTaskState() {}, showPendingModel() {},
    dismissSessionToasts() {}, sessionPanelStates: new Map(), dismissBackgroundNoticesForSession() {}, resetRequestState() {},
    messages: { append: node => notes.push(node) }, el: (tag, cls, text) => ({ tag, cls, text }), t: key => key,
  });
  vm.runInContext(source, context);
  return { context, reset, notes };
}

test("a session adopted while the disk listing is in flight is not forgotten as deleted", async () => {
  // 系统目录对话框关闭 → 窗口 focus → 对账先发出(耗时数秒);main 的新会话在答案回来前被选中。
  const { context, reset } = reconcileHarness();
  let answer;
  context.window = { arcane: { sessionIdentities: () => new Promise(resolve => { answer = resolve; }) } };
  const run = context.reconcileWorkspaces();
  await new Promise(resolve => setImmediate(resolve));
  context.selectedSessionId = "new"; context.outboxBySession.set("new", new Map());
  answer({ ok: true, sessionIds: ["old"] });
  await run;
  assert.deepEqual(reset, []);
  assert.equal(context.deletedSessions.has("new"), false);
  assert.equal(context.selectedSessionId, "new");
});

test("a session missing from the disk listing is still forgotten", async () => {
  const { context, reset } = reconcileHarness();
  context.outboxBySession.set("gone", new Map());
  context.window = { arcane: { sessionIdentities: async () => ({ ok: true, sessionIds: ["old"] }) } };
  await context.reconcileWorkspaces();
  assert.deepEqual([...context.deletedSessions], ["gone"]);
  assert.deepEqual(reset, []);
  assert.equal(context.selectedSessionId, "old");
});

test("forgetting the selected session leaves the empty-selection note instead of a blank home screen", async () => {
  const { context, reset, notes } = reconcileHarness();
  context.window = { arcane: { sessionIdentities: async () => ({ ok: true, sessionIds: [] }) } };
  await context.reconcileWorkspaces();
  assert.deepEqual(reset, ["reset"]);
  assert.equal(context.selectedSessionId, null);
  assert.deepEqual(notes, [{ tag: "p", cls: "nav-empty-selection", text: "navigation.emptySelection" }]);
});

test("model lines take (context:N) next to (vision) in any order and keep unknown suffixes in the id", () => {
  const source = chatSource.slice(chatSource.indexOf("const visionSuffix ="), chatSource.indexOf('let pfUseModelId = "";'));
  const context = vm.createContext({ pfModels: { value: "" } });
  vm.runInContext(source, context);
  context.pfModels.value = [
    "deepseek-flash (vision) (context:900000)",
    "qwen3.7-plus (context: 524288)(VISION)",
    "my-model (preview)",
    "custom-model",
    "broken (context:1m)",
  ].join("\n");
  const models = context.providerFormModels();
  // JSON 往返:vm 上下文里造出来的对象原型不同,deepStrictEqual 会判为不等
  assert.deepEqual(JSON.parse(JSON.stringify(models.slice(0, 4))), [
    { id: "deepseek-flash", vision: true, contextWindow: 900000 },
    { id: "qwen3.7-plus", vision: true, contextWindow: 524288 },
    { id: "my-model (preview)", vision: false },
    { id: "custom-model", vision: false },
  ]);
  assert.equal(models[4].id, "broken");
  assert.ok(Number.isNaN(models[4].contextWindow), "a malformed context suffix is flagged instead of joining the id");
  // 模板/拉取只带 (vision),不把目录表的窗口钉成显式值;已保存的手写窗口回填成 (context:N)
  const format = (name, model) => vm.runInContext(`${name}(${JSON.stringify(model)})`, context);
  assert.equal(format("visionSuffix", { id: "deepseek-flash", vision: true, contextWindow: 1000000 }), "deepseek-flash (vision)");
  assert.equal(format("savedModelLine", { id: "deepseek-flash", vision: true, contextWindow: 900000 }), "deepseek-flash (vision) (context:900000)");
  assert.equal(format("savedModelLine", { id: "deepseek-flash", vision: false }), "deepseek-flash");
});

function chatSlice(startMarker, endMarker) {
  const start = chatSource.indexOf(startMarker);
  const end = chatSource.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `slice markers not found: ${startMarker}`);
  return chatSource.slice(start, end);
}

test("background hidden-view receipts are recognized from events and tool result envelopes", () => {
  const source = chatSlice("function hiddenReceipt(event, text) {", "/** Try to pull a Turn Protocol");
  const context = vm.createContext({});
  vm.runInContext(source, context);
  assert.equal(context.hiddenReceipt({ hidden: true }, ""), true);
  assert.equal(context.hiddenReceipt({}, JSON.stringify({ hidden: true, status: "completed" })), true);
  assert.equal(context.hiddenReceipt(null, JSON.stringify({ data: { hidden: true } })), true);
  assert.equal(context.hiddenReceipt({}, JSON.stringify({ hidden: false, status: "completed" })), false);
  assert.equal(context.hiddenReceipt({}, "plain text"), false);
});

test("cross-session toast routing keeps current chat, disabled preference and background silent", () => {
  const source = chatSlice("function taskNoticeKey(notice) {", "function clearToastTimer(entry) {");
  const context = vm.createContext({ t: key => key });
  vm.runInContext(source, context);
  const notice = { sessionId: "A", taskId: "t1", kind: "completed", key: "task:t1:completed" };
  const base = { enabled: true, selectedSessionId: "B", hasFocus: true, hidden: false, deleted: false };
  assert.equal(context.taskToastAllowed(notice, base), true);
  assert.equal(context.taskToastAllowed(notice, { ...base, selectedSessionId: "A" }), false, "current chat uses in-flow state");
  assert.equal(context.taskToastAllowed(notice, { ...base, enabled: false }), false, "master switch disables toasts");
  assert.equal(context.taskToastAllowed(notice, { ...base, hidden: true }), false, "background uses system notification");
  assert.equal(context.taskToastAllowed(notice, { ...base, deleted: true }), false, "deleted session never toasts");
  assert.equal(context.taskNoticeKey(notice), "A:task:t1:completed");
});

test("unified renderer no longer switches modes or derives panel state from mode", () => {
  assert.doesNotMatch(chatSource, /window\.arcane\.setMode/);
  assert.doesNotMatch(chatSource, /modeSegs|mode-seg-prep|mode-seg-combat|applyModeUi/);
  assert.match(chatSource, /function modeContext\(\) \{\s*return \{ mode: "prep", generation: currentModeGeneration,/);
  assert.match(chatSource, /const sessionPanelStates = new Map\(\);/);
  assert.match(chatSource, /function handlePanelStatus\(event\)/);
});


class FakeClassList {
  constructor(element) { this.element = element; }
  add(...names) {
    const set = new Set(this.element.className.split(/\s+/).filter(Boolean));
    for (const name of names) set.add(name);
    this.element.className = [...set].join(" ");
  }
  remove(...names) {
    const set = new Set(this.element.className.split(/\s+/).filter(Boolean));
    for (const name of names) set.delete(name);
    this.element.className = [...set].join(" ");
  }
  contains(name) { return this.element.className.split(/\s+/).includes(name); }
}

class FakeElement {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.children = [];
    this.parent = null;
    this.dataset = {};
    this.attributes = {};
    this.listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.className = "";
    this.title = "";
    this.style = {};
    this._text = "";
    this.classList = new FakeClassList(this);
  }
  get textContent() { return this._text; }
  set textContent(value) {
    this._text = String(value ?? "");
    if (this._text === "") this.children = [];
  }
  appendChild(child) { child.parent = this; this.children.push(child); return child; }
  append(...children) { for (const child of children) this.appendChild(child); }
  prepend(child) { child.parent = this; this.children.unshift(child); return child; }
  replaceWith(node) {
    if (!this.parent) return;
    const index = this.parent.children.indexOf(this);
    if (index >= 0) { node.parent = this.parent; this.parent.children[index] = node; }
  }
  remove() {
    if (!this.parent) return;
    const index = this.parent.children.indexOf(this);
    if (index >= 0) this.parent.children.splice(index, 1);
    this.parent = null;
  }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name]; }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatch(type) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn({ preventDefault() {}, stopPropagation() {}, target: this });
  }
  click() { if (!this.disabled) this.dispatch("click"); }
  querySelectorAll(selector) {
    const out = [];
    const matches = (node) => {
      if (selector.startsWith(".")) return String(node.className).split(/\s+/).includes(selector.slice(1));
      return node.tagName === selector.toUpperCase();
    };
    const walk = (node) => {
      for (const child of node.children ?? []) {
        if (!(child instanceof FakeElement)) continue;
        if (matches(child)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}

class FakeButtonElement extends FakeElement {}

function fakeDom() {
  const document = {
    hidden: false,
    hasFocus: () => true,
    createElement: (tag) => tag === "button" ? new FakeButtonElement(tag) : new FakeElement(tag),
    createTextNode: (text) => { const node = new FakeElement("#text"); node._text = String(text); return node; },
  };
  return document;
}

const fakeEl = (tag, className, text) => {
  const node = tag === "button" ? new FakeButtonElement(tag) : new FakeElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
};

const fakeT = (key, params) => params ? `${key}|${JSON.stringify(params)}` : key;
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

function permissionHarness() {
  const source = chatSource.slice(
    chatSource.indexOf("function permissionLabel("),
    chatSource.indexOf('document.addEventListener("keydown"', chatSource.indexOf("function permissionLabel(")),
  );
  assert.ok(source.includes("applySnapshotRequestState"), "permission/display slice incomplete");
  const document = fakeDom();
  const permissionCenter = new FakeElement("div");
  const displayPickerBackdrop = new FakeElement("div");
  displayPickerBackdrop.hidden = true;
  const responded = [];
  const context = vm.createContext({
    selectedSessionId: "A",
    deletedSessions: new Set(),
    permissionRequests: new Map(),
    permissionQueue: [],
    displaySourceRequests: new Map(),
    displaySourceQueue: [],
    displaySourceRequest: null,
    permissionCenter,
    displayPickerBackdrop,
    document,
    el: fakeEl,
    t: fakeT,
    dismissBackgroundNoticesForSession() {},
    window: {
      arcane: {
        respondPermission: async (requestId, decision) => { responded.push(["permission", requestId, decision]); return { ok: true }; },
        respondDisplaySource: async (requestId, sourceId, includeAudio) => { responded.push(["display", requestId, sourceId, includeAudio]); return { ok: true }; },
      },
    },
  });
  vm.runInContext(source, context);
  return { context, permissionCenter, displayPickerBackdrop, responded };
}

const permissionRequest = (requestId, sessionId, overrides = {}) => ({
  requestId, sessionId, origin: "http://localhost:30000", permission: "media", mediaTypes: ["audio"], canPersist: true, ...overrides,
});
const displayRequest = (requestId, sessionId, overrides = {}) => ({
  requestId, sessionId, origin: "http://localhost:30000", audioAvailable: false,
  sources: [{ id: "screen:1", name: "Main Screen", kind: "screen", thumbnail: "", appIcon: "" }], ...overrides,
});

test("permission snapshot renders cards, merges re-push without duplication, and rejects stale sessions", async () => {
  const h = permissionHarness();
  h.context.selectedSessionId = "A";
  h.context.applySnapshotRequestState("A", {
    panel: {
      pendingPermissionRequests: [permissionRequest("r1", "A", { mediaTypes: ["audio", "video"] }), permissionRequest("r2", "A", { permission: "notifications", canPersist: false })],
      pendingDisplayRequests: [],
    },
  }, true);
  assert.equal(h.permissionCenter.children.length, 1);
  const card = h.permissionCenter.children[0];
  assert.equal(card.dataset.requestId, "r1");
  assert.equal(card.dataset.sessionId, "A");
  const buttons = card.querySelector(".permission-actions").querySelectorAll("button");
  assert.equal(buttons.length, 3, "allow-session, allow-persist, deny should be actionable");
  buttons[0].click();
  await tick();
  assert.deepEqual(h.responded[0], ["permission", "r1", "allow-session"]);

  // A stale background session event must not replace or append to the current card.
  assert.equal(h.context.receivePermissionRequest(permissionRequest("b1", "B")), false);
  assert.equal(h.permissionCenter.children[0].dataset.requestId, "r1");
  assert.deepEqual(h.context.permissionQueue, ["r1", "r2"]);

  // Switching restores the target session's snapshot; a foreground re-push of the same request
  // replaces the pending entry in place instead of appending a duplicate.
  h.context.selectedSessionId = "B";
  h.context.applySnapshotRequestState("B", {
    panel: { pendingPermissionRequests: [permissionRequest("b1", "B", { background: true })], pendingDisplayRequests: [] },
  }, true);
  assert.equal(h.permissionCenter.children[0].dataset.requestId, "b1");
  assert.deepEqual(h.context.permissionQueue, ["b1"]);
  assert.equal(h.context.receivePermissionRequest(permissionRequest("b1", "B", { background: false })), true);
  assert.deepEqual(h.context.permissionQueue, ["b1"], "re-push must not add a second entry");
  assert.equal(h.permissionCenter.children.length, 1);

  // Snapshot descriptors that belong to another session are ignored.
  h.context.applyPermissionSnapshot("B", [permissionRequest("stale", "A"), permissionRequest("b2", "B")]);
  assert.deepEqual(h.context.permissionQueue, ["b2"]);
  assert.equal(h.permissionCenter.children[0].dataset.requestId, "b2");

  h.context.applySnapshotRequestState("B", { panel: { pendingPermissionRequests: [], pendingDisplayRequests: [] } }, true);
  assert.equal(h.permissionCenter.children.length, 0);
});

test("display source snapshot restores the picker and stale session events do not cross cards", async () => {
  const h = permissionHarness();
  h.context.selectedSessionId = "B";
  h.context.applySnapshotRequestState("B", {
    panel: {
      pendingPermissionRequests: [],
      pendingDisplayRequests: [displayRequest("d1", "B", { audioAvailable: true })],
    },
  }, true);
  assert.equal(h.displayPickerBackdrop.hidden, false);
  assert.equal(h.displayPickerBackdrop.children.length, 1);
  const picker = h.displayPickerBackdrop.children[0];
  assert.equal(picker.dataset.requestId, "d1");
  assert.equal(picker.dataset.sessionId, "B");
  const sourceButton = picker.querySelector(".display-source");
  assert.ok(sourceButton, "display source card should be rendered");
  const shareButton = picker.querySelector(".primary");
  assert.equal(shareButton.disabled, true);
  sourceButton.click();
  assert.equal(shareButton.disabled, false);
  shareButton.click();
  await tick();
  assert.deepEqual(h.responded[0], ["display", "d1", "screen:1", false]);

  // Duplicate foreground re-push keeps one picker and one queue entry.
  assert.equal(h.context.receiveDisplaySourceRequest(displayRequest("d1", "B", { background: false })), true);
  assert.equal(h.displayPickerBackdrop.children.length, 1);
  assert.deepEqual([...h.context.displaySourceQueue], ["d1"]);

  // Stale session event is rejected.
  assert.equal(h.context.receiveDisplaySourceRequest(displayRequest("d2", "A")), false);
  assert.equal(h.displayPickerBackdrop.children[0].dataset.requestId, "d1");

  // Snapshot switch replaces pending display facts.
  h.context.selectedSessionId = "A";
  h.context.applySnapshotRequestState("A", {
    panel: { pendingPermissionRequests: [], pendingDisplayRequests: [] },
  }, true);
  assert.equal(h.displayPickerBackdrop.hidden, true);
  assert.equal(h.displayPickerBackdrop.children.length, 0);
  assert.equal(h.context.displaySourceRequest, null);
});

function backgroundHarness() {
  const start = chatSource.indexOf("function taskNoticeKey(notice) {");
  const end = chatSource.indexOf("let openingNotification = false;", start);
  assert.ok(start >= 0 && end > start, "toast slice incomplete");
  const toastStack = new FakeElement("div");
  toastStack.hidden = true;
  const rows = new Map([["B", { id: "B", name: "Session B", path: "/tmp/b" }]]);
  const opened = [];
  const notifications = [];
  const context = vm.createContext({
    taskToasts: new Map(),
    backgroundRequestNotices: new Map(),
    toastSeq: 0,
    notificationsEnabled: true,
    selectedSessionId: "A",
    deletedSessions: new Set(),
    toastStack,
    navigationView: { rows, notify: (text) => notifications.push(text) },
    refreshSessions: async () => {},
    openActivity: async (row) => { opened.push(row); return true; },
    activityView: { rows: new Map() },
    document: fakeDom(),
    el: fakeEl,
    t: fakeT,
    permissionLabel: (permission) => `label:${permission}`,
    permissionCenter: new FakeElement("div"),
    window: { arcane: {} },
    HTMLButtonElement: FakeButtonElement,
    setTimeout,
    clearTimeout,
    TOAST_TIMEOUT_MS: 12000,
    TOAST_NOTE_TIMEOUT_MS: 5000,
    TOAST_MAX: 4,
  });
  vm.runInContext(chatSource.slice(start, end), context);
  return { context, toastStack, rows, opened, notifications };
}

test("background request events show one cross-session notice that opens the target session", async () => {
  const h = backgroundHarness();
  const event = { requestId: "r1", sessionId: "B", origin: "http://localhost:30000", permission: "media", mediaTypes: ["audio"] };
  assert.equal(h.context.showBackgroundRequestNotice(event, "permission"), true);
  assert.equal(h.context.showBackgroundRequestNotice(event, "permission"), false, "duplicate background notice is ignored");
  assert.equal(h.toastStack.hidden, false);
  assert.equal(h.context.taskToasts.size, 1);
  const [entry] = [...h.context.taskToasts.values()];
  assert.equal(entry.scope, "permission");
  assert.match(entry.node.querySelector(".t-title").textContent, /permission\.request\.title/);
  assert.match(entry.node.querySelector(".t-session").textContent, /Session B/);

  // A background request for the already-selected session is not a cross-session notice.
  assert.equal(h.context.showBackgroundRequestNotice({ ...event, requestId: "r2", sessionId: "A" }, "permission"), false);

  entry.node.querySelector(".t-main").click();
  await tick();
  assert.equal(h.opened.length, 1);
  assert.equal(h.opened[0].id, "B");
  assert.equal(h.context.taskToasts.size, 0);
});

test("disabling task notifications clears only task toasts, preserving permission facts and notices", () => {
  const h = backgroundHarness();
  h.context.handleTaskToastEvent({
    toast: {
      id: "A:task:t1:completed",
      notice: { sessionId: "A", taskId: "t1", kind: "completed", key: "task:t1:completed", name: "Session A" },
      target: { kind: "completed", replyKey: null },
    },
  });
  h.context.showBackgroundRequestNotice({ requestId: "r9", sessionId: "B", origin: "http://localhost:30000", permission: "media", mediaTypes: ["audio"] }, "permission");
  assert.equal(h.context.taskToasts.size, 2);
  const scopes = [...h.context.taskToasts.values()].map(entry => entry.scope).sort();
  assert.deepEqual(scopes, ["permission", "task"]);

  h.context.handleTaskToastEvent({ action: "clear" });
  assert.equal(h.context.taskToasts.size, 1);
  const [remaining] = [...h.context.taskToasts.values()];
  assert.equal(remaining.scope, "permission");
  assert.equal(remaining.permissionNotice.requestId, "r9");

  h.context.dismissBackgroundNoticeForRequest("r9");
  assert.equal(h.context.taskToasts.size, 0);
  assert.equal(h.toastStack.hidden, true);
});

test("renderer statically wires snapshot pending facts and background request events", () => {
  assert.match(chatSource, /applySnapshotRequestState\(id, payload, changed\)/);
  assert.match(chatSource, /pendingPermissionRequests/);
  assert.match(chatSource, /pendingDisplayRequests/);
  assert.match(chatSource, /event\.type === "background_permission_request"[\s\S]*showBackgroundRequestNotice\(event, "permission"\)/);
  assert.match(chatSource, /event\.type === "background_display_request"[\s\S]*showBackgroundRequestNotice\(event, "display"\)/);
  assert.match(chatSource, /if \(entry\.scope === "task"\) dismissToast\(entry\.id, false\)/);
});


test("Pet direct links locate tool, message and attention anchors", () => {
  const tool = { id: "tool-card" };
  const message = { id: "message-card" };
  const attention = { id: "attention-card" };
  const located = [];
  const context = {
    toolCards: new Map([["call-1", { card: tool }]]),
    attentionCards: new Map([["question-1", attention]]),
    messageNode: key => key === "assistant:1" ? message : null,
    highlightLocated: node => { located.push(node); return true; },
    navigationView: { notify: () => { throw new Error("unexpected stale target"); } },
  };
  vm.createContext(context);
  vm.runInContext(chatSource.slice(chatSource.indexOf("function focusActivityTarget"), chatSource.indexOf("// ---------- 跨会话任务 toast")), context);
  assert.equal(context.focusActivityTarget({}, { toolCallId: "call-1" }), true);
  assert.equal(context.focusActivityTarget({}, { messageId: "assistant:1" }), true);
  assert.equal(context.focusActivityTarget({}, { attentionId: "question-1" }), true);
  assert.deepEqual(located, [tool, message, attention]);
});
