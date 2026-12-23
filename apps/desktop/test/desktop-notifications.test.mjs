import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DesktopNotifications } from "../src/main/conversations/desktop-notifications.js";
import { ActivityCenter } from "../src/main/conversations/activity-center.js";
import { SessionProjection } from "../src/main/sync/session-projection.js";

function tempFile(name = "settings.json") {
  return path.join(mkdtempSync(path.join(os.tmpdir(), "arcane-notice-")), name);
}

function harness(overrides = {}) {
  const file = overrides.file ?? tempFile();
  const created = [], toasts = [], events = [], activated = [], removed = [], cleared = [];
  const rows = overrides.rows ?? new Map();
  let focus = false, current = null, supported = true;
  const options = {
    file,
    supported: () => supported,
    foreground: () => focus,
    currentSession: () => current,
    lookup: id => rows.get(id),
    activate: notice => { activated.push(notice); },
    text: kind => kind,
    deliverToast: toast => { toasts.push(toast); },
    removeToast: id => { removed.push(id); },
    clearToasts: () => { cleared.push(true); },
    emit: event => { events.push(event); },
    create: createOptions => {
      const native = new EventEmitter();
      native.options = createOptions;
      native.show = () => { native.shown = true; };
      native.close = () => { native.closed = true; native.emit("close"); };
      created.push(native);
      return native;
    },
    ...overrides.options,
  };
  const broker = new DesktopNotifications(options);
  const notice = overrides.notice ?? { sessionId: "A", taskId: "a", key: "task:a:completed", kind: "completed", name: "A" };
  if (!overrides.rows) rows.set("A", { sessionId: "A", taskId: "a", state: "completed", unread: true, attentionIds: [] });
  return { broker, options, file, notice, created, toasts, events, rows, activated, removed, cleared,
    setFocus: value => { focus = value; }, setCurrent: value => { current = value; }, setSupported: value => { supported = value; } };
}

function centerHarness(overrides = {}) {
  const file = overrides.file ?? tempFile();
  const created = [], toasts = [], events = [], activated = [], notices = [];
  const described = new Map([["A", { name: "A", mode: "prep", path: "A.jsonl" }],
    ["B", { name: "B", mode: "prep", path: "B.jsonl" }]]);
  let focus = false, current = "B", supported = true;
  let broker;
  const center = new ActivityCenter({ describe: id => described.get(id) ?? null,
    foreground: id => focus && current === id,
    notify: notice => { notices.push(notice); broker?.deliver(notice); } });
  broker = new DesktopNotifications({
    file, supported: () => supported, foreground: () => focus, currentSession: () => current,
    lookup: id => center.get(id), text: kind => kind,
    activate: notice => { activated.push(notice); },
    deliverToast: toast => { toasts.push(toast); },
    emit: event => { events.push(event); },
    create: createOptions => {
      const native = new EventEmitter();
      native.options = createOptions;
      native.show = () => {};
      native.close = () => { native.closed = true; native.emit("close"); };
      created.push(native);
      return native;
    },
    ...overrides.options,
  });
  const projections = new Map();
  const send = (id, payload) => {
    if (!projections.has(id)) projections.set(id, new SessionProjection({ sessionId: id, epoch: "boot-1" }));
    const event = projections.get(id).publish({ taskId: payload.task?.id, ...payload });
    center.observe(event);
    return event;
  };
  return { center, broker, notices, created, toasts, events, activated, described, send,
    setFocus: value => { focus = value; }, setCurrent: value => { current = value; }, setSupported: value => { supported = value; } };
}

test("notifications default on, write schemaVersion 1 settings atomically, and preserve legacy false", () => {
  const h = harness({ options: { now: () => 1766400000000 } });
  const file = h.file;
  assert.equal(existsSync(file), false);
  assert.equal(h.broker.enabled, true);
  h.broker.deliver(h.notice);
  assert.equal(h.created.length, 1);
  assert.deepEqual(h.created[0].options, { title: "A", body: "completed" });
  assert.equal("silent" in h.created[0].options, false);
  assert.equal(existsSync(file), false);
  assert.equal(h.broker.setEnabled(false).ok, true);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { schemaVersion: 1, enabled: false, updatedAt: 1766400000000 });
  assert.equal(h.created[0].closed, true);
  assert.equal(new DesktopNotifications({ ...h.options, file }).enabled, false);

  const legacyFile = tempFile();
  writeFileSync(legacyFile, JSON.stringify({ enabled: false }));
  const legacy = new DesktopNotifications({ ...h.options, file: legacyFile });
  assert.equal(legacy.enabled, false);
  assert.equal(legacy.storageError, false);
});

test("malformed settings default on with storageError and recover on an explicit atomic write", () => {
  const file = tempFile();
  writeFileSync(file, "{broken");
  const h = harness({ file, options: { now: () => 55 } });
  assert.equal(h.broker.enabled, true);
  assert.equal(h.broker.storageError, true);
  assert.equal(h.broker.status().storageError, true);
  const result = h.broker.setEnabled(true);
  assert.equal(result.ok, true);
  assert.equal(result.storageError, false);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { schemaVersion: 1, enabled: true, updatedAt: 55 });

  const invalidFile = tempFile();
  writeFileSync(invalidFile, JSON.stringify({ enabled: "yes" }));
  const invalid = new DesktopNotifications({ ...h.options, file: invalidFile });
  assert.equal(invalid.enabled, true);
  assert.equal(invalid.storageError, true);
});

test("write failures keep the in-memory preference and report the storage error", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "arcane-notice-fail-"));
  const blocker = path.join(dir, "file");
  writeFileSync(blocker, "not a directory");
  const h = harness({ file: path.join(blocker, "settings.json") });
  assert.equal(h.broker.setEnabled(false).ok, false);
  assert.equal(h.broker.setEnabled(false).code, "SETTINGS_WRITE_FAILED");
  assert.equal(h.broker.enabled, true);
  assert.equal(h.broker.storageError, true);
  h.broker.create = () => { throw new Error("OS unavailable"); };
  assert.doesNotThrow(() => h.broker.deliver(h.notice));
  assert.equal(h.broker.status().deliveryFailed, true);
});

test("four routing cases: current, other-session toast, background native and unsupported OS", () => {
  const native = harness();
  native.broker.deliver(native.notice);
  assert.equal(native.created.length, 1);
  assert.equal(native.toasts.length, 0);

  const current = harness();
  current.setFocus(true);
  current.setCurrent("A");
  current.broker.deliver(current.notice);
  assert.equal(current.created.length, 0);
  assert.equal(current.toasts.length, 0);
  assert.equal(current.events.length, 0);

  const other = harness();
  other.setFocus(true);
  other.setCurrent("B");
  other.setSupported(false);
  other.broker.deliver({ ...other.notice, text: "PRIVATE_BODY", args: "PRIVATE_ARGS" });
  assert.equal(other.created.length, 0);
  assert.equal(other.toasts.length, 1);
  assert.equal(other.toasts[0].sessionId, "A");
  assert.equal(other.toasts[0].key, "task:a:completed");
  assert.equal(other.toasts[0].target.kind, "completed");
  assert.equal(JSON.stringify(other.toasts[0]).includes("PRIVATE"), false);

  const unsupported = harness();
  unsupported.setSupported(false);
  unsupported.broker.deliver(unsupported.notice);
  assert.equal(unsupported.created.length, 0);
  assert.equal(unsupported.toasts.length, 0);
  // Returning to the foreground never catches up a stale background completion.
  unsupported.setFocus(true);
  unsupported.setCurrent("B");
  unsupported.broker.reconcile("A");
  unsupported.broker.deliver(unsupported.notice);
  assert.equal(unsupported.toasts.length, 0);
});

test("disabled notifications stop OS and toast delivery while activity remains", () => {
  const h = centerHarness();
  assert.equal(h.broker.setEnabled(false).ok, true);
  h.setFocus(true);
  h.setCurrent("B");
  h.send("A", { type: "task_state", task: { id: "a", state: "running" } });
  h.send("A", { type: "task_state", task: { id: "a", state: "completed" } });
  assert.equal(h.created.length, 0);
  assert.equal(h.toasts.length, 0);
  assert.equal(h.center.get("A").state, "completed");
  assert.equal(h.center.get("A").unread, true);
  assert.equal(h.center.get("A").terminalNotice.clickable, true);
  h.center.flush();
});

test("native and toast clicks claim one unified deep-link notice and queue it for the renderer", () => {
  const h = harness();
  h.broker.deliver(h.notice);
  h.created[0].emit("click");
  assert.equal(h.activated.length, 1);
  assert.equal(h.activated[0].sessionId, "A");
  assert.equal(h.activated[0].target.taskId, "a");
  const targetEvent = h.events.find(event => event.type === "notification_target");
  assert.equal(targetEvent.notice.key, "task:a:completed");
  assert.equal(targetEvent.target.sessionId, "A");
  const target = h.broker.takeTarget();
  assert.equal(target.notice.sessionId, "A");
  assert.equal(target.target.taskId, "a");
  assert.equal(h.broker.takeTarget(), null);
  h.created[0].emit("click");
  assert.equal(h.activated.length, 1);

  const toast = harness();
  toast.setFocus(true);
  toast.setCurrent("B");
  toast.rows.get("A").attentionIds = ["question:q"];
  toast.rows.get("A").state = "waiting_user";
  toast.broker.deliver({ ...toast.notice, kind: "waiting_user", key: "question:q", attentionId: "q", taskId: "a" });
  assert.equal(toast.toasts.length, 1);
  const toastId = toast.toasts[0].id;
  const clicked = toast.broker.clickToast(toastId);
  assert.equal(clicked.ok, true);
  assert.equal(toast.removed.includes(toastId), true);
  assert.equal(toast.activated[0].attentionId, "q");
  assert.equal(toast.broker.takeTarget().target.attentionId, "q");
  assert.equal(toast.broker.clickToast(toastId).ok, false);
});

test("read, answered, removed and disabled notifications cannot redirect to stale work", () => {
  const h = harness();
  h.broker.deliver(h.notice);
  h.rows.get("A").unread = false;
  h.broker.reconcile("A");
  assert.equal(h.created[0].closed, true);
  h.created[0].emit("click");
  assert.equal(h.activated.length, 0);
  const question = { ...h.notice, key: "question:q", kind: "waiting_user", attentionId: "q" };
  h.rows.get("A").unread = true;
  h.rows.get("A").attentionIds = ["question:q", "question:q2"];
  h.broker.deliver(question);
  h.rows.get("A").attentionIds = ["question:q2"];
  h.broker.reconcile("A");
  assert.equal(h.created[1].closed, true);
  h.broker.deliver({ ...question, key: "question:q2", attentionId: "q2" });
  h.rows.delete("A");
  h.broker.reconcile("A");
  assert.equal(h.created[2].closed, true);
  h.broker.setEnabled(false);
  h.created[2].emit("click");
  assert.equal(h.activated.length, 0);
});

test("two-phase claim survives focus/opened races but is cancelled by delete, answer, new task and disable", () => {
  const race = centerHarness();
  race.setFocus(false);
  race.send("A", { type: "task_state", task: { id: "a", state: "running" } });
  race.send("A", { type: "message", role: "assistant", key: "assistant:1", text: "done" });
  race.send("A", { type: "task_state", task: { id: "a", state: "completed" } });
  assert.equal(race.created.length, 1);
  race.broker.activate = notice => {
    race.activated.push(notice);
    race.center.opened("A");
    race.broker.reconcile("A");
  };
  race.created[0].emit("click");
  assert.equal(race.center.get("A").unread, false);
  assert.equal(race.center.get("A").terminalNotice.clickable, false);
  const claimed = race.broker.takeTarget();
  assert.equal(claimed.notice.target.replyKey, "assistant:1");
  assert.equal(claimed.target.replyKey, "assistant:1");

  const removed = centerHarness();
  removed.send("A", { type: "task_state", task: { id: "a", state: "running" } });
  removed.send("A", { type: "task_state", task: { id: "a", state: "completed" } });
  removed.created[0].emit("click");
  removed.center.remove("A");
  removed.broker.reconcile("A");
  assert.equal(removed.broker.takeTarget(), null);

  const answered = centerHarness();
  answered.send("A", { type: "task_state", task: { id: "a", state: "running" } });
  answered.send("A", { type: "attention", attention: { id: "q", state: "pending" } });
  assert.equal(answered.created.length, 1);
  answered.created[0].emit("click");
  assert.equal(answered.broker.targets.length, 1);
  answered.send("A", { type: "attention", attention: { id: "q", state: "answered" } });
  answered.broker.reconcile("A");
  assert.equal(answered.broker.takeTarget(), null);

  const replaced = centerHarness();
  replaced.send("A", { type: "task_state", task: { id: "a", state: "running" } });
  replaced.send("A", { type: "task_state", task: { id: "a", state: "completed" } });
  replaced.created[0].emit("click");
  replaced.send("A", { type: "task_state", task: { id: "b", state: "running" } });
  replaced.broker.reconcile("A");
  assert.equal(replaced.broker.takeTarget(), null);

  const disabled = centerHarness();
  disabled.send("A", { type: "task_state", task: { id: "a", state: "running" } });
  disabled.send("A", { type: "task_state", task: { id: "a", state: "completed" } });
  disabled.created[0].emit("click");
  assert.equal(disabled.broker.targets.length, 1);
  disabled.broker.setEnabled(false);
  assert.equal(disabled.broker.takeTarget(), null);
});

test("rapid clicks drain FIFO with bounded capacity and queued targets wait for a ready renderer", () => {
  const rows = new Map();
  for (const id of ["A", "B", "C", "D", "E"]) {
    rows.set(id, { sessionId: id, taskId: `t-${id}`, state: "completed", unread: true, attentionIds: [] });
  }
  const h = harness({ rows, options: { maxTargets: 3 } });
  for (const id of ["A", "B", "C", "D", "E"]) {
    h.broker.deliver({ sessionId: id, taskId: `t-${id}`, key: `task:t-${id}:completed`, kind: "completed", name: id });
  }
  assert.equal(h.created.length, 5);
  for (const native of h.created) native.emit("click");
  assert.equal(h.activated.length, 5);
  assert.equal(h.broker.targets.length, 3);
  const drained = [];
  while (true) {
    const target = h.broker.takeTarget();
    if (!target) break;
    drained.push(target.notice.sessionId);
  }
  assert.deepEqual(drained, ["C", "D", "E"]);
  assert.equal(h.broker.takeTarget(), null);
});

test("reconcile keeps unread terminal notifications clickable after host eviction and live idle snapshots", () => {
  const h = centerHarness();
  h.send("A", { type: "task_state", task: { id: "a", state: "running" } });
  h.send("A", { type: "message", role: "assistant", key: "message:r1", text: "reply" });
  const done = h.send("A", { type: "task_state", task: { id: "a", state: "completed" } });
  assert.equal(h.created.length, 1);
  h.center.reconcile({ session: { id: "A", name: "A" }, task: null,
    inFlight: { runtimeEpoch: "boot-1", seq: done.seq + 2 } }, "prep");
  h.broker.reconcile("A");
  assert.equal(h.center.get("A").state, "idle");
  assert.equal(h.center.get("A").terminalNotice.clickable, true);
  assert.equal(h.created[0].closed, undefined);
  h.described.delete("A");
  h.created[0].emit("click");
  const target = h.broker.takeTarget();
  assert.equal(target.target.replyKey, "message:r1");
  assert.equal(target.notice.target.replyKey, "message:r1");
});

test("ActivityCenter consumption suppresses historical and disabled-period notification replay", () => {
  const h = centerHarness();
  const center = new ActivityCenter({ describe: () => ({ mode: "prep", name: "A" }),
    notify: notice => h.broker.deliver(notice), foreground: () => false });
  const rows = new Map();
  h.broker.lookup = id => center.get(id) ?? rows.get(id);
  const done = { sessionId: "A", runtimeEpoch: "boot", seq: 1, type: "task_state", task: { id: "a", state: "completed" } };
  h.broker.setEnabled(false);
  center.observe(done);
  h.broker.setEnabled(true);
  center.observe(done);
  center.observe({ ...done, seq: 2 });
  assert.equal(h.created.length, 0);
  center.observe({ ...done, seq: 3, taskId: "b", task: { id: "b", state: "completed" } });
  assert.equal(h.created.length, 1);
  center.observe({ ...done, seq: 4, taskId: "b", task: { id: "b", state: "completed" } });
  assert.equal(h.created.length, 1);
  center.flush();
});

test("opening target removes its toast and stale toast clicks are marked invalid", () => {
  const h = centerHarness();
  h.setFocus(true);
  h.setCurrent("B");
  h.send("A", { type: "task_state", task: { id: "a", state: "running" } });
  h.send("A", { type: "task_state", task: { id: "a", state: "completed" } });
  assert.equal(h.toasts.length, 1);
  const toast = h.toasts[0];
  h.center.opened("A");
  h.center.flush();
  h.broker.reconcile("A");
  assert.equal(h.events.some(event => event.type === "task_toast" && event.action === "remove"), true);
  assert.equal(h.broker.clickToast(toast.id).ok, false);
  assert.equal(h.activated.length, 0);

  h.send("A", { type: "task_state", task: { id: "b", state: "running" } });
  h.send("A", { type: "task_state", task: { id: "b", state: "completed" } });
  const second = h.toasts.at(-1);
  assert.equal(h.broker.clickToast(second.id).ok, true);
  assert.equal(h.broker.takeTarget().notice.taskId, "b");
});

test("current Chat does not toast while another Chat does, and disabling clears active toasts and native notices", () => {
  const h = centerHarness();
  h.setFocus(true);
  h.setCurrent("B");
  h.send("A", { type: "task_state", task: { id: "a", state: "running" } });
  h.send("A", { type: "task_state", task: { id: "a", state: "completed" } });
  assert.equal(h.toasts.length, 1);
  assert.equal(h.created.length, 0);
  h.send("B", { type: "task_state", task: { id: "b", state: "running" } });
  h.send("B", { type: "task_state", task: { id: "b", state: "completed" } });
  assert.equal(h.toasts.length, 1);
  assert.equal(h.created.length, 0);
  h.broker.setEnabled(false);
  assert.equal(h.broker.toasts.size, 0);
  assert.equal(h.events.some(event => event.type === "task_toast" && event.action === "clear"), true);
  assert.equal(h.center.get("A").unread, true);
});

test("a taken target can be requeued when renderer navigation changes before opening", () => {
  const h = harness();
  h.broker.deliver(h.notice);
  h.created[0].emit("click");
  const target = h.broker.takeTarget();
  assert.equal(target.notice.sessionId, "A");
  assert.equal(h.broker.requeueTarget(target), true);
  assert.equal(h.broker.requeueTarget(target), false);
  assert.equal(h.broker.takeTarget().notice.taskId, "a");
  assert.equal(h.broker.requeueTarget({ notice: { sessionId: "missing", key: "k" } }), false);
});
