import test from "node:test";
import assert from "node:assert/strict";
import { SessionRegistry } from "../src/main/conversations/session-registry.js";
import { listUnifiedStoredSessions } from "../src/main/conversations/session-catalog.js";
import { SessionNavigation } from "../src/main/conversations/session-navigation.js";
import { sessionDirForMode } from "../src/main/session-mode.js";
import { AgentHost } from "../src/main/agent-host.js";
import { ModeHostController } from "../src/main/mode-host-controller.js";
import { readFileSync, mkdtempSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

function runInput(host, text) { host.submitInput(text, []); return host.tasks.run; }

function harness(root = null) {
  let count = 0;
  const created = [];
  const registry = new SessionRegistry({ createHost: () => {
    const events = [];
    const host = new AgentHost({ sendToRenderer: e => events.push(e), log: () => {} });
    const gate = deferred();
    /** @param {{sessionPath?: string}} [options] */
    const start = async ({ sessionPath } = {}) => {
      if (root && sessionPath && !existsSync(sessionPath)) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      const name = `session-${++count}`;
      const id = sessionPath ?? (root ? path.join(root, name) : name);
      host.sessionManager = { getSessionId: () => id, getSessionFile: () => id,
        getSessionName: () => "test" };
      host.session = /** @type {any} */ ({ messages: [], prompt: () => gate.promise, abort: async () => gate.resolve(), dispose() {} });
    };
    host.start = /** @type {any} */ (start);
    host.listSessions = async () => [];
    if (root) host.openSessionManager = () => {};
    created.push({ host, gate, events });
    return host;
  } });
  return { registry, created };
}

test("resident list metadata uses the native journal while the first turn is not flushed", async () => {
  const { registry } = harness();
  const host = await registry.start();
  const id = host.describeCurrent().id;
  host.listSessions = async () => [{ id, firstMessage: "(no messages)", messageCount: 0, modified: 10 }];
  host.sessionManager.getEntries = () => [
    { type: "message", message: { role: "user", content: [{ type: "text", text: "First\n request" }] } },
    { type: "message", message: { role: "assistant", content: "previous branch" } },
    { type: "session_info", name: "test" },
  ];
  host.session.messages = []; // Compacted/selected branch is not the entire native journal.
  const [row] = await registry.listSessions();
  assert.equal(row.firstMessage, "First request");
  assert.equal(row.messageCount, 2);
  assert.equal(row.modified, 10, "metadata correction must not invent newer activity ordering");
  assert.equal(row.name, "test");
});

test("deletion blocks input and reopening, waits for stop, coalesces retries and preserves later selection", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "arcane-delete-"));
  const { registry, created } = harness(root);
  const a = await registry.start(), file = a.describeCurrent().path;
  writeFileSync(file, "history");
  const run = runInput(a, "work"), stopped = deferred(); let aborts = 0;
  await new Promise(resolve => setImmediate(resolve));
  a.session.abort = async () => { aborts++; await stopped.promise; created[0].gate.resolve(); };
  const deleting = registry.deleteSession(file), again = registry.deleteSession(file);
  assert.equal(a.submitInput("late", [], "late").code, "SESSION_DELETING");
  await assert.rejects(registry.select(file), { code: "SESSION_DELETING" });
  const b = await registry.select(null, true);
  assert.equal(existsSync(file), true); assert.equal(a.busy, true);
  stopped.resolve(); assert.equal((await deleting).ok, true); assert.equal((await again).ok, true); await run;
  assert.equal(aborts, 1); assert.equal(existsSync(file), false); assert.equal(a.session, null);
  assert.equal(registry.activeHost, b); assert.equal(registry.get(a.describeCurrent().id), undefined);
  await assert.rejects(registry.select(file), { code: "ENOENT" });
});

test("deleting the selected session emits the replacement with its activation generation", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "arcane-delete-generation-"));
  const { registry, created } = harness(root);
  let generation = 0;
  registry.setActivation(host => { host.generation = ++generation; });
  const first = await registry.start();
  writeFileSync(first.describeCurrent().path, "first");
  const selected = await registry.select(null, true);
  writeFileSync(selected.describeCurrent().path, "selected");
  assert.equal((await registry.deleteSession(selected.describeCurrent().path)).ok, true);
  assert.equal(created.length, 3);
  assert.equal(registry.activeHost, created[2].host);
  const event = created[2].events.find(value => value.type === "session_switched");
  assert.equal(event.generation, 3);
  assert.equal(event.generation, registry.activeHost.generation);
});

test("deletion during historical loading retires the uninstalled host before removing the file", async () => {
  const file = path.join(mkdtempSync(path.join(os.tmpdir(), "arcane-delete-load-")), "history.jsonl");
  writeFileSync(file, "history");
  const gate = deferred(); let disposed = 0;
  const registry = new SessionRegistry({ createHost: () => ({
    start: () => gate.promise, describeCurrent: () => ({ id: "loaded", path: file }), dispose: () => { disposed++; },
  }) });
  registry.activeHost = { openSessionManager() { return { getSessionId: () => "loaded" }; } };
  const loading = registry.select(file).catch(error => error.code);
  const deleting = registry.deleteSession(file);
  assert.equal(existsSync(file), true); gate.resolve();
  assert.equal(await loading, "SESSION_DELETING"); assert.equal((await deleting).ok, true);
  assert.equal(disposed, 1); assert.equal(registry.allHosts().length, 0); assert.equal(existsSync(file), false);
});

test("deletion waits for an already started model write before unlinking history", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "arcane-delete-model-"));
  const { registry } = harness(root);
  const host = await registry.start(), file = host.describeCurrent().path, gate = deferred();
  writeFileSync(file, "original");
  host.modelRuntime = { getModel: (provider, id) => ({ provider, id }) };
  host.session.model = { provider: "p", id: "old" };
  host.session.setModel = async () => { await gate.promise; writeFileSync(file, "model change"); };
  const changing = host.setCurrentModel("p", "new");
  const deleting = registry.deleteSession(file);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(existsSync(file), true);
  gate.resolve(); await changing;
  assert.equal((await deleting).ok, true);
  assert.equal(existsSync(file), false); assert.equal(host.retired, true);
});

test("failed filesystem deletion preserves the file and allows opening a fresh host", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "arcane-delete-failure-"));
  const { registry } = harness(root);
  const a = await registry.select(root);
  const result = await registry.deleteSession(root); // unlink cannot remove a directory
  assert.equal(result.ok, false); assert.equal(a.retired, true);
  assert.notEqual(await registry.select(root), a); assert.equal(existsSync(root), true);
});

test("replacement startup failure cannot report an already committed deletion as failed", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "arcane-delete-replacement-"));
  const { registry } = harness(root);
  const a = await registry.start(), file = a.describeCurrent().path;
  writeFileSync(file, "history");
  const create = registry.createHost;
  registry.createHost = () => ({ start: async () => { throw new Error("startup failed"); }, dispose() {} });
  const result = await registry.deleteSession(file);
  assert.equal(result.ok, true); assert.equal(result.warning, "startup failed");
  assert.equal(existsSync(file), false); assert.equal(registry.activeHost, null);
  registry.createHost = create; assert.ok(await registry.start());
});

test("mode controller recovers an empty registry after deletion replacement fails, sharing retry initialization", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "arcane-mode-recovery-"));
  const { registry, created } = harness(root);
  const controller = new ModeHostController({ hosts: { prep: registry, combat: harness().registry } });
  const initial = await controller.readySnapshot();
  const file = initial.host.describeCurrent().path;
  writeFileSync(file, "history");
  const create = registry.createHost;
  registry.createHost = () => ({ start: async () => { throw new Error("startup failed"); }, dispose() {} });
  assert.equal((await registry.deleteSession(file)).ok, true);
  assert.equal(registry.activeHost, null);
  assert.equal(controller.matches(initial), false);
  await assert.rejects(controller.ensureStarted("prep"), /startup failed/);
  const gate = deferred();
  registry.createHost = () => {
    const host = create(), start = host.start;
    host.start = async options => { await gate.promise; await start(options); };
    return host;
  };
  const first = controller.ensureStarted("prep"), second = controller.ensureStarted("prep");
  assert.equal(first, second, "concurrent recovery shares one start promise");
  const ready = controller.readySnapshot();
  gate.resolve(); await Promise.all([first, second]);
  const recovered = await ready;
  assert.equal(created.length, 2, "recovery creates only one replacement host");
  assert.equal(recovered.host, registry.activeHost);
  assert.notEqual(recovered.host, initial.host);
  assert.equal(controller.matches(recovered), true);
  assert.equal(existsSync(file), false, "recovery never recreates the deleted session");
  assert.equal((await controller.switchTo("prep")).host, recovered.host);
});

test("same-mode A to B to A retains running host; stopping A does not stop B", async () => {
  const { registry, created } = harness();
  const a = await registry.start();
  const aRun = runInput(a, "A");
  const aTask = a.task.id;
  const b = await registry.select(null, true);
  const bRun = runInput(b, "B");
  assert.notEqual(a, b);
  assert.equal(a.busy, true);
  assert.equal(b.busy, true);
  assert.equal(await registry.select(a.describeCurrent().path), a);
  assert.equal(created.length, 2);
  assert.equal(a.task.id, aTask);
  assert.equal((await registry.listSessions()).filter(s => s.busy).length, 2);
  await a.abort(aTask);
  await aRun;
  assert.equal(a.task.state, "stopped");
  assert.equal(b.busy, true);
  created[1].gate.resolve();
  await bRun;
  assert.equal(b.task.state, "completed");
});

test("initialization without a selected host reuses a live resident instead of recreating its SDK session", async () => {
  const { registry, created } = harness();
  const b = await registry.start();
  const running = runInput(b, "background task");
  registry.activeHost = null; // Selected A was removed and its replacement failed.
  try {
    assert.equal(await registry.start(), b);
    assert.equal(registry.get(b.describeCurrent().id), b);
    assert.equal(created.length, 1);
    assert.equal(b.busy, true);
  } finally { created[0].gate.resolve(); await running; }
});

test("stale task stop never aborts a later task", async () => {
  const { registry } = harness();
  const host = await registry.start();
  const run = runInput(host, "task");
  assert.deepEqual(await host.abort("old-task"), { ok: false, code: "STALE_TASK" });
  assert.equal(host.busy, true);
  await host.abort(host.task.id);
  await run;
});

test("last selection wins even if an earlier session loads later", async () => {
  const slow = deferred();
  const registry = new SessionRegistry({ createHost: () => {
    let id;
    return { async start({ sessionPath }) { id = sessionPath; if (id === "slow") await slow.promise; },
      describeCurrent: () => ({ id, path: id }), dispose() {} };
  } });
  const earlier = registry.select("slow");
  const fast = await registry.select("fast");
  slow.resolve();
  await earlier;
  assert.equal(registry.activeHost, fast);
  assert.equal(registry.allHosts().length, 2);
});

test("mode snapshots capture the actual session host, not a mutable registry", async () => {
  const prep = harness().registry;
  const combat = harness().registry;
  const controller = new ModeHostController({ hosts: { prep, combat } });
  const a = await controller.readySnapshot();
  const b = await prep.select(null, true);
  assert.notEqual(a.host, b);
  assert.equal(controller.matches(a), false);
  assert.equal(controller.snapshot().host, b);
  await controller.switchTo("combat");
  await controller.switchTo("prep");
  assert.equal(controller.snapshot().host, b);
});

test("renderer ignores another session and a previous task's terminal event", () => {
  const source = readFileSync(new URL("../src/renderer/chat.js", import.meta.url), "utf8");
  const handler = source.slice(source.indexOf("function onEvent(event)"), source.indexOf("// ---------- slash 候选弹窗"));
  const states = [];
  const context = vm.createContext({ currentMode: "prep", selectedSessionId: "B", selectedTaskId: "new",
    setBusy: value => states.push(value), showTaskState() {} });
  vm.runInContext(handler, context);
  context.onEvent({ type: "task_state", mode: "prep", sessionId: "A", taskId: "a", task: { id: "a", state: "completed" } });
  context.onEvent({ type: "task_state", mode: "prep", sessionId: "B", taskId: "old", task: { id: "old", state: "completed" } });
  assert.deepEqual(states, []);
  context.onEvent({ type: "task_state", mode: "prep", sessionId: "B", taskId: "new", task: { id: "new", state: "completed" } });
  assert.deepEqual(states, [false]);
});

test("a fresh session inherits the model of the session the user is leaving", async () => {
  const rows = {};
  const { registry } = harness();
  registry.navigation = { get: id => ({ ...(rows[id] ?? {}) }) };
  await registry.select("session-a", false);
  // 离开的会话自己没选过模型(只是全局默认兜底):不算继承,不把默认钉成新会话的显式选择
  assert.equal((await registry.select(null, true)).inheritModelRef, null);
  registry.activeHost._currentModelRef = { providerId: "kimi", modelId: "k3" };
  assert.deepEqual((await registry.select(null, true)).inheritModelRef, { providerId: "kimi", modelId: "k3" });
  // 显式选择优先于会话实际持有的模型:任务进行中改选的模型先记在会话元数据上
  const leaving = registry.activeHost;
  rows[leaving.describeCurrent().id] = { selectedModel: { providerId: "deepseek", modelId: "deepseek-flash" } };
  assert.deepEqual((await registry.select(null, true)).inheritModelRef, { providerId: "deepseek", modelId: "deepseek-flash" });
  // 打开已有会话不走继承:它恢复自己的模型
  assert.equal((await registry.select("session-opened", false)).inheritModelRef, null);
});


test("activation callback receives unified host transitions and skipped for non-activating loads", async () => {
  const { registry, created } = harness();
  const activations = [];
  registry.setActivation(async (host, context) => activations.push({ host, previous: context.previous, fresh: context.fresh }));
  const a = await registry.start();
  assert.equal(activations.length, 1);
  assert.equal(activations[0].host, a);
  assert.equal(activations[0].previous, null);
  const b = await registry.select(null, true);
  assert.equal(activations.length, 2);
  assert.equal(activations[1].host, b);
  assert.equal(activations[1].previous, a);
  assert.equal(activations[1].fresh, true);
  assert.equal(await registry.select(a.describeCurrent().path), a);
  assert.equal(activations.length, 3);
  assert.equal(activations[2].previous, b);
  assert.equal(await registry.select(b.describeCurrent().path), b);
  assert.equal(activations.length, 4);
  assert.equal(activations[3].previous, a);

  a.canEvict = () => true;
  a.persistForEviction = () => {};
  a.lastUsedAt = 0;
  const aId = a.describeCurrent().id;
  const originalPath = a.describeCurrent().path;
  assert.deepEqual(registry.prune({ now: Date.now() + 600_000, idleMs: 1, keepIdle: 0 }), [aId]);
  assert.equal(registry.evicted.get(aId), originalPath, "evicted keeps the original path");
  const beforeLoad = activations.length;
  const loaded = await registry.getOrLoad(aId);
  assert.notEqual(loaded, a);
  assert.equal(loaded.describeCurrent().path, originalPath);
  assert.equal(activations.length, beforeLoad, "command target loading never navigates or activates");
  assert.equal(registry.activeHost, b);
  assert.equal(created.length, 3);
});

test("unified inventory errors are exposed and empty-session navigation metadata is preserved", async () => {
  const errors = [{ code: "SESSION_ID_DUPLICATE", id: "dup", path: "dup.jsonl" }];
  const navigation = { get: id => id === "a" ? { customTitle: "空会话", lastPanelUrl: "https://vtt.example/game" } : {} };
  const registry = new SessionRegistry({
    navigation,
    createHost: () => assert.fail("list must not initialize a host"),
    listStored: async () => ({
      sessions: [{ id: "a", path: "a.jsonl", cwd: "", name: "", firstMessage: "", firstMessageI18n: "sessions.unsaved",
        messageCount: 0, modified: 1, sourceMode: "prep", directory: "prep" }],
      errors,
    }),
  });
  const rows = await registry.listSessions();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].customTitle, "空会话");
  assert.equal(rows[0].name, "空会话");
  assert.equal(rows[0].lastPanelUrl, "https://vtt.example/game");
  assert.equal(rows[0].sourceMode, "prep");
  assert.equal(rows[0].firstMessageI18n, "sessions.unsaved");
  assert.deepEqual(registry.storageErrors(), errors);
});


test("unified inventory drives navigation archive and targeted deletion for historical combat sessions", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "arcane-unified-registry-"));
  const prepDir = sessionDirForMode(root, "prep"), combatDir = sessionDirForMode(root, "combat");
  mkdirSync(prepDir, { recursive: true }); mkdirSync(combatDir, { recursive: true });
  const combatFile = path.join(combatDir, "old.jsonl");
  writeFileSync(combatFile, [
    { type: "session", id: "combat-1", cwd: root },
    { type: "custom", customType: "arcane.session", data: { mode: "combat", schemaVersion: 1 } },
    { type: "message", message: { role: "user", content: "历史战斗" } },
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const navigation = new SessionNavigation({ file: path.join(root, "session-navigation.json") });
  const cleaned = [];
  const registry = new SessionRegistry({
    listStored: () => listUnifiedStoredSessions(root),
    navigation,
    cleanup: id => cleaned.push(id),
    createHost: () => assert.fail("must not start a host"),
  });
  registry.activeHost = { openSessionManager: () => ({ getSessionId: () => "combat-1" }) };
  const [row] = await registry.listSessions();
  assert.equal(row.id, "combat-1");
  assert.equal(row.sourceMode, "combat");
  assert.equal(row.firstMessage, "历史战斗");

  navigation.mutate(row.id, "archive", null, {});
  assert.ok((await registry.listSessions()).find(item => item.id === row.id).archivedAt > 0);

  const result = await registry.deleteSession(row.path);
  assert.equal(result.ok, true);
  assert.equal(existsSync(combatFile), false);
  assert.deepEqual(cleaned, ["combat-1"]);
});
