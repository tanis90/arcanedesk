import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const preloadFile = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "main", "preload-pet.cjs");

function loadPreload() {
  const source = readFileSync(preloadFile, "utf8");
  const exposed = {};
  const invokes = [];
  const listeners = new Map();
  const ipcRenderer = {
    invoke: (channel, payload) => {
      const cloned = payload === undefined ? undefined : JSON.parse(JSON.stringify(payload));
      invokes.push({ channel, payload: cloned });
      return Promise.resolve({ ok: true, channel });
    },
    on: (channel, listener) => {
      const list = listeners.get(channel) ?? [];
      list.push(listener);
      listeners.set(channel, list);
    },
    removeListener: (channel, listener) => {
      const list = listeners.get(channel) ?? [];
      listeners.set(channel, list.filter((item) => item !== listener));
    },
  };
  const electron = {
    contextBridge: { exposeInMainWorld: (key, api) => { exposed[key] = api; } },
    ipcRenderer,
  };
  const sandbox = {
    require: (name) => {
      if (name === "electron") return electron;
      throw new Error(`Unexpected require: ${name}`);
    },
  };
  vm.runInNewContext(source, sandbox, { filename: preloadFile });
  return { exposed, invokes, listeners };
}

test("preload exposes only the minimal arcanePet whitelist", () => {
  const { exposed } = loadPreload();
  assert.deepEqual(Object.keys(exposed), ["arcanePet"]);
  const api = exposed.arcanePet;
  assert.deepEqual(Object.keys(api).sort(), [
    "abort", "ackOnboarding", "activateNotification", "dismissNotification",
    "dragCancel", "dragEnd", "dragMove", "dragStart",
    "exit", "moveBy", "navigationDone", "onEvent", "openFullChat", "pickImages", "prompt",
    "queuedInput", "respond", "retry", "setComposerState", "setDnd", "setExpanded",
    "setMenuState", "setPinned", "setPosition", "showMenu", "snapshot",
    "subscribe", "switchSession",
  ]);
  for (const forbidden of [
    "eval", "send", "invoke", "getSettings", "saveProvider", "deleteProvider",
    "setDefaultModel", "setChatModel", "getModelAccess", "getProviderCatalog",
    "fetchProviderModels", "getVoiceConfig", "transcribeAudio", "respondApproval",
    "respondPermission", "listWebPermissions", "getTelemetryConsent", "newSession",
    "openSession", "deleteSession",
  ]) {
    assert.equal(forbidden in api, false, `forbidden bridge member: ${forbidden}`);
  }
});

test("bridge methods invoke only whitelisted pet channels and strip sensitive fields", async () => {
  const { exposed, invokes } = loadPreload();
  const api = exposed.arcanePet;
  await api.prompt("hello", [{ data: "abc", mimeType: "image/png", extra: "drop" }], {
    commandId: "c1",
    taskId: "t1",
    replacesInputId: "r1",
    sessionId: "s1",
    mode: "prep",
    generation: 5,
    model: "provider/model",
  });
  assert.equal(invokes.at(-1).channel, "pet:prompt");
  assert.deepEqual(invokes.at(-1).payload, {
    text: "hello",
    images: [{ data: "abc", mimeType: "image/png" }],
    replacesInputId: "r1",
    commandId: "c1",
    taskId: "t1",
  });

  await api.respond({
    sessionId: "s1",
    commandId: "c1",
    taskId: "t1",
    attentionId: "a1",
    response: "ok",
    approvalId: "appr-1",
    approved: true,
    channel: "approval",
  });
  assert.equal(invokes.at(-1).channel, "pet:respond");
  assert.deepEqual(invokes.at(-1).payload, {
    commandId: "c1",
    taskId: "t1",
    attentionId: "a1",
    response: "ok",
  });

  await api.abort({ sessionId: "s1", mode: "prep", generation: 5, taskId: "t1" });
  assert.deepEqual(invokes.at(-1), { channel: "pet:abort", payload: { taskId: "t1" } });

  await api.queuedInput({ sessionId: "s1" }, "q1", "steer");
  assert.deepEqual(invokes.at(-1), { channel: "pet:queued-input", payload: { inputId: "q1", action: "steer" } });
  await api.queuedInput({ inputId: "q2", action: "cancel" });
  assert.deepEqual(invokes.at(-1).payload, { inputId: "q2", action: "cancel" });

  await api.pickImages();
  assert.equal(invokes.at(-1).channel, "pet:pick-images");
  await api.switchSession("s2");
  assert.deepEqual(invokes.at(-1), { channel: "pet:switch-session", payload: { sessionId: "s2" } });
  await api.activateNotification({
    id: "s1:task:t:completed",
    sessionId: "s1",
    kind: "completed",
    taskId: "t",
    approvalId: "drop-me",
    secret: "drop-me",
  });
  assert.equal(invokes.at(-1).channel, "pet:activate-notification");
  assert.equal(invokes.at(-1).payload.sessionId, "s1");
  assert.equal("secret" in invokes.at(-1).payload, false);
  await api.dismissNotification("s1:task:t:completed");
  assert.deepEqual(invokes.at(-1), {
    channel: "pet:dismiss-notification",
    payload: { id: "s1:task:t:completed" },
  });
  await api.retry({ sessionId: "s1", mode: "prep", generation: 5 });
  assert.equal(invokes.at(-1).channel, "pet:retry");
  assert.equal("sessionId" in invokes.at(-1).payload, true);

  await api.setExpanded(true);
  assert.deepEqual(invokes.at(-1), { channel: "pet:set-expanded", payload: { expanded: true } });
  await api.exit("double-click");
  assert.deepEqual(invokes.at(-1), { channel: "pet:exit", payload: { reason: "double-click" } });
  await api.openFullChat({
    reason: "complex-attention",
    sessionId: "s1",
    attentionId: "att-1",
    messageId: "m1",
    toolCallId: "c1",
    targetId: "td1",
    taskId: "t1",
    replyKey: "rk1",
    notificationId: "n1",
    target: { attentionId: "att-1", messageId: "m1", secret: "drop" },
  });
  assert.equal(invokes.at(-1).channel, "pet:open-full-chat");
  assert.equal(invokes.at(-1).payload.messageId, "m1");
  assert.equal(invokes.at(-1).payload.attentionId, "att-1");
  assert.equal(invokes.at(-1).payload.toolCallId, "c1");
  assert.equal(invokes.at(-1).payload.targetId, "td1");
  assert.equal(invokes.at(-1).payload.taskId, "t1");
  assert.equal(invokes.at(-1).payload.replyKey, "rk1");
  assert.equal(invokes.at(-1).payload.notificationId, "n1");
  assert.deepEqual(invokes.at(-1).payload.target, { attentionId: "att-1", messageId: "m1" });
  assert.equal("secret" in invokes.at(-1).payload.target, false);
  await api.moveBy(4, -6);
  assert.deepEqual(invokes.at(-1), { channel: "pet:move-by", payload: { dx: 4, dy: -6 } });
  await api.setPosition({ x: 10, y: 20 });
  assert.deepEqual(invokes.at(-1), { channel: "pet:set-position", payload: { x: 10, y: 20 } });
  await api.setPosition(30, 40);
  assert.deepEqual(invokes.at(-1).payload, { x: 30, y: 40 });
  await api.dragStart();
  assert.equal(invokes.at(-1).channel, "pet:drag-start");
  await api.dragMove();
  assert.equal(invokes.at(-1).channel, "pet:drag-move");
  await api.dragEnd();
  assert.equal(invokes.at(-1).channel, "pet:drag-end");
  await api.dragCancel();
  assert.equal(invokes.at(-1).channel, "pet:drag-cancel");
  await api.setPinned(true);
  assert.deepEqual(invokes.at(-1), { channel: "pet:set-pinned", payload: { pinned: true } });
  await api.setMenuState(true);
  assert.deepEqual(invokes.at(-1), { channel: "pet:set-menu-state", payload: { state: { menuOpen: true } } });
  await api.setMenuState({ notificationNav: true });
  assert.deepEqual(invokes.at(-1).payload, { state: { notificationNav: true } });
  await api.setComposerState({ hasDraft: true, hasAttachments: true, extra: "drop" });
  assert.deepEqual(invokes.at(-1), {
    channel: "pet:set-composer-state",
    payload: { hasDraft: true, hasAttachments: true },
  });
  await api.setDnd(true);
  assert.deepEqual(invokes.at(-1), { channel: "pet:set-dnd", payload: { dnd: true } });
  await api.showMenu();
  assert.equal(invokes.at(-1).channel, "pet:show-menu");
  await api.ackOnboarding();
  assert.equal(invokes.at(-1).channel, "pet:onboarding-ack");
  await api.navigationDone();
  assert.equal(invokes.at(-1).channel, "pet:navigation-done");
  await api.snapshot({ limit: 20 });
  assert.equal(invokes.at(-1).channel, "pet:snapshot");
  assert.deepEqual(invokes.at(-1).payload, { historyQuery: { limit: 20 } });

  for (const { channel } of invokes) assert.match(channel, /^pet:/, `unexpected channel ${channel}`);
  assert.equal(invokes.some(({ channel }) => channel.includes("approval")), false);
  assert.equal(invokes.some(({ channel }) => channel.includes("settings") || channel.includes("provider")), false);
});

test("event subscription filters non-object payloads and unsubscribes", () => {
  const { exposed, listeners } = loadPreload();
  const api = exposed.arcanePet;
  assert.equal(api.subscribe, api.onEvent);
  const received = [];
  const unsubscribe = api.onEvent((payload) => received.push(payload));
  const list = listeners.get("arcane:pet-event");
  assert.equal(list.length, 1);
  list[0]({ sender: "ignored" }, { sessionId: "s1", type: "task_state", task: { state: "running" } });
  list[0]({ sender: "ignored" }, null);
  list[0]({ sender: "ignored" }, "not-object");
  assert.deepEqual(received, [{ sessionId: "s1", type: "task_state", task: { state: "running" } }]);
  unsubscribe();
  assert.equal(listeners.get("arcane:pet-event").length, 0);
  const noop = api.onEvent("not a function");
  assert.equal(typeof noop, "function");
  noop();
  assert.equal(listeners.get("arcane:pet-event").length, 0);
});
