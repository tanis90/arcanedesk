import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";
import { ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { BrowserSessionManager } from "../src/main/browser-session-manager.js";
import { FoundryCredentialStore } from "../src/main/foundry-services.js";
import { sessionDirForMode, readSessionMode } from "../src/main/session-mode.js";
import { activeToolNames, activeToolNamesForProfile } from "../src/main/foundry-tool-policy.js";
const scratch = mkdtempSync(path.join(os.tmpdir(), "arcane-host-tools-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
import test from "node:test";

import {
  AgentHost,
  arcaneShellTool,
  builtinToolNamesForPlatform,
  initialModelRefForAttach,
  pinArcaneNodeForShellSpawn,
} from "../src/main/agent-host.js";

function buildHarness({ call, sendToRenderer = () => {} } = {}) {
  const foundryRuntime = {
    lastWorldInfo: null,
    call: call ?? (async () => ({})),
  };
  const host = new AgentHost({
    foundryRuntime,
    operationStorageDir: mkdtempSync(path.join(scratch, "session-")),
    getFoundryView: () => null,
    openFoundry: async () => ({ ok: true, summary: "open" }),
    sendToRenderer,
    log: () => {},
  });
  host.describeCurrent = () => ({ id: "test" });
  host.taskCoordinator = () => ({ currentInputBinding: () => ({ taskId: "task", metadata: Promise.resolve({ world: { origin: "https://test", id: "w" }, selectedTokenUuids: [] }) }) });
  return {
    host,
    foundryRuntime,
    tools: new Map(host.buildTools().map((tool) => [tool.name, tool])),
  };
}

test("model access follows the session's actual current model instead of the stored fallback", () => {
  const checked = [];
  const host = new AgentHost({
    providerStore: {
      effectiveModel: () => ({ providerId: "arcane-spark", modelId: "arcane-spark" }),
      missingApiKeyForModel(model) {
        checked.push(model);
        return model?.providerId === "arcane-spark"
          ? { providerId: "arcane-spark", providerName: "Arcane Spark", arcaneSpark: true }
          : null;
      },
    },
    sendToRenderer: () => {},
    log: () => {},
  });

  host.session = { model: { provider: "kimi", id: "kimi-for-coding" } };
  assert.deepEqual(host.currentModelRef(), { providerId: "kimi", modelId: "kimi-for-coding" });
  assert.equal(host.missingApiKeyForCurrentModel(), null);
  assert.deepEqual(checked.at(-1), { providerId: "kimi", modelId: "kimi-for-coding" });

  host.session = null;
  assert.deepEqual(host.currentModelRef(), { providerId: "arcane-spark", modelId: "arcane-spark" });
  assert.equal(host.missingApiKeyForCurrentModel().arcaneSpark, true);
});

test("an unconfigured model can be selected before its key activates the Agent session", async () => {
  let missing = true;
  let activated = null;
  const host = new AgentHost({
    providerStore: {
      effectiveModel: () => ({ providerId: "arcane-spark", modelId: "arcane-spark" }),
      missingApiKeyForModel: (model) => missing
        ? { providerId: model.providerId, providerName: model.providerId, arcaneSpark: false }
        : null,
    },
    sendToRenderer: () => {},
    log: () => {},
  });
  const model = { provider: "custom", id: "custom-model", input: ["text"] };
  host.modelRuntime = { getModel: () => model };
  host.session = { model: { provider: "old", id: "old-model" }, setModel: async (next) => { activated = next; } };

  assert.deepEqual(await host.setCurrentModel("custom", "custom-model"), { ok: true, pendingKey: true });
  assert.deepEqual(host.currentModelRef(), { providerId: "custom", modelId: "custom-model" });
  assert.equal(activated, null);

  missing = false;
  assert.deepEqual(await host.setCurrentModel("custom", "custom-model"), { ok: true });
  assert.equal(activated, model);
});

test("attach keeps a session's own model by refusing the global default", () => {
  const providerStore = { effectiveModel: () => ({ providerId: "arcane-spark", modelId: "arcane-spark" }) };
  // 已有会话:JSONL 里可恢复出模型,不能再让全局默认进 options.model
  assert.equal(
    initialModelRefForAttach({ provider: "kimi", modelId: "kimi-for-coding" }, providerStore),
    null,
  );
  // 新会话/纯用户消息会话:没有可恢复模型,用全局默认兜底
  assert.deepEqual(
    initialModelRefForAttach(null, providerStore),
    { providerId: "arcane-spark", modelId: "arcane-spark" },
  );
  assert.equal(initialModelRefForAttach(null, null), null);
});

test("a fresh session starts on the model inherited from the session the user is leaving", () => {
  const providerStore = { effectiveModel: () => ({ providerId: "arcane-spark", modelId: "arcane-spark" }) };
  const inherited = { providerId: "kimi", modelId: "k3" };
  const runtime = { getModel: (providerId, modelId) => (providerId === "kimi" && modelId === "k3" ? { id: "k3" } : null) };
  // 全新会话:继承的模型还在 runtime 里就优先用它,而不是设置页的全局默认
  assert.deepEqual(initialModelRefForAttach(null, providerStore, inherited, runtime), inherited);
  // 已有会话恢复自己的模型,继承不参与
  assert.equal(initialModelRefForAttach({ provider: "deepseek", modelId: "deepseek-flash" }, providerStore, inherited, runtime), null);
  // 继承的模型已不在 runtime(provider 被删/模型下线):退回全局默认
  assert.deepEqual(
    initialModelRefForAttach(null, providerStore, { providerId: "gone", modelId: "gone-model" }, runtime),
    { providerId: "arcane-spark", modelId: "arcane-spark" },
  );
});

test("model changes during a task are deferred until the next task begins", async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const models = [];
  const host = new AgentHost({ sendToRenderer() {}, log() {} });
  host.sessionManager = { getSessionId: () => "model-test", getSessionName: () => "test" };
  host.modelRuntime = { getModel: (provider, id) => ({ provider, id, input: ["text"] }) };
  host.session = { model: { provider: "p", id: "old" }, prompt: () => gate,
    setModel: async model => { models.push(model.id); host.session.model = model; }, clearQueue() {} };
  host.submitInput("first", [], "first");
  const result = await host.setCurrentModel("p", "new");
  assert.equal(result.deferred, true);
  assert.deepEqual(models, []);
  release(); await host.tasks.run;
  assert.deepEqual(models, []);
  host.submitInput("next", [], "next");
  await host.tasks.run;
  assert.deepEqual(models, ["new"]);
  assert.equal(host.tasks.pendingModel, null);
});

test("sessionHasMessages reports whether the attached session already started", () => {
  const host = new AgentHost({ sendToRenderer: () => {}, log: () => {} });
  assert.equal(host.sessionHasMessages(), false); // 未挂载 sessionManager
  host.sessionManager = { getEntries: () => [{ type: "custom", customType: "arcane.session" }] };
  assert.equal(host.sessionHasMessages(), false); // 只有模式标记,还没对话
  host.sessionManager = { getEntries: () => [{ type: "message" }, { type: "custom" }] };
  assert.equal(host.sessionHasMessages(), true);
});

test("setCurrentModel skips a redundant model_change when the session already holds the model", async () => {
  const emitted = [];
  const setCalls = [];
  const host = new AgentHost({
    providerStore: { missingApiKeyForModel: () => null },
    sendToRenderer: (payload) => emitted.push(payload),
    log: () => {},
  });
  const model = { provider: "kimi", id: "k2", input: ["text", "image"] };
  host.modelRuntime = { getModel: () => model };
  host.session = { model: { provider: "kimi", id: "k2" }, setModel: async (next) => setCalls.push(next) };

  assert.deepEqual(await host.setCurrentModel("kimi", "k2"), { ok: true, noop: true });
  assert.deepEqual(setCalls, []); // 同模型不重复写 model_change
  assert.equal(host.modelLabel, "kimi/k2");
  assert.equal(emitted.at(-1).type, "model_info");
  assert.equal(emitted.at(-1).supportsImages, true);

  assert.deepEqual(await host.setCurrentModel("kimi", "k3"), { ok: true });
  assert.equal(setCalls.length, 1); // 换模型仍然落到 session.setModel
});

test("prep sessions select the native shell tool for each desktop platform", () => {
  assert.deepEqual(builtinToolNamesForPlatform("win32"), ["read", "powershell", "edit", "write", "grep", "find", "ls"]);
  assert.deepEqual(builtinToolNamesForPlatform("darwin"), ["read", "bash", "edit", "write", "grep", "find", "ls"]);
  assert.deepEqual(builtinToolNamesForPlatform("linux"), ["read", "bash", "edit", "write", "grep", "find", "ls"]);
});

test("Agent shell spawn pins Arcane Node ahead of Pi and system tool directories", () => {
  const context = {
    command: "node --version",
    cwd: "C:\\Prep",
    env: {
      Path: "C:\\Users\\dm\\.pi\\agent\\bin;C:\\Program Files\\nodejs;C:\\Windows\\System32",
    },
  };
  const nodeBinary = "C:\\Users\\dm\\AppData\\Local\\ArcaneDesk\\runtime\\node\\22.23.2\\win-x64\\node.exe";

  assert.equal(pinArcaneNodeForShellSpawn(context, nodeBinary, "win32"), context);
  assert.equal(context.env.ARCANE_FVTT_NODE, nodeBinary);
  assert.equal(
    context.env.Path,
    "C:\\Users\\dm\\AppData\\Local\\ArcaneDesk\\runtime\\node\\22.23.2\\win-x64;" +
      "C:\\Users\\dm\\.pi\\agent\\bin;C:\\Program Files\\nodejs;C:\\Windows\\System32",
  );
});

test("the Pi shell override receives the pinned Node environment at execution", async () => {
  const nodeBinary = "C:\\Users\\dm\\AppData\\Local\\ArcaneDesk\\runtime\\node\\22.23.2\\win-x64\\node.exe";
  let captured = null;
  const tool = arcaneShellTool("C:\\Prep", nodeBinary, "win32", {
    async exec(command, cwd, options) {
      captured = { command, cwd, env: options.env };
      return { exitCode: 0 };
    },
  });

  await tool.execute("shell-call", { command: "node --version" });
  assert.equal(captured.cwd, "C:\\Prep");
  assert.equal(captured.env.ARCANE_FVTT_NODE, nodeBinary);
  const pathKey = Object.keys(captured.env).find((key) => key.toLowerCase() === "path");
  assert.equal(captured.env[pathKey].split(";")[0], "C:\\Users\\dm\\AppData\\Local\\ArcaneDesk\\runtime\\node\\22.23.2\\win-x64");
});

test("Agent startup fails before Pi initialization when packaged Node bootstrap fails", async () => {
  const runtimeReady = Promise.reject(new Error("bundled Node checksum mismatch"));
  runtimeReady.catch(() => {});
  const host = new AgentHost({
    runtimeReady,
    sendToRenderer: () => {},
    log: () => {},
  });

  await assert.rejects(host.start(), /bundled Node checksum mismatch/);
  assert.equal(host.modelRuntime, null);
  assert.equal(host.session, null);
});

test("play activates the branch play tool set without the retired v2 names", () => {
  const { tools } = buildHarness();
  assert.deepEqual(activeToolNames("combat"), ["foundry_open", "world_status", "foundry_static_context",
    "foundry_play_context", "foundry_execute_action", "foundry_conditions_set"]);
  assert.equal([...tools.keys()].some(name => name.startsWith("combat_")), false);
  for (const name of activeToolNames("combat")) assert.ok(tools.has(name), name);
  // Pool is the superset for both modes; prep-only tools stay defined but inactive in combat.
  for (const name of ["foundry_screenshot", "foundry_actor_advance", "foundry_compendium_browse", "open_document"]) {
    assert.ok(tools.has(name), name);
  }
  assert.deepEqual(tools.get("foundry_static_context").parameters.properties, {});
});

test("prep mode exposes the Foundry panel, screenshot and page eval custom tools", () => {
  const host = new AgentHost({
    foundryRuntime: null,
    getFoundryView: () => null,
    openFoundry: async () => ({ ok: true, summary: "open" }),
    sendToRenderer: () => {},
    log: () => {},
    profile: {
      mode: "prep",
      builtinTools: true,
      customToolNames: ["foundry_open", "foundry_screenshot", "browser_evaluate"],
    },
  });
  const tools = new Map(host.buildTools().map((tool) => [tool.name, tool]));

  assert.ok(tools.has("foundry_screenshot"));
  assert.ok(activeToolNames("prep").includes("foundry_conditions_set"));
  assert.equal(activeToolNames("prep").includes("foundry_execute_action"), true);
  assert.match(tools.get("foundry_screenshot").description, /current visible viewport/);
  assert.match(tools.get("foundry_screenshot").description, /never captures the desktop/);
  assert.match(tools.get("browser_evaluate").description, /MAY read or change the current world/);
  assert.match(tools.get("browser_evaluate").promptGuidelines.join("\n"), /game\.ready && game\.user\.isGM/);
  assert.doesNotMatch(tools.get("browser_evaluate").description, /structured combat tools/);
});

test("open_document opens a markdown note in the right-side reader panel", async () => {
  const opened = [];
  const host = new AgentHost({
    foundryRuntime: null,
    getFoundryView: () => null,
    openFoundry: async () => ({ ok: true, summary: "open" }),
    openMdReader: (rawPath) => { opened.push(rawPath); return { ok: true, state: "reader", error: null }; },
    sendToRenderer: () => {},
    log: () => {},
  });
  const tool = host.buildTools().find((candidate) => candidate.name === "open_document");
  const result = await tool.execute("call-1", { path: "notes/a.md" });
  assert.deepEqual(opened, ["notes/a.md"]);
  assert.match(result.content[0].text, /right-side reader panel/);
  assert.doesNotMatch(result.content[0].text, /WARNING/);
});

test("open_document surfaces a reader error page as a warning", async () => {
  const host = new AgentHost({
    foundryRuntime: null,
    getFoundryView: () => null,
    openFoundry: async () => ({ ok: true, summary: "open" }),
    openMdReader: () => ({ ok: true, state: "reader", error: "missing" }),
    sendToRenderer: () => {},
    log: () => {},
  });
  const tool = host.buildTools().find((candidate) => candidate.name === "open_document");
  const result = await tool.execute("call-1", { path: "notes/gone.md" });
  assert.match(result.content[0].text, /WARNING: the document could not be loaded \(missing\)/);
});

test("prep screenshot returns bounded image content from the current Foundry WebContents", async () => {
  const imageBytes = Buffer.from("bounded-jpeg");
  const image = {
    isEmpty: () => false,
    getSize: () => ({ width: 800, height: 450 }),
    resize: () => {
      throw new Error("an 800px image should not be resized");
    },
    toJPEG: (quality) => {
      assert.equal(quality, 82);
      return imageBytes;
    },
  };
  let captures = 0;
  const webContents = {
    isDestroyed: () => false,
    getURL: () => "http://127.0.0.1:30000/game",
    on: () => {},
    off: () => {},
    executeJavaScript: async () => ({
      detected: true,
      url: "http://127.0.0.1:30000/game",
      path: "/game",
      ready: true,
      gm: true,
    }),
    capturePage: async () => {
      captures += 1;
      return image;
    },
  };
  const host = new AgentHost({
    getFoundryView: () => ({ webContents }),
    openFoundry: async () => ({ ok: true, summary: "open" }),
    sendToRenderer: () => {},
    log: () => {},
    profile: {
      mode: "prep",
      builtinTools: true,
      customToolNames: ["foundry_screenshot"],
    },
  });
  host.supportsImages = true;
  const tool = host.buildTools().find((candidate) => candidate.name === "foundry_screenshot");

  const result = await tool.execute("shot-1", {});

  assert.equal(captures, 1);
  assert.deepEqual(result.content.map((part) => part.type), ["text", "image"]);
  assert.equal(result.content[1].mimeType, "image/jpeg");
  assert.equal(result.content[1].data, imageBytes.toString("base64"));
  assert.deepEqual(
    { url: result.details.url, path: result.details.path, width: result.details.width, height: result.details.height },
    { url: "http://127.0.0.1:30000/game", path: "/game", width: 800, height: 450 }
  );
});

test("prep screenshot refuses capture when the selected model has no vision input", async () => {
  let captures = 0;
  const host = new AgentHost({
    getFoundryView: () => ({
      webContents: {
        isDestroyed: () => false,
        capturePage: async () => {
          captures += 1;
        },
      },
    }),
    openFoundry: async () => ({ ok: true, summary: "open" }),
    sendToRenderer: () => {},
    log: () => {},
    profile: {
      mode: "prep",
      builtinTools: true,
      customToolNames: ["foundry_screenshot"],
    },
  });
  host.supportsImages = false;
  const tool = host.buildTools().find((candidate) => candidate.name === "foundry_screenshot");

  const result = await tool.execute("shot-no-vision", {});

  assert.equal(captures, 0);
  assert.match(result.content[0].text, /does not support image input/);
});

test("tool images stay in the model transcript instead of crossing renderer IPC", () => {
  const events = [];
  const host = new AgentHost({
    sendToRenderer: (event) => events.push(event),
    log: () => {},
  });

  host.forwardEvent({
    type: "tool_execution_end",
    toolCallId: "shot-ipc",
    toolName: "foundry_screenshot",
    isError: false,
    result: {
      content: [
        { type: "text", text: "captured" },
        { type: "image", data: "large-base64-payload", mimeType: "image/jpeg" },
      ],
      details: { width: 800, height: 450 },
    },
  });

  assert.equal(events.length, 1);
  assert.deepEqual(events[0].result.content, [{ type: "text", text: "captured" }]);
  assert.deepEqual(events[0].result.details, { width: 800, height: 450 });
});

test("attack-roll guidance preserves explicit DM and per-action scope", () => {
  const { tools } = buildHarness();
  const tool = tools.get("foundry_execute_action");
  const prompt = readFileSync(new URL("../system-prompts/unified.md", import.meta.url), "utf8");
  assert.match(tool.promptGuidelines.join("\n"), /scope it per action/);
  assert.match(prompt, /input\.optional/);
  assert.match(prompt, /"normal"[^\n]*与省略等价/);
  assert.match(prompt, /actions\[i\]\.input\.attackRollMode/);
  assert.match(prompt, /作用域不清楚时先问 DM/);
});

test("structured tools resolve snapshot references and use the fixed runtime with bounded timeouts", async () => {
  const calls = [], events = [];
  const snapshot = { scope: { combatId: "c", world: { origin: "https://test", id: "w" } }, contextRef: "snapshot",
    combatants: [{ tokenUuid: "Scene.s.Token.t", actorUuid: "Actor.a", actions: [{ actionRef: "ref", id: "native-id", itemId: "item", activityId: "activity" }] }] };
  const live = { contextRef: "snapshot", turn: { tokenId: "t", actorId: "a", round: 1, index: 0 }, combatants: [] };
  const responses = { worldInfo: { world: { id: "w" } }, staticContext: snapshot, playContext: live, executeAction: { status: "completed" } };
  const { host, tools } = buildHarness({ call: async (action, args, options) => { calls.push({ action, args, options }); return responses[action]; }, sendToRenderer: e => events.push(e) });
  host.maybeRequestApproval = async () => true;
  const signal = new AbortController().signal;
  await tools.get("world_status").execute("world", {}, signal);
  await tools.get("foundry_static_context").execute("static", {}, signal);
  await tools.get("foundry_play_context").execute("turn", { view: "turn" }, signal);
  const result = await tools.get("foundry_execute_action").execute("execute", { actionRef: "ref", advance: true }, signal);
  assert.deepEqual(calls.map(value => value.action), ["worldInfo", "staticContext", "playContext", "executeAction"]);
  assert.deepEqual(calls.map(value => value.options.executionTimeoutMs), [30000, 30000, 30000, 120000]);
  assert.ok(calls.every(value => value.options.signal === signal));
  assert.equal(calls[3].args.resolvedActions[0].sourceTokenUuid, "Scene.s.Token.t");
  assert.equal(calls[3].args.resolvedActions[0].actionId, "native-id");
  assert.deepEqual(calls[3].args.turn, live.turn);
  assert.equal(result.details.status, "completed");
  assert.equal(events[0].type, "world_info");
});

test("execute-action approval denial does not dispatch the page runtime", async () => {
  const calls = [];
  const { host, tools } = buildHarness({ call: async (...args) => { calls.push(args); } });
  host.maybeRequestApproval = async () => false;
  const result = await tools.get("foundry_execute_action").execute("execute", { actionRef: "ref" });
  assert.equal(result.details.code, "DECLINED"); assert.deepEqual(calls, []);
});

test("structured tools fail closed when the page runtime is unavailable", async () => {
  const { host, tools } = buildHarness();
  host.foundryRuntime = null;
  await assert.rejects(tools.get("foundry_play_context").execute("turn", {}), /Foundry runtime unavailable/);
});

// ---- 方案 B：map_lobby_return 的宿主接线 ----

test("map_lobby_return is registered with an empty-object schema", () => {
  const { tools } = buildHarness();
  const tool = tools.get("map_lobby_return");
  assert.ok(tool, "工具池含 map_lobby_return");
  assert.equal(tool.parameters.type, "object");
  assert.deepEqual(tool.parameters.properties, {});
  assert.deepEqual(tool.parameters.required ?? [], []);
});

test("callFoundryRuntime keeps telemetry/mode scope and fails closed without a runtime", async () => {
  const calls = [];
  const { host } = buildHarness({ call: async (...args) => { calls.push(args); return { ok: true }; } });
  host.telemetry = { marker: "shared-runtime" };
  assert.deepEqual(await host.callFoundryRuntime("battleContext", { a: 1 }, { executionTimeoutMs: 1 }), { ok: true });
  assert.deepEqual(calls[0], ["battleContext", { a: 1 }, { executionTimeoutMs: 1 }]);

  host.foundryRuntime = {
    callForSession(telemetry, mode, action, args, options) {
      calls.push([telemetry, mode, action, args, options]);
      return Promise.resolve("scoped");
    },
  };
  assert.equal(await host.callFoundryRuntime("navigateToLobby", {}, { executionTimeoutMs: 15_000 }), "scoped");
  assert.deepEqual(calls[1], [host.telemetry, host.profile.mode, "navigateToLobby", {}, { executionTimeoutMs: 15_000 }]);

  host.foundryRuntime = null;
  assert.throws(() => host.callFoundryRuntime("worldInfo", {}), /Foundry page runtime is unavailable/);
});

// ---- A3：map_page_eval（mtcompat 档的兜底 eval，touched/missing 当场返回）----

function pageEvalHarness({ receipt, failure } = {}) {
  const calls = [];
  const { host, tools } = buildHarness({ call: async (action, args, options) => {
    calls.push({ action, args, options });
    if (failure) throw failure;
    return receipt;
  } });
  host.maybeRequestApproval = async () => true;
  return { host, tools, calls, tool: tools.get("map_page_eval") };
}

test("A3 注册与 schema：map_page_eval 在池里，参数 {code, requestId?}", () => {
  const { tool } = pageEvalHarness({ receipt: { status: "completed", touched: [], missing: [] } });
  assert.ok(tool, "工具池含 map_page_eval");
  assert.equal(tool.parameters.type, "object");
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ["code", "requestId"]);
  assert.deepEqual(tool.parameters.required, ["code"]);
});

test("A3 审批拦截：与 browser_evaluate 同级，拒绝后绝不派发页面", async () => {
  const { host, tool, calls } = pageEvalHarness({ receipt: { status: "completed", value: 1, touched: [], missing: [] } });
  const approvals = [];
  host.maybeRequestApproval = async (payload) => { approvals.push(payload); return false; };
  const result = await tool.execute("eval-1", { code: "return game.user.isGM;" });
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].tool, "map_page_eval");
  assert.equal(approvals[0].summary, "return game.user.isGM;");
  assert.match(result.content[0].text, /DM declined this code; do not retry it\./);
  assert.deepEqual(calls, []);
});

test("A3 大厅和登录页在审批前硬拒绝，不派发任何页面代码", async () => {
  for (const kind of ["lobby", "auth"]) {
    const { host, tool, calls } = pageEvalHarness({ receipt: { status: "completed", value: 1, touched: [], missing: [] } });
    host.lobbyClient = () => ({ classifyPanelUrl: () => ({ kind }) });
    const approvals = [];
    host.maybeRequestApproval = async payload => { approvals.push(payload); return true; };
    const result = await tool.execute("eval-1", { code: "return location.href;" });
    assert.equal(result.isError, true, kind);
    assert.match(result.content[0].text, /PROFILE_MISMATCH/, kind);
    assert.deepEqual(calls, [], kind);
    assert.equal(approvals.length, 0, kind);
  }
});

test("A3 结果呈现：completed 空增量只回 value；带注记附尾（- path [status] note / - feature ×count）", async () => {
  const empty = pageEvalHarness({ receipt: { status: "completed", value: { hp: 7 }, touched: [], missing: [] } });
  const plain = await empty.tool.execute("eval-1", { code: "return { hp: 7 };" });
  assert.equal(plain.content[0].text, JSON.stringify({ hp: 7 }, null, 2));
  assert.doesNotMatch(plain.content[0].text, /touched\/missing/);
  assert.equal(empty.calls[0].action, "pageEval");
  assert.equal(empty.calls[0].args.code, "return { hp: 7 };");
  assert.equal("requestId" in empty.calls[0].args, false);
  assert.equal(empty.calls[0].options.executionTimeoutMs, 60_000);
  assert.deepEqual(empty.calls[0].options.signal, undefined);

  const annotated = pageEvalHarness({ receipt: { status: "completed", value: { ok: true },
    touched: [{ path: "canvas.pan", status: "stub-noop", note: "视角固定无平移概念" }],
    missing: [{ feature: "MidiQOL.completeItemUse", count: 2 }] } });
  const text = (await annotated.tool.execute("eval-2", { code: "return { ok: true };", requestId: "req-1" })).content[0].text;
  assert.match(text, /^\{\n  "ok": true\n\}/);
  assert.match(text, /touched\/missing（必须读；报了踩桩就按 note 绕开重写）:/);
  assert.match(text, /- canvas\.pan \[stub-noop\] 视角固定无平移概念/);
  assert.match(text, /- MidiQOL\.completeItemUse ×2/);
  assert.equal(annotated.calls[0].args.requestId, "req-1");
  assert.equal(annotated.calls[0].args.code, "return { ok: true };");
});

test("A3 结果呈现：rejected 的 code+message 显眼，注记同样附尾；无返回值不伪造正文", async () => {
  const rejected = pageEvalHarness({ receipt: { status: "rejected", code: "CAPABILITY_UNAVAILABLE", message: "api surface registry not installed",
    touched: [{ path: "TextEditor.enrichHTML", status: "stub-fixed", note: "透传不富化" }], missing: [] } });
  const result = await rejected.tool.execute("eval-1", { code: "return __MT_AGENT_RUNTIME__('apiSurface', {});" });
  assert.match(result.content[0].text, /^REJECTED \[CAPABILITY_UNAVAILABLE\]: api surface registry not installed/);
  assert.match(result.content[0].text, /- TextEditor\.enrichHTML \[stub-fixed\] 透传不富化/);
  assert.equal(result.isError, undefined);
  assert.equal(result.details.status, "rejected");

  const empty = pageEvalHarness({ receipt: { status: "completed", touched: [], missing: [] } });
  assert.equal((await empty.tool.execute("eval-2", { code: "return undefined;" })).content[0].text,
    "completed (the code returned no value)");
});

test("A3 旧源降级：ACTION_UNKNOWN 照实呈现并指路，不抛不重试", async () => {
  const failure = Object.assign(new Error("Foundry runtime read failed: ACTION_UNKNOWN: pageEval"),
    { code: "FOUNDRY_SDK_EVALUATION_FAILED" });
  const { tool } = pageEvalHarness({ failure });
  const result = await tool.execute("eval-1", { code: "return 1;" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /ACTION_UNKNOWN/);
  assert.match(result.content[0].text, /pageEval unavailable/);
  assert.match(result.content[0].text, /v0\.5\.0/);
  assert.match(result.content[0].text, /Do not retry this call as-is\./);
  assert.equal(result.details.error, "FOUNDRY_SDK_EVALUATION_FAILED");
});

test("A3 描述：三规则调用形态在位（typed 优先 / apiSurface 直调形态 / 注记必读）", () => {
  const { tool } = pageEvalHarness({ receipt: { status: "completed", touched: [], missing: [] } });
  assert.match(tool.description, /prefer typed actions, eval is the fallback/);
  assert.match(tool.description, /__MT_AGENT_RUNTIME__\("apiSurface", \{prefix:"<domain>"\}\)/);
  assert.match(tool.description, /always read the `touched`\/`missing` annotations/);
  assert.match(tool.description, /rewrite the call per the note instead of retrying/);
  assert.match(tool.promptGuidelines.join("\n"), /__MT_AGENT_RUNTIME__\("apiSurface", \{prefix:"<domain>"\}\)/);
});

test("A3 无面板兜底：runtime 缺席时失败文本仍可读，不抛", async () => {
  const { host, tool } = pageEvalHarness({ receipt: { status: "completed", touched: [], missing: [] } });
  host.foundryRuntime = null;
  const result = await tool.execute("eval-1", { code: "return 1;" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /runtime is unavailable/);
});

test("unified preamble forces reading the matching skill before install actions", () => {
  const preamble = readFileSync(
    new URL("../system-prompts/unified.md", import.meta.url),
    "utf8"
  );
  assert.ok(preamble.includes("必须先 read 对应 skill 的 SKILL.md 全文"));
  assert.ok(preamble.includes("arcane-fvtt-setup"));
  assert.ok(preamble.includes("出错后再回头读 skill"));
});

test("both modes and locales pin ArcaneMap as the first-party VTT with the main entry", () => {
  for (const file of [
    "../system-prompts/unified.md",
    "../system-prompts/prep.md",
    "../system-prompts/combat.md",
    "../system-prompts-intl/prep.md",
    "../system-prompts-intl/combat.md",
    "../system-prompts-intl/unified.md",
  ]) {
    const prompt = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.ok(prompt.includes('foundry_open({url:"https://arcanemap.com/"})'), file);
    assert.match(prompt, /first-party VTT|第一方 VTT/, file);
  }
});

test("unified preamble prefers mermaid diagrams rendered in chat", () => {
  const preamble = readFileSync(
    new URL("../system-prompts/unified.md", import.meta.url),
    "utf8"
  );
  assert.ok(preamble.includes("```mermaid"));
  assert.ok(preamble.includes("不要生成图片文件"));
});

test("unified default profile keeps builtins, skills, fence and followUp even with legacy keys", () => {
  const defaults = new AgentHost({ log() {} });
  assert.equal(defaults.profile.mode, "prep");
  assert.equal(defaults.profile.builtinTools, true);
  assert.equal(defaults.profile.systemPrompt, "append");
  assert.equal(defaults.profile.fence, true);
  assert.equal(defaults.profile.streamingInput, "followUp");
  const legacy = new AgentHost({ log() {}, profile: { mode: "combat", builtinTools: false, systemPrompt: "combat", fence: false, streamingInput: "steer" } });
  assert.deepEqual(legacy.profile, defaults.profile);
});

test("unified prompt covers live play, world/live targets, eval fallback discipline and has no hardcoded names", () => {
  const prompt = readFileSync(new URL("../system-prompts/unified.md", import.meta.url), "utf8");
  for (const phrase of ["foundry_static_context", "foundry_play_context(view=turn)", "foundry_execute_action",
    "declaredRiders", "activeBuffRiderIds", "resolution=narrative", "partial", "indeterminate",
    "scope=actors", "scope=focus", "固定为用户提交时的选择", "game.ready && game.user.isGM"]) {
    assert.ok(prompt.includes(phrase), phrase);
  }
  assert.equal(prompt.includes("切到跑团模式"), false);
  assert.equal(prompt.includes("切跑团"), false);
  for (const name of ["阿弗林", "格蕾斯", "汉娜", "阿拉米尔"]) assert.equal(prompt.includes(name), false, name);
  assert.match(prompt, /结构化工具优先/);
  assert.match(prompt, /写前确认目标/);
  assert.match(prompt, /不要重复写入|避免重复写入/);
});

test("eval tools keep full fallback capability with prompt-only discipline and no tool-level bans", () => {
  const { host } = buildHarness();
  const tools = new Map(host.buildTools().map(tool => [tool.name, tool]));
  const evaluate = tools.get("browser_evaluate");
  const pageEval = tools.get("map_page_eval");
  assert.equal(activeToolNames("prep").includes("browser_evaluate"), true);
  assert.equal(activeToolNamesForProfile("prep", "mtcompat").includes("map_page_eval"), true);
  assert.match(evaluate.description, /fallback/i);
  assert.match(evaluate.description, /never blindly replay|do not retry blindly/i);
  assert.doesNotMatch(evaluate.description, /Do not perform live combat actions/);
  assert.match(pageEval.description, /prefer typed actions, eval is the fallback/);
  assert.match(pageEval.promptGuidelines.join("\n"), /never blind replay/i);
});

test("conditions_set description uses world-document and live target wording", () => {
  const { tools } = buildHarness();
  const description = tools.get("foundry_conditions_set").description;
  assert.match(description, /World-document targets/);
  assert.match(description, /Live targets/);
  assert.equal(description.includes("prep-only"), false);
});

test("AgentHost wires one-time late world binding and keeps credentials per session", async () => {
  const page = new EventEmitter();
  page.isDestroyed = () => false;
  page.executeJavaScript = async (code) => code.includes("canvas")
    ? { world: { origin: "https://f.test", id: "w" }, sceneUuid: "Scene.s", selectedTokenUuids: ["Scene.s.Token.Late"] }
    : { origin: "https://f.test", id: "w" };
  const calls = [], binds = [];
  const directory = mkdtempSync(path.join(scratch, "late-"));
  const host = new AgentHost({
    getFoundryView: () => ({ webContents: page }),
    operationStorageDir: directory,
    foundryRuntime: { call: async (action, args) => { calls.push({ action, args }); return { status: "completed", steps: [], verification: [], warnings: [] }; } },
    sendToRenderer() {}, log() {},
  });
  host.describeCurrent = () => ({ id: "session-late" });
  host.tasks = { bindInputWorld: async (inputId, world) => { binds.push({ inputId, world }); return { ok: true, world }; } };
  const binding = { taskId: "task", inputId: "input-late", metadata: Promise.resolve({ world: null, selectedTokenUuids: ["Scene.s.Token.Frozen"], sceneUuid: "Scene.s" }) };
  const result = await host.foundryServices().setConditions({ targets: [{ kind: "selected" }], conditions: [{ key: "prone", active: true }] }, binding, "call-1");
  assert.equal(result.status, "completed");
  assert.deepEqual(binds, [{ inputId: "input-late", world: { origin: "https://f.test", id: "w" } }]);
  assert.deepEqual(calls[0].args.world, { origin: "https://f.test", id: "w" });
  assert.deepEqual(calls[0].args.selectedTokenUuids, ["Scene.s.Token.Frozen"], "submit-time selection stays frozen");
  assert.equal(calls[0].args.mode, "combat");

  const stores = new Map();
  const foundryCredentials = { forSession: (id) => { if (!stores.has(id)) stores.set(id, new FoundryCredentialStore({ sessionId: id, browserGeneration: 7 })); return stores.get(id); } };
  const options = { foundryCredentials, getBrowserGeneration: () => 7, operationStorageDir: directory, sendToRenderer() {}, log() {} };
  const first = new AgentHost(options); first.describeCurrent = () => ({ id: "S1" });
  const rebuilt = new AgentHost(options); rebuilt.describeCurrent = () => ({ id: "S1" });
  const other = new AgentHost(options); other.describeCurrent = () => ({ id: "S2" });
  const service = first.foundryServices();
  assert.equal(service.credentialStore, stores.get("S1"));
  assert.equal(rebuilt.foundryServices().credentialStore, service.credentialStore, "same session + generation reuses the injected store");
  assert.notEqual(other.foundryServices().credentialStore, service.credentialStore, "a different session never reuses handles");
});

function browserHarness({ onExecuteJavaScript = null } = {}) {
  const views = [], runtimes = [], loads = [], actions = [];
  const responses = {
    worldInfo: { world: { id: "w" } },
    staticContext: { contextRef: "c1", combatants: [], scope: { combatId: null } },
    playContext: { contextRef: "c1", turn: null, combatants: [] },
  };
  const manager = new BrowserSessionManager({
    now: () => Date.now(),
    computeDefaultBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }),
    createView: ({ sessionId, generation, profileId, defaultBounds: bounds }) => {
      const view = {
        sessionId, generation, profileId, bounds: { ...bounds }, visible: false, destroyed: false,
        setVisible(value) { this.visible = Boolean(value); },
        setBounds(value) { this.bounds = { ...value }; },
        webContents: {
          isDestroyed: () => view.destroyed,
          isCrashed: () => false,
          executeJavaScript: async (code) => {
            const text = String(code);
            if (text.includes("hasJoinForm")) {
              return { url: "https://f.test/game", path: "/game", title: "Foundry", ready: true, gm: true, world: "w", detected: true };
            }
            if (onExecuteJavaScript) return onExecuteJavaScript(text, view);
            return { ok: true, value: 1 };
          },
          capturePage: async () => ({
            isEmpty: () => false, getSize: () => ({ width: 800, height: 450 }),
            resize() { throw new Error("no resize"); }, toJPEG: () => Buffer.from("shot"),
          }),
          on() {}, off() {}, setAudioMuted() {}, setBackgroundThrottling() {}, setIgnoreMouseEvents() {},
        },
      };
      views.push(view);
      return view;
    },
    destroyView: (view) => { view.destroyed = true; },
    createRuntime: ({ sessionId, generation }) => {
      const runtime = {
        sessionId, generation, invalidated: false,
        invalidate() { this.invalidated = true; },
        async callForSession(_telemetry, _mode, action, args) {
          actions.push({ sessionId, generation, action, args });
          const response = responses[action];
          return typeof response === "function" ? response(args, sessionId) : response;
        },
        async call(action, args) { return this.callForSession(null, null, action, args); },
      };
      runtimes.push(runtime);
      return runtime;
    },
    loadPage: async (input) => {
      loads.push(input);
      return { ok: true, summary: `loaded ${input.url}`, page: { url: input.url, path: "/game", ready: true, gm: true, world: "w" } };
    },
    createLobbyClient: ({ sessionId, generation }) => ({
      sessionId, generation,
      classifyPanelUrl: () => ({ kind: "play", url: "https://f.test/game", path: "/game", campaignId: "c" }),
      call: async () => ({ ok: true }),
      dispose() {},
    }),
    shouldReusePage: () => false,
    resolveProfile: () => ({ id: "foundry" }),
  });
  return { manager, views, runtimes, loads, actions, responses };
}

test("BrowserSessionManager isolates two hosts per session and never falls back to global legacy getters", async () => {
  const h = browserHarness();
  const cwd = mkdtempSync(path.join(scratch, "browser-iso-"));
  let legacyOpen = 0, legacyView = 0, legacyRuntime = 0;
  const makeHost = (id) => {
    const host = new AgentHost({
      browserSessions: h.manager,
      getFoundryView: () => { legacyView += 1; return null; },
      openFoundry: async () => { legacyOpen += 1; return { ok: true, summary: "legacy open" }; },
      showFoundryPanel: async () => {
        h.manager.setPanelOpen(id, true);
        h.manager.setFoundryVisible(id, true);
        return { ok: true };
      },
      foundryRuntime: { call: () => { legacyRuntime += 1; throw new Error("legacy runtime"); } },
      profile: { getCwd: () => cwd }, sendToRenderer() {}, log() {},
    });
    host.describeCurrent = () => ({ id });
    return host;
  };
  const a = makeHost("A"), b = makeHost("B");
  const openA = await a.buildTools().find(tool => tool.name === "foundry_open").execute("a1", { url: "https://f.test/game" });
  const openB = await b.buildTools().find(tool => tool.name === "foundry_open").execute("b1", { url: "https://f.test/game" });
  assert.equal(openA.details.sessionId, "A");
  assert.equal(openA.details.hidden, true);
  assert.equal(openB.details.sessionId, "B");
  assert.equal(openB.details.hidden, true);
  assert.equal(h.manager.projectedSessionId, null, "background foundry_open must not project");
  assert.equal(legacyOpen, 0);
  assert.equal(legacyView, 0);
  assert.deepEqual(h.loads.map(load => load.sessionId), ["A", "B"]);
  h.manager.setProjected("A");
  const openA2 = await a.buildTools().find(tool => tool.name === "foundry_open").execute("a2", { url: "https://f.test/game" });
  const openB2 = await b.buildTools().find(tool => tool.name === "foundry_open").execute("b2", { url: "https://f.test/game" });
  assert.equal(openA2.details.hidden, false);
  assert.equal(openB2.details.hidden, true);
  assert.equal(h.manager.projectedSessionId, "A");
  assert.equal(h.manager.panelState("A").panelOpen, true, "foreground agent open also opens the visible panel");
  assert.equal(h.manager.panelState("B").panelOpen, false, "background agent open stays hidden");
  assert.equal(h.manager.getViewForSession("A").visible, true);
  assert.equal(h.loads.length, 4, "each explicit open navigates exactly once");
  assert.equal(legacyOpen, 0, "foreground projection never uses the global legacy fallback");
  h.responses.worldInfo = (_args, sessionId) => ({ world: { id: `world-${sessionId}` } });
  const wa = await a.callFoundryRuntime("worldInfo", {}, {});
  const wb = await b.callFoundryRuntime("worldInfo", {}, {});
  assert.equal(wa.world.id, "world-A");
  assert.equal(wb.world.id, "world-B");
  assert.equal(legacyRuntime, 0);
  assert.equal(a.getFoundryView().sessionId, "A");
  assert.equal(b.getFoundryView().sessionId, "B");
  assert.equal(legacyView, 0);
  assert.equal(h.manager.contexts.get("A").generation, a.currentBrowserBinding().generation);
});

test("foundry_open stays hidden when the active chat changes during page loading", async () => {
  const h = browserHarness();
  const cwd = mkdtempSync(path.join(scratch, "browser-open-switch-"));
  let projections = 0;
  const host = new AgentHost({
    browserSessions: h.manager,
    showFoundryPanel: async () => { projections += 1; return { ok: true }; },
    profile: { getCwd: () => cwd }, sendToRenderer() {}, log() {},
  });
  host.describeCurrent = () => ({ id: "A" });
  h.manager.setProjected("A");
  const loadPage = h.manager.hooks.loadPage;
  h.manager.hooks.loadPage = async input => {
    const result = await loadPage(input);
    h.manager.setProjected("B");
    return result;
  };
  const result = await host.buildTools().find(tool => tool.name === "foundry_open").execute("switch-during-open", { url: "https://a.example/game" });
  assert.equal(result.details.hidden, true);
  assert.equal(projections, 0, "a late open must not steal the newly selected chat's projection");
  assert.equal(h.manager.panelState("A").panelOpen, false);
  assert.equal(h.manager.getViewForSession("A").visible, false);
  assert.equal(h.loads.length, 1);
});

test("background open_document stores a full reader snapshot without creating a view; foreground uses the reader", async () => {
  const h = browserHarness();
  const cwd = mkdtempSync(path.join(scratch, "reader-bg-"));
  writeFileSync(path.join(cwd, "note.md"), "# Hello\nbody");
  const calls = [];
  const makeHost = (id) => {
    const host = new AgentHost({
      browserSessions: h.manager,
      openMdReader: (rawPath) => { calls.push({ id, rawPath }); return { ok: true, state: "reader", error: null }; },
      profile: { getCwd: () => cwd }, sendToRenderer() {}, log() {},
    });
    host.describeCurrent = () => ({ id });
    return host;
  };
  h.manager.setProjected("OTHER");
  const readerOnly = makeHost("R");
  const result = await readerOnly.buildTools().find(tool => tool.name === "open_document").execute("d1", { path: "note.md" });
  assert.equal(result.details.hidden, true);
  assert.equal(calls.length, 0, "background document tool must not call the foreground reader");
  assert.equal(h.manager.contexts.has("R"), false, "reader-only chat must not create a browser view");
  const state = h.manager.panelState("R");
  assert.equal(state.panelOpen, true);
  assert.equal(state.preferredSurface, "reader");
  assert.equal(state.readerSnapshot.rawPath, "note.md");
  assert.match(state.readerSnapshot.payload.text, /# Hello/);
  assert.ok(state.readerSnapshot.absolute);
  h.manager.setProjected("R");
  const foreground = await readerOnly.buildTools().find(tool => tool.name === "open_document").execute("d2", { path: "note.md" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].rawPath, "note.md");
  assert.equal(foreground.details.hidden, false);
});

test("browser tools acquire tool/screenshot leases and release them even when the call fails", async () => {
  const h = browserHarness();
  const cwd = mkdtempSync(path.join(scratch, "lease-"));
  const leases = [];
  const originalAcquire = h.manager.acquire.bind(h.manager);
  h.manager.acquire = (sessionId, kind, signal) => {
    const lease = originalAcquire(sessionId, kind, signal);
    const record = { sessionId, kind, released: false };
    if (lease) {
      const release = lease.release.bind(lease);
      lease.release = (reason) => { record.released = true; return release(reason); };
    }
    leases.push(record);
    return lease;
  };
  const host = new AgentHost({ browserSessions: h.manager, operationStorageDir: mkdtempSync(path.join(scratch, "lease-ops-")),
    profile: { getCwd: () => cwd }, sendToRenderer() {}, log() {} });
  host.describeCurrent = () => ({ id: "L" });
  host.supportsImages = true;
  await h.manager.ensure("L");
  h.manager.setProjected("L");
  const screenshot = await host.buildTools().find(tool => tool.name === "foundry_screenshot").execute("s1", {});
  assert.equal(screenshot.content.some(part => part.type === "image"), true);
  assert.deepEqual(leases.at(-1), { sessionId: "L", kind: "screenshot", released: true });
  await host.buildTools().find(tool => tool.name === "browser_evaluate").execute("e1", { code: "return 1" });
  assert.deepEqual(leases.at(-1), { sessionId: "L", kind: "tool", released: true });
  await host.buildTools().find(tool => tool.name === "world_status").execute("w1", {});
  assert.deepEqual(leases.at(-1), { sessionId: "L", kind: "tool", released: true });
  await host.buildTools().find(tool => tool.name === "foundry_static_context").execute("st1", {});
  assert.deepEqual(leases.at(-1), { sessionId: "L", kind: "tool", released: true });
  const view = h.manager.contexts.get("L").view;
  view.webContents.executeJavaScript = async () => { throw new Error("evaluate failed"); };
  await assert.rejects(host.buildTools().find(tool => tool.name === "browser_evaluate").execute("e2", { code: "boom" }));
  assert.deepEqual(leases.at(-1), { sessionId: "L", kind: "tool", released: true });
});

test("a page generation change during a tool call fails closed without dispatching page work", async () => {
  const h = browserHarness();
  const cwd = mkdtempSync(path.join(scratch, "stale-gen-"));
  const host = new AgentHost({ browserSessions: h.manager, profile: { getCwd: () => cwd }, sendToRenderer() {}, log() {} });
  host.describeCurrent = () => ({ id: "G" });
  await h.manager.ensure("G");
  const oldGeneration = h.manager.currentGeneration("G");
  let evals = 0;
  h.views[0].webContents.executeJavaScript = async () => { evals += 1; return 1; };
  host.maybeRequestApproval = async () => {
    await h.manager.destroy("G");
    await h.manager.ensure("G");
    return true;
  };
  await assert.rejects(
    host.buildTools().find(tool => tool.name === "browser_evaluate").execute("g1", { code: "return 1" }),
    error => error.code === "STALE_GENERATION",
  );
  assert.notEqual(h.manager.currentGeneration("G"), oldGeneration);
  assert.equal(evals, 0, "stale binding must not evaluate the old page");
  // Typed service withPage fails closed through binding.ensure too.
  const staleBinding = h.manager.forSession("G");
  const staleGeneration = staleBinding.generation;
  await h.manager.destroy("G");
  await h.manager.ensure("G");
  assert.notEqual(h.manager.currentGeneration("G"), staleGeneration);
  assert.equal(staleBinding.stale, true);
  assert.equal(staleBinding.getMyView(), null);
  assert.equal(staleBinding.getMyRuntime(), null);
  assert.equal(staleBinding.credentials(), null);
  const staleHost = new AgentHost({ browserSessions: h.manager, profile: { getCwd: () => cwd }, sendToRenderer() {}, log() {} });
  staleHost.describeCurrent = () => ({ id: "G" });
  staleHost._foundryServices = new (await import("../src/main/foundry-services.js")).FoundryServices({
    sessionId: "G", directory: mkdtempSync(path.join(scratch, "stale-dir-")), mode: "prep",
    credentialStore: new (await import("../src/main/foundry-services.js")).BrowserBindingCredentialStore({ sessionId: "G", getBinding: () => staleBinding }),
    getBrowserGeneration: () => staleBinding.generation,
    withPage: (signal, operation) => staleHost.withBrowserLease("tool", signal, operation, { ensure: true, binding: staleBinding }),
    call: () => { throw new Error("must not dispatch"); },
  });
  await assert.rejects(staleHost.foundryServices().readStatic(), error => error.code === "STALE_GENERATION");
});

test("host rebuild reuses manager credentials for the same generation and clears after navigation", async () => {
  const h = browserHarness();
  const cwd = mkdtempSync(path.join(scratch, "creds-"));
  h.responses.actorRead = { actorUuid: "Actor.a", readState: { actorUuid: "Actor.a", fields: { name: "Guard" } } };
  h.responses.actorEdit = { status: "completed", steps: [], verification: [], warnings: [] };
  await h.manager.ensure("C");
  const makeHost = () => {
    const host = new AgentHost({ browserSessions: h.manager, operationStorageDir: mkdtempSync(path.join(scratch, "creds-ops-")),
      profile: { getCwd: () => cwd }, sendToRenderer() {}, log() {} });
    host.describeCurrent = () => ({ id: "C" });
    return host;
  };
  const first = makeHost();
  const firstService = first.foundryServices();
  await firstService.readStatic();
  const read = await firstService.actorRead({ actorUuid: "Actor.a" });
  assert.ok(read.readRef);
  const second = makeHost();
  const secondService = second.foundryServices();
  const play = await secondService.readPlay({});
  assert.equal(play.staticContextValid, true, "static snapshot is reused across host rebuild for the same generation");
  const binding = { taskId: "task", metadata: Promise.resolve({ world: { origin: "https://f.test", id: "w" } }) };
  const write = await secondService.writeActor("actorEdit", { actorUuid: "Actor.a", readRef: read.readRef, changes: { name: "New" } }, binding, "edit");
  assert.equal(write.status, "completed", "readRef survives host rebuild on the same generation");
  await h.manager.destroy("C");
  await h.manager.ensure("C");
  const third = makeHost();
  const thirdService = third.foundryServices();
  const after = await thirdService.writeActor("actorEdit", { actorUuid: "Actor.a", readRef: read.readRef, changes: { name: "Old" } }, binding, "edit-2");
  assert.equal(after.code, "READ_REF_INVALID", "new generation clears stored readRefs");
  assert.equal((await thirdService.readPlay({})).staticContextValid, false);
});

test("AgentHost unified sessions list/open/attach/delete/fork historical combat sessions", { timeout: 120_000 }, async () => {
  const root = mkdtempSync(path.join(scratch, "unified-history-"));
  const agentDir = path.join(root, "agent");
  const cwd = path.join(root, "project");
  mkdirSync(cwd, { recursive: true });
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    const combatDir = sessionDirForMode(agentDir, "combat");
    const prepDir = sessionDirForMode(agentDir, "prep");
    mkdirSync(combatDir, { recursive: true });
    mkdirSync(prepDir, { recursive: true });
    const writeSession = (directory, mode, text) => {
      const manager = SessionManager.create(cwd, directory);
      manager.appendCustomEntry("arcane.session", { mode, schemaVersion: 1 });
      manager.appendMessage({ role: "user", content: text, timestamp: 1 });
      manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "done" }], timestamp: 2,
        api: "openai-completions", provider: "fixture", model: "fixture", stopReason: "stop",
        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } });
      const file = manager.getSessionFile();
      writeFileSync(file, [manager.getHeader(), ...manager.getEntries()].map(entry => JSON.stringify(entry)).join("\n") + "\n");
      return { file, id: manager.getSessionId() };
    };
    const combat = writeSession(combatDir, "combat", "历史战斗");
    const prep = writeSession(prepDir, "prep", "备团笔记");
    const host = new AgentHost({ profile: { getCwd: () => cwd }, sendToRenderer() {}, log() {} });
    const owned = await host.listOwnedSessionInfos();
    assert.deepEqual(new Set(owned.map(row => row.id)), new Set([combat.id, prep.id]));
    const sessions = await host.listSessions();
    assert.deepEqual(new Set(sessions.map(row => row.id)), new Set([combat.id, prep.id]));
    for (const row of sessions) {
      assert.equal(typeof row.id, "string");
      assert.equal(typeof row.path, "string");
      assert.equal(typeof row.cwd, "string");
      assert.equal(typeof row.modified, "number");
      assert.equal(typeof row.messageCount, "number");
      assert.ok("active" in row);
    }
    const opened = host.openSessionManager(combat.file);
    assert.equal(opened.getSessionFile(), combat.file);
    assert.equal(readSessionMode(opened), "combat");
    host.fvttOpsNode = process.execPath;
    host.modelRuntime = await ModelRuntime.create({ authPath: path.join(root, "auth.json"), modelsPath: null, refreshOnCreate: false });
    host.modelRuntime.registerProvider("fixture", { api: "openai-completions", apiKey: "fixture", baseUrl: "http://127.0.0.1:1",
      models: [{ id: "fixture", name: "Fixture", reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32000, maxTokens: 1000 }] });
    await host.attach(host.openSessionManager(combat.file));
    assert.equal(host.sessionManager.getSessionFile(), combat.file);
    assert.equal(readSessionMode(host.sessionManager), "combat");
    host.detach();
    const before = readFileSync(combat.file, "utf8");
    host.sessionManager = host.openSessionManager(combat.file);
    host.tasks = null;
    host.operations = 0;
    host.navigation = undefined;
    const forked = await host.fork();
    assert.ok(forked.path.startsWith(prepDir));
    assert.equal(readFileSync(combat.file, "utf8"), before);
    const forkedManager = SessionManager.open(forked.path, prepDir);
    assert.equal(readSessionMode(forkedManager), "combat");
    assert.equal(forkedManager.getHeader().parentSession, path.resolve(combat.file));
    host.sessionManager = null;
    const externalDir = path.join(root, "external");
    mkdirSync(externalDir, { recursive: true });
    const outsideFile = path.join(externalDir, "outside.jsonl");
    writeFileSync(outsideFile, "{}\n");
    const rejected = await host.deleteSession(outsideFile);
    assert.equal(rejected.ok, false);
    assert.match(rejected.code, /OUTSIDE/);
    assert.equal(existsSync(outsideFile), true);
    assert.equal((await host.deleteSession(combat.file)).ok, true);
    assert.equal(existsSync(combat.file), false);
    assert.equal((await host.deleteSession(prep.file)).ok, true);
    assert.equal(existsSync(prep.file), false);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
  }
});


test("world_info events retain their owning session id", () => {
  const host = Object.create(AgentHost.prototype);
  const events = [];
  host.profile = { mode: "prep" };
  host.retired = false;
  host.describeCurrent = () => ({ id: "chat-A" });
  host.sendToRenderer = event => events.push(event);
  host.emit({ type: "world_info", data: { id: "world-A" } });
  assert.deepEqual(events, [{ type: "world_info", data: { id: "world-A" }, mode: "prep", sessionId: "chat-A" }]);
});
