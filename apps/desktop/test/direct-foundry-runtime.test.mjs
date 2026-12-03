import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  runtimeFunction as sdkRuntimeFunction,
  runtimeHash,
} from "@arcanedesk/foundry-sdk/runtime";
import {
  DirectFoundryRuntime,
  PageProfileRoutedRuntime,
  adoptMtcompatRuntimeFromPage,
  createMtcompatRuntimeClient,
  resolveMtAgentRuntimeSource,
} from "../src/main/direct-foundry-runtime.js";
import { DESKTOP_FOUNDRY_ACTIONS, MTCOMPAT_RUNTIME_ACTIONS } from "../src/main/foundry-tool-policy.js";
import { PAGE_PROFILES, clientPageProfile } from "../src/main/page-profiles.js";

const TEST_RUNTIME_SOURCE = `async function (action, args, options) {
  return action === "executeTurn"
    ? { status: "completed", action, args, options }
    : { action, args, options };
}`;

function readyState(overrides = {}) {
  return {
    url: "https://foundry.example/game",
    path: "/game",
    detected: true,
    ready: true,
    gm: true,
    user: "Gamemaster",
    world: "test-world",
    ...overrides,
  };
}

function fakeWebContents({ destroyed = false } = {}) {
  return {
    isDestroyed() {
      return destroyed;
    },
  };
}

function createRuntime({
  webContents = fakeWebContents(),
  getWebContents = () => webContents,
  inspectPage = async () => ({ ok: true, state: readyState() }),
  evaluate = async (_webContents, expression) => ({
    status: "completed",
    value: await Function(`"use strict"; return (${expression});`)(),
  }),
  readyPollMs = 1,
  runtimeSource = TEST_RUNTIME_SOURCE,
  allowedActions = null,
  onCallResult = null,
} = {}) {
  return new DirectFoundryRuntime({
    getWebContents,
    inspectPage,
    evaluate,
    readyPollMs,
    runtimeSource,
    ...(allowedActions ? { allowedActions } : {}),
    onCallResult,
  });
}

async function rejectsWithCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code);
    return true;
  });
}

test("queued shared Foundry calls retain their caller's telemetry scope and mode", async () => {
  const global = [], a = [], b = [];
  const runtime = createRuntime({ onCallResult: record => global.push(record) });
  await Promise.all([
    runtime.callForSession({ foundryRuntimeResult: (record, mode) => a.push({ record, mode }) }, "prep", "worldInfo", {}, {}),
    runtime.callForSession({ foundryRuntimeResult: (record, mode) => b.push({ record, mode }) }, "combat", "executeTurn", {}, {}),
    runtime.call("battleContext", {}),
  ]);
  assert.equal(a.length, 1); assert.equal(b.length, 1); assert.equal(global.length, 1);
  assert.equal(a[0].mode, "prep"); assert.equal(a[0].record.action, "worldInfo");
  assert.equal(b[0].mode, "combat"); assert.equal(b[0].record.action, "executeTurn");
  assert.equal(global[0].action, "battleContext");
});

test("fixed actions dispatch data to the trusted runtime with requireGM enabled", async () => {
  const runtime = createRuntime();

  for (const action of ["worldInfo", "battleContext", "turnContext", "executeTurn"]) {
    const result = await runtime.call(action, { marker: action }, { executionTimeoutMs: 321 });
    assert.deepEqual(result, {
      ...(action === "executeTurn" ? { status: "completed" } : {}),
      action,
      args: { marker: action },
      options: { requireGM: true, timeoutMs: 321 },
    });
  }
});

test("unsupported actions are rejected before page inspection or evaluation", async () => {
  let inspections = 0;
  let evaluations = 0;
  const runtime = createRuntime({
    inspectPage: async () => {
      inspections += 1;
      return { ok: true, state: readyState() };
    },
    evaluate: async () => {
      evaluations += 1;
      return { status: "completed", value: null };
    },
  });

  await rejectsWithCode(runtime.call("debugEval", {}), "FOUNDRY_SDK_ACTION_UNSUPPORTED");
  assert.equal(inspections, 0);
  assert.equal(evaluations, 0);
});

test("navigateToLobby is mtcompat-only and keeps SDK NAVIGATED/interruption semantics", async () => {
  const runtime = createRuntime({ allowedActions: MTCOMPAT_RUNTIME_ACTIONS });
  assert.deepEqual(
    await runtime.call("navigateToLobby", {}, { executionTimeoutMs: 321 }),
    { action: "navigateToLobby", args: {}, options: { requireGM: true, timeoutMs: 321 } },
  );

  // foundry 档白名单逐字不变：navigateToLobby 在 SDK 客户端就被拒，进不了页面。
  await rejectsWithCode(
    createRuntime({ allowedActions: DESKTOP_FOUNDRY_ACTIONS }).call("navigateToLobby", {}),
    "FOUNDRY_SDK_ACTION_UNSUPPORTED",
  );

  // 普通 tools 的导航中断语义不动：SDK 仍抛 NAVIGATED，只有 map_lobby_return 把它当预期。
  await rejectsWithCode(
    createRuntime({
      allowedActions: MTCOMPAT_RUNTIME_ACTIONS,
      evaluate: async () => ({ status: "navigated", url: "https://arcanemap.com/user-files/compat/lobby.html" }),
    }).call("navigateToLobby", {}),
    "FOUNDRY_SDK_NAVIGATED",
  );

  // navigateToLobby 与其它 typed action 共用同一串行队列。
  let active = 0;
  let maxActive = 0;
  const queued = createRuntime({
    allowedActions: MTCOMPAT_RUNTIME_ACTIONS,
    evaluate: async (_webContents, expression) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const value = await Function(`"use strict"; return (${expression});`)();
      active -= 1;
      return { status: "completed", value };
    },
  });
  const [navigated, world] = await Promise.all([
    queued.call("navigateToLobby", {}),
    queued.call("worldInfo", {}),
  ]);
  assert.equal(navigated.action, "navigateToLobby");
  assert.equal(world.action, "worldInfo");
  assert.equal(maxActive, 1);
});

test("hudRead/hudApply are mtcompat-only runtime actions sharing the typed queue and GM gate", async () => {
  const runtime = createRuntime({ allowedActions: MTCOMPAT_RUNTIME_ACTIONS });
  for (const action of ["hudRead", "hudApply"]) {
    assert.deepEqual(
      await runtime.call(action, { actorUuid: "Actor.a" }, { executionTimeoutMs: 321 }),
      { action, args: { actorUuid: "Actor.a" }, options: { requireGM: true, timeoutMs: 321 } },
    );
    // foundry 档白名单逐字不变：HUD actions 在 SDK 客户端就被拒，进不了页面。
    await rejectsWithCode(
      createRuntime({ allowedActions: DESKTOP_FOUNDRY_ACTIONS }).call(action, { actorUuid: "Actor.a" }),
      "FOUNDRY_SDK_ACTION_UNSUPPORTED",
    );
  }
  assert.equal(DESKTOP_FOUNDRY_ACTIONS.includes("hudRead"), false);
  assert.equal(DESKTOP_FOUNDRY_ACTIONS.includes("hudApply"), false);
});

test("arguments remain JSON data and U+2028/U+2029 cannot inject JavaScript", async () => {
  let capturedExpression = "";
  let evaluations = 0;
  globalThis.__arcaneRuntimeInjected = false;
  const hostile = `\"); globalThis.__arcaneRuntimeInjected = true; //\u2028next\u2029line`;
  const runtime = createRuntime({
    evaluate: async (_webContents, expression) => {
      evaluations += 1;
      capturedExpression = expression;
      return {
        status: "completed",
        value: await Function(`"use strict"; return (${expression});`)(),
      };
    },
  });

  const result = await runtime.call("turnContext", { hostile });

  assert.equal(evaluations, 1);
  assert.equal(result.args.hostile, hostile);
  assert.equal(globalThis.__arcaneRuntimeInjected, false);
  assert.equal(capturedExpression.includes("\u2028"), false);
  assert.equal(capturedExpression.includes("\u2029"), false);
  assert.equal(capturedExpression.includes("\\u2028"), true);
  assert.equal(capturedExpression.includes("\\u2029"), true);
  delete globalThis.__arcaneRuntimeInjected;
});

test("non-serializable arguments fail before evaluation", async () => {
  let evaluations = 0;
  const runtime = createRuntime({
    evaluate: async () => {
      evaluations += 1;
      return { status: "completed", value: null };
    },
  });
  const circular = {};
  circular.self = circular;

  await rejectsWithCode(
    runtime.call("battleContext", circular),
    "FOUNDRY_SDK_INVALID_ARGUMENTS"
  );
  assert.equal(evaluations, 0);
});

test("preflight rejects missing, destroyed, non-game, undetected, unready, and non-GM pages", async (t) => {
  await t.test("missing panel", async () => {
    await rejectsWithCode(
      createRuntime({ getWebContents: () => null }).call("worldInfo", {}, { readyTimeoutMs: 0 }),
      "FOUNDRY_SDK_TRANSPORT_UNAVAILABLE"
    );
  });

  await t.test("destroyed panel", async () => {
    await rejectsWithCode(
      createRuntime({ webContents: fakeWebContents({ destroyed: true }) }).call(
        "worldInfo",
        {},
        { readyTimeoutMs: 0 }
      ),
      "FOUNDRY_SDK_TRANSPORT_UNAVAILABLE"
    );
  });

  await t.test("non-game page", async () => {
    await rejectsWithCode(
      createRuntime({
        inspectPage: async () => ({ ok: true, state: readyState({ path: "/join" }) }),
      }).call("worldInfo", {}, { readyTimeoutMs: 0 }),
      "FOUNDRY_SDK_FOUNDRY_NOT_GAME"
    );
  });

  await t.test("lookalike nested game path", async () => {
    await rejectsWithCode(
      createRuntime({
        inspectPage: async () => ({ ok: true, state: readyState({ path: "/lookalike/game" }) }),
      }).call("worldInfo", {}, { readyTimeoutMs: 0 }),
      "FOUNDRY_SDK_FOUNDRY_NOT_GAME"
    );
  });

  await t.test("Foundry not detected", async () => {
    await rejectsWithCode(
      createRuntime({
        inspectPage: async () => ({
          ok: true,
          state: readyState({ detected: false, ready: false, gm: false }),
        }),
      }).call("worldInfo", {}, { readyTimeoutMs: 0 }),
      "FOUNDRY_SDK_FOUNDRY_NOT_DETECTED"
    );
  });

  await t.test("Foundry not ready", async () => {
    await rejectsWithCode(
      createRuntime({
        inspectPage: async () => ({ ok: true, state: readyState({ ready: false }) }),
      }).call("worldInfo", {}, { readyTimeoutMs: 0 }),
      "FOUNDRY_SDK_FOUNDRY_NOT_READY"
    );
  });

  await t.test("non-GM user", async () => {
    await rejectsWithCode(
      createRuntime({
        inspectPage: async () => ({ ok: true, state: readyState({ gm: false }) }),
      }).call("worldInfo", {}, { readyTimeoutMs: 0 }),
      "FOUNDRY_SDK_FOUNDRY_NOT_GM"
    );
  });
});

test("preflight polls until Foundry is detected, ready, and GM", async () => {
  let inspections = 0;
  const runtime = createRuntime({
    inspectPage: async () => {
      inspections += 1;
      if (inspections === 1) {
        return { ok: true, state: readyState({ detected: false, ready: false, gm: false }) };
      }
      if (inspections === 2) {
        return { ok: true, state: readyState({ ready: false, gm: false }) };
      }
      return { ok: true, state: readyState() };
    },
  });

  const result = await runtime.call("worldInfo", {}, { readyTimeoutMs: 100 });
  assert.equal(result.action, "worldInfo");
  assert.equal(inspections, 3);
});

test("a thrown page inspection failure becomes a coded preflight error", async () => {
  const runtime = createRuntime({
    inspectPage: async () => {
      throw new Error("execution context is unavailable");
    },
  });

  await rejectsWithCode(
    runtime.call("worldInfo", {}, { readyTimeoutMs: 0 }),
    "FOUNDRY_SDK_INSPECTION_FAILED"
  );
});

test("all fixed action calls execute serially", async () => {
  let releaseFirst;
  let firstStarted;
  const firstStartedPromise = new Promise((resolve) => {
    firstStarted = resolve;
  });
  const firstBlocker = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let active = 0;
  let maximumActive = 0;
  let calls = 0;
  const runtime = createRuntime({
    evaluate: async (_webContents, expression) => {
      calls += 1;
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      if (calls === 1) {
        firstStarted();
        await firstBlocker;
      }
      const value = await Function(`"use strict"; return (${expression});`)();
      active -= 1;
      return { status: "completed", value };
    },
  });

  const first = runtime.call("worldInfo", {});
  const second = runtime.call("turnContext", {});
  await firstStartedPromise;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  releaseFirst();

  assert.equal((await first).action, "worldInfo");
  assert.equal((await second).action, "turnContext");
  assert.equal(maximumActive, 1);
});

test("abort before dispatch never enters evaluate", async () => {
  let evaluations = 0;
  const controller = new AbortController();
  const runtime = createRuntime({
    inspectPage: async () => {
      controller.abort();
      return { ok: true, state: readyState() };
    },
    evaluate: async () => {
      evaluations += 1;
      return { status: "completed", value: null };
    },
  });

  await rejectsWithCode(
    runtime.call("executeTurn", {}, { signal: controller.signal }),
    "FOUNDRY_SDK_ABORTED"
  );
  assert.equal(evaluations, 0);
});

test("read interruptions reject with coded errors and do not become receipts", async () => {
  const cases = [
    ["navigated", { status: "navigated", url: "https://example.test/join" }, "FOUNDRY_SDK_NAVIGATED"],
    ["aborted", { status: "aborted" }, "FOUNDRY_SDK_ABORTED"],
    ["timeout", { status: "timeout", timeoutMs: 5 }, "FOUNDRY_SDK_TIMEOUT"],
    ["error", { status: "error", error: "renderer gone" }, "FOUNDRY_SDK_EVALUATION_FAILED"],
  ];

  for (const [name, outcome, code] of cases) {
    await rejectsWithCode(
      createRuntime({ evaluate: async () => outcome }).call("turnContext", {}),
      code,
      name
    );
  }
});

test("executeTurn interruptions after dispatch always return a non-retryable indeterminate receipt", async (t) => {
  const outcomes = [
    ["navigation", { status: "navigated", url: "https://example.test/game" }],
    ["abort", { status: "aborted" }],
    ["timeout", { status: "timeout", timeoutMs: 5 }],
    ["renderer error", { status: "error", error: "renderer gone" }],
  ];

  for (const [name, outcome] of outcomes) {
    await t.test(name, async () => {
      const result = await createRuntime({ evaluate: async () => outcome }).call("executeTurn", {});
      assert.equal(result.status, "indeterminate");
      assert.equal(result.retry, false);
      assert.equal(result.code, "FOUNDRY_SDK_RUNTIME_INTERRUPTED");
      assert.equal(typeof result.message, "string");
      assert.ok(result.message.length > 0);
    });
  }
});

test("a thrown evaluator error is also indeterminate only after executeTurn dispatch", async () => {
  const evaluate = async () => {
    throw new Error("execution context vanished");
  };

  const write = await createRuntime({ evaluate }).call("executeTurn", {});
  assert.equal(write.status, "indeterminate");
  assert.equal(write.retry, false);
  await rejectsWithCode(
    createRuntime({ evaluate }).call("worldInfo", {}),
    "FOUNDRY_SDK_EVALUATION_FAILED"
  );
});

test("executeTurn interruption telemetry preserves dispatched status and stable error code", async () => {
  const records = [];
  const runtime = createRuntime({
    evaluate: async () => ({ status: "timeout", timeoutMs: 5 }),
    onCallResult: (record) => records.push(record),
  });
  const receipt = await runtime.call("executeTurn", {});
  assert.equal(receipt.status, "indeterminate");
  assert.equal(receipt.runtimeStatus, "timeout");
  assert.equal(records.length, 1);
  assert.equal(records[0].phase, "dispatched");
  assert.equal(records[0].status, "timeout");
  assert.equal(records[0].receipt, "indeterminate");
  assert.equal(records[0].errorCode, "FOUNDRY_SDK_RUNTIME_INTERRUPTED");
});

test("worldInfo is cached after completion and invalidate clears it", async () => {
  const world = { world: "test-world", ready: true, gm: true };
  const runtime = createRuntime({
    evaluate: async () => ({ status: "completed", value: world }),
  });

  assert.equal(runtime.lastWorldInfo, null);
  assert.equal(await runtime.call("worldInfo", {}), world);
  assert.equal(runtime.lastWorldInfo, world);

  await runtime.call("battleContext", {});
  assert.equal(runtime.lastWorldInfo, world);
  runtime.invalidate();
  assert.equal(runtime.lastWorldInfo, null);
});

test("SDK runtime hash matches its exact contents", () => {
  assert.equal(
    runtimeHash,
    createHash("sha256").update(sdkRuntimeFunction, "utf8").digest("hex")
  );
});

// ---------- mtcompat:runtime 源加载 + 档位路由 ----------

const MT_RUNTIME_FUNCTION = `async function (action, args, options) {
  if (action === "worldInfo") {
    return { world: { id: "cos", title: "Curse of Strahd" }, runtime: { name: "mt-agent-runtime", protocolVersion: 2 } };
  }
  return { action, args, options };
}`;

function fakeReadFile(files) {
  return file => {
    if (!(file in files)) {
      const error = new Error(`ENOENT: ${file}`);
      error.code = "ENOENT";
      throw error;
    }
    return files[file];
  };
}

test("resolveMtAgentRuntimeSource prefers the user file, then the bundled default, and rejects unusable files", () => {
  const userFile = "/userData/config/mt-agent-runtime.js";
  const bundledFile = "/app/runtime/mt-agent-runtime.js";
  const logs = [];
  const load = files => resolveMtAgentRuntimeSource({
    userFile, bundledFile, readFile: fakeReadFile(files), log: message => logs.push(message),
  });

  const user = load({ [userFile]: MT_RUNTIME_FUNCTION, [bundledFile]: "// bundled\n" + MT_RUNTIME_FUNCTION });
  assert.deepEqual({ origin: user.origin, file: user.file }, { origin: "user", file: userFile });

  const bundled = load({ [bundledFile]: MT_RUNTIME_FUNCTION });
  assert.deepEqual({ origin: bundled.origin, file: bundled.file }, { origin: "bundled", file: bundledFile });

  // export default 前缀被剥掉,文件保持合法 ES module 形态。
  const exported = load({ [bundledFile]: `export default ${MT_RUNTIME_FUNCTION};\n` });
  assert.equal(exported.origin, "bundled");
  assert.ok(exported.source.startsWith("async function"));

  assert.equal(load({}), null); // 两处都没有 → null(调用侧走 TRANSPORT_UNAVAILABLE)
  assert.equal(load({ [userFile]: "   \n" }), null); // 空文件按缺失处理
  assert.equal(load({ [userFile]: "this is not a function expression" }), null); // 语法不成立
  assert.equal(load({ [userFile]: "({nope" }), null); // 不是函数表达式
  assert.ok(logs.some(message => /empty/.test(message)));
  assert.ok(logs.some(message => /not a usable function expression/.test(message)));
});

test("runtime export-prefix scanning preserves comments and avoids exponential backtracking", () => {
  const bundledFile = "/app/runtime/mt-agent-runtime.js";
  const load = files => resolveMtAgentRuntimeSource({
    userFile: "/userData/config/mt-agent-runtime.js",
    bundledFile,
    readFile: fakeReadFile(files),
    log: () => {},
  });
  const commented = load({
    [bundledFile]: ` \n// leading comment\n/* block comment */\nexport default ${MT_RUNTIME_FUNCTION};\n`,
  });
  assert.ok(commented.source.startsWith("async function"));

  const startedAt = Date.now();
  assert.equal(load({ [bundledFile]: `/*${"*//*".repeat(20_000)}` }), null);
  assert.ok(Date.now() - startedAt < 1_000, "hostile comment prefixes must not stall runtime-source loading");
});

test("PageProfileRoutedRuntime routes by the active page profile and keeps telemetry scope", async () => {
  const routed = [];
  const foundry = createRuntime({
    onCallResult: record => routed.push({ profile: "foundry", record }),
    evaluate: async () => ({ status: "completed", value: { action: "foundry-value" } }),
  });
  const mtcompat = new DirectFoundryRuntime({
    readyPollMs: 1,
    runtimeSource: MT_RUNTIME_FUNCTION,
    pageProfile: clientPageProfile(PAGE_PROFILES.mtcompat),
    getWebContents: () => fakeWebContents(),
    inspectPage: async () => ({
      ok: true,
      state: {
        url: "https://mt.example.test/user-files/compat/play.html",
        path: "/user-files/compat/play.html",
        profile: "mtcompat",
        detected: true, ready: true, gm: false, user: "gm", world: "cos", hasGame: true, hasMtAgentRuntime: true,
      },
    }),
    evaluate: async () => ({
      status: "completed",
      value: { action: "mtcompat-value", world: { id: "cos" }, runtime: { name: "mt-agent-runtime", protocolVersion: 2 } },
    }),
    onCallResult: record => routed.push({ profile: "mtcompat", record }),
  });
  let activeProfileId = "foundry";
  const runtime = new PageProfileRoutedRuntime({ foundry, mtcompat, getActiveProfileId: () => activeProfileId });

  assert.equal((await runtime.call("battleContext", {})).action, "foundry-value");
  activeProfileId = "mtcompat";
  assert.equal((await runtime.call("battleContext", {})).action, "mtcompat-value");

  // callForSession 保留调用方遥测上下文(两个实例各自持有 AsyncLocalStorage;
  // 带 telemetry 的调用走会话遥测,不再进全局 onCallResult)。
  const scoped = [];
  await runtime.callForSession(
    { foundryRuntimeResult: (record, mode) => scoped.push({ record, mode }) },
    "prep",
    "worldInfo",
    {},
  );
  assert.equal(scoped.length, 1);
  assert.equal(scoped[0].mode, "prep");
  assert.equal(scoped[0].record.action, "worldInfo");
  assert.deepEqual(routed.map(entry => entry.profile), ["foundry", "mtcompat"]);

  // worldInfo 缓存跟随活动档位;invalidate 清两档。
  assert.equal(runtime.lastWorldInfo.world.id, "cos");
  activeProfileId = "foundry";
  assert.equal(runtime.lastWorldInfo, null);
  runtime.invalidate();
});

test("PageProfileRoutedRuntime fails mtcompat calls with a clear coded error when no runtime source is installed", async () => {
  const foundry = createRuntime({
    evaluate: async () => ({ status: "completed", value: { action: "foundry-value" } }),
  });
  const runtime = new PageProfileRoutedRuntime({
    foundry,
    mtcompat: null,
    getActiveProfileId: () => "mtcompat",
    mtUnavailableMessage: "mt-agent-runtime.js is not installed",
  });
  await assert.rejects(runtime.call("worldInfo", {}), error => {
    assert.equal(error.code, "FOUNDRY_SDK_TRANSPORT_UNAVAILABLE");
    assert.match(error.message, /mt-agent-runtime\.js is not installed/);
    return true;
  });
  await assert.rejects(
    runtime.callForSession(null, "combat", "worldInfo", {}),
    error => error.code === "FOUNDRY_SDK_TRANSPORT_UNAVAILABLE",
  );
  // Foundry 档不受影响。
  const intact = new PageProfileRoutedRuntime({ foundry, mtcompat: null, getActiveProfileId: () => "foundry" });
  assert.equal((await intact.call("battleContext", {})).action, "foundry-value");
  assert.equal(intact.lastWorldInfo, null);
  intact.invalidate();
});

test("PageProfileRoutedRuntime logs the worldInfo runtime handshake once per signature", async () => {
  const logs = [];
  const foundry = createRuntime();
  const mtcompat = new DirectFoundryRuntime({
    readyPollMs: 1,
    runtimeSource: MT_RUNTIME_FUNCTION,
    pageProfile: clientPageProfile(PAGE_PROFILES.mtcompat),
    getWebContents: () => fakeWebContents(),
    inspectPage: async () => ({
      ok: true,
      state: { path: "/user-files/compat/play.html", profile: "mtcompat", detected: true, ready: true, gm: false, user: "gm", world: "cos", hasGame: true, hasMtAgentRuntime: true },
    }),
    evaluate: async () => ({
      status: "completed",
      value: { world: { id: "cos" }, runtime: { name: "mt-agent-runtime", protocolVersion: 2 } },
    }),
  });
  const runtime = new PageProfileRoutedRuntime({
    foundry, mtcompat, getActiveProfileId: () => "mtcompat", log: message => logs.push(message),
  });
  await runtime.call("worldInfo", {});
  await runtime.call("worldInfo", {});
  await runtime.call("battleContext", {});
  assert.deepEqual(logs, ["[foundry-runtime] page runtime handshake: mt-agent-runtime@2"]);
});

test("mtcompat preflight accepts a bootstrapped play.html without the GM flag", async () => {
  const runtime = new DirectFoundryRuntime({
    readyPollMs: 1,
    runtimeSource: MT_RUNTIME_FUNCTION,
    getWebContents: () => fakeWebContents(),
    pageProfile: clientPageProfile(PAGE_PROFILES.mtcompat),
    inspectPage: async () => ({
      ok: true,
      state: {
        url: "https://mt.example.test/user-files/compat/play.html",
        path: "/user-files/compat/play.html",
        profile: "mtcompat",
        detected: true, ready: true, gm: false, user: "gm", world: "cos", hasGame: true, hasMtAgentRuntime: true,
      },
    }),
    evaluate: async (_webContents, expression) => ({
      status: "completed",
      value: await Function(`"use strict"; return (${expression});`)(),
    }),
  });
  const result = await runtime.call("worldInfo", {});
  assert.equal(result.runtime.protocolVersion, 2);
});

test("mtcompat preflight rejects off-path pages before evaluation", async () => {
  let evaluations = 0;
  const runtime = new DirectFoundryRuntime({
    readyPollMs: 1,
    runtimeSource: MT_RUNTIME_FUNCTION,
    getWebContents: () => fakeWebContents(),
    pageProfile: clientPageProfile(PAGE_PROFILES.mtcompat),
    inspectPage: async () => ({
      ok: true,
      state: { url: "https://mt.example.test/auth/login", path: "/auth/login", detected: false, hasGame: false },
    }),
    evaluate: async () => {
      evaluations += 1;
      return { status: "completed", value: null };
    },
  });
  await assert.rejects(runtime.call("worldInfo", {}, { readyTimeoutMs: 0 }), error => {
    assert.equal(error.code, "FOUNDRY_SDK_FOUNDRY_NOT_GAME");
    assert.equal(error.details.profile, "mtcompat");
    return true;
  });
  assert.equal(evaluations, 0);
});

// ---------- A1:runtime 源页面优先(页面真源采用) ----------

const PAGE_RUNTIME_FUNCTION = `// mt-agent-runtime v9.9.9
(async function (action, args, options) {
  return { action, args, options, runtime: { name: "mt-agent-runtime", protocolVersion: 9 } };
})`;

function createMtcompatRuntime({ runtimeSource = MT_RUNTIME_FUNCTION } = {}) {
  return new DirectFoundryRuntime({
    readyPollMs: 1,
    runtimeSource,
    pageProfile: clientPageProfile(PAGE_PROFILES.mtcompat),
    getWebContents: () => fakeWebContents(),
    inspectPage: async () => ({
      ok: true,
      state: {
        url: "https://mt.example.test/user-files/compat/play.html",
        path: "/user-files/compat/play.html",
        profile: "mtcompat",
        detected: true, ready: true, gm: false, user: "gm", world: "cos", hasGame: true, hasMtAgentRuntime: true,
      },
    }),
    evaluate: async (_webContents, expression) => ({
      status: "completed",
      value: await Function(`"use strict"; return (${expression});`)(),
    }),
  });
}

test("adoptMtcompatRuntimeFromPage rebuilds the mtcompat client from the page source", async () => {
  const routed = new PageProfileRoutedRuntime({
    foundry: createRuntime(),
    mtcompat: createMtcompatRuntime(),
    getActiveProfileId: () => "mtcompat",
  });
  // 采用前:走打包拷贝的源(v2 桩)。
  assert.equal((await routed.call("worldInfo", {})).runtime.protocolVersion, 2);

  const logs = [];
  const outcome = await adoptMtcompatRuntimeFromPage({
    routed,
    currentSource: MT_RUNTIME_FUNCTION,
    readPageSource: async () => ({ ok: true, source: PAGE_RUNTIME_FUNCTION }),
    createRuntime: source => createMtcompatRuntime({ runtimeSource: source }),
    log: (level, message) => logs.push(`${level}: ${message}`),
  });
  assert.equal(outcome.adopted, true);
  assert.equal(outcome.reason, "adopted");
  // 页面源原样归一:首行协议注释保留(函数表达式体检通过),尾部无分号。
  assert.equal(outcome.source, PAGE_RUNTIME_FUNCTION);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^info: .*adopted the page runtime source/);

  // 换入后 typed 调用走页面真源(v2 桩不再应答)。
  const value = await routed.call("battleContext", {});
  assert.equal(value.runtime.protocolVersion, 9);
  assert.equal(value.action, "battleContext");
});

test("adoptMtcompatRuntimeFromPage delegates to the live handle when minified source needs an outer closure", async t => {
  const minifiedSource = `// mt-agent-runtime v0.9.0
(async function (action) { return f({ action, runtime: { name: "mt-agent-runtime", protocolVersion: 3 } }); })`;
  const routed = new PageProfileRoutedRuntime({
    foundry: createRuntime(),
    mtcompat: createMtcompatRuntime(),
    getActiveProfileId: () => "mtcompat",
  });
  let injectionSource = null;
  const outcome = await adoptMtcompatRuntimeFromPage({
    routed,
    readPageSource: async () => ({ ok: true, source: minifiedSource, handle: true }),
    createRuntime: source => {
      injectionSource = source;
      return createMtcompatRuntime({ runtimeSource: source });
    },
    log: () => {},
  });
  assert.equal(outcome.adopted, true);
  assert.equal(outcome.source, minifiedSource);
  assert.match(injectionSource, /globalThis\.__MT_AGENT_RUNTIME__/);
  assert.doesNotMatch(injectionSource, /return f\(/);

  globalThis.__MT_AGENT_RUNTIME__ = async action => ({ action, runtime: { name: "mt-agent-runtime", protocolVersion: 3 } });
  t.after(() => { delete globalThis.__MT_AGENT_RUNTIME__; });
  const value = await routed.call("worldInfo", {});
  assert.equal(value.action, "worldInfo");
  assert.equal(value.runtime.protocolVersion, 3);
});

test("adoptMtcompatRuntimeFromPage can install the runtime when no file source was delivered", async () => {
  const routed = new PageProfileRoutedRuntime({
    foundry: createRuntime(),
    mtcompat: null,
    getActiveProfileId: () => "mtcompat",
    mtUnavailableMessage: "not installed",
  });
  await assert.rejects(routed.call("worldInfo", {}), error => error.code === "FOUNDRY_SDK_TRANSPORT_UNAVAILABLE");

  const outcome = await adoptMtcompatRuntimeFromPage({
    routed,
    readPageSource: async () => ({ ok: true, source: PAGE_RUNTIME_FUNCTION }),
    createRuntime: source => createMtcompatRuntime({ runtimeSource: source }),
    log: () => {},
  });
  assert.equal(outcome.adopted, true);
  assert.equal((await routed.call("battleContext", {})).runtime.protocolVersion, 9);
});

test("page runtime adoption keeps the installed runtime on every failure path", async () => {
  const routed = new PageProfileRoutedRuntime({
    foundry: createRuntime(),
    mtcompat: createMtcompatRuntime(),
    getActiveProfileId: () => "mtcompat",
  });
  const logs = [];
  const adopt = (readPageSource, createRuntime = source => createMtcompatRuntime({ runtimeSource: source })) =>
    adoptMtcompatRuntimeFromPage({
      routed,
      currentSource: MT_RUNTIME_FUNCTION,
      readPageSource,
      createRuntime,
      log: (level, message) => logs.push(`${level}: ${message}`),
    });

  // 源缺席:正常路径,静默保持现状(不落日志、不重建)。
  assert.deepEqual(await adopt(async () => ({ ok: false, reason: "absent" })), { adopted: false, reason: "absent" });
  assert.deepEqual(logs, []);
  // 页面不可读(navigated/timeout/读取抛错):警告 + 保持现状。
  assert.deepEqual(await adopt(async () => ({ ok: false, reason: "timeout" })), { adopted: false, reason: "read-failed" });
  assert.deepEqual(await adopt(async () => { throw new Error("panel is gone"); }), { adopted: false, reason: "read-failed" });
  // 源不是可用函数表达式(垃圾串/空白):警告 + 保持现状。
  assert.deepEqual(await adopt(async () => ({ ok: true, source: "not a function expression" })), { adopted: false, reason: "invalid" });
  assert.deepEqual(await adopt(async () => ({ ok: true, source: "   " })), { adopted: false, reason: "invalid" });
  // 与当前源相同:不重建也不落日志(F5 重复巡检的常态)。
  const logsBeforeUnchanged = logs.length;
  assert.deepEqual(
    await adopt(async () => ({ ok: true, source: MT_RUNTIME_FUNCTION })),
    { adopted: false, reason: "unchanged" },
  );
  assert.equal(logs.length, logsBeforeUnchanged);
  // 重建抛错 / 工厂返回空:警告 + 保持现状。
  assert.deepEqual(
    await adopt(async () => ({ ok: true, source: PAGE_RUNTIME_FUNCTION }), () => { throw new Error("constructor exploded"); }),
    { adopted: false, reason: "rebuild-failed" },
  );
  assert.deepEqual(
    await adopt(async () => ({ ok: true, source: PAGE_RUNTIME_FUNCTION }), () => null),
    { adopted: false, reason: "rebuild-failed" },
  );
  assert.ok(logs.some(message => /^warn: .*could not be read|^warn: .*cannot read/.test(message)));
  assert.ok(logs.some(message => /^warn: .*is invalid;/.test(message)));
  assert.ok(logs.some(message => /is empty; keeping the installed runtime/.test(message)));
  assert.ok(logs.some(message => /rebuilding the mtcompat runtime from the page source failed/.test(message)));
  assert.ok(logs.some(message => /returned nothing; keeping the installed runtime/.test(message)));

  // 全程既有 client 未动:调用照常走打包拷贝的源(v2)。
  assert.equal((await routed.call("worldInfo", {})).runtime.protocolVersion, 2);
});

test("createMtcompatRuntimeClient pins the mtcompat profile and its extended action allowlist", async () => {
  const pageState = {
    url: "https://mt.example.test/user-files/compat/play.html",
    path: "/user-files/compat/play.html",
    detected: true,
    ready: true,
    gm: true,
    user: "gm",
    world: "cos",
    hasGame: true,
    hasMtAgentRuntime: true,
  };
  const contentsWith = state => ({
    isDestroyed: () => false,
    on() {},
    off() {},
    executeJavaScript: async code => (code.includes("hasMtAgentRuntime")
      ? state
      : Function(`"use strict"; return (${code});`)()),
  });
  const runtimeSource = `(async function (action) { return { action, runtime: { name: "mt-agent-runtime", protocolVersion: 3 } }; })`;
  const client = createMtcompatRuntimeClient({ runtimeSource, getWebContents: () => contentsWith(pageState) });
  for (const action of ["sceneImport", "pageEval", "navigateToLobby", "hudRead", "hudApply"]) {
    assert.equal(DESKTOP_FOUNDRY_ACTIONS.includes(action), false, `${action} stays out of the foundry allowlist`);
    const value = await client.call(action, {}, { readyTimeoutMs: 25, executionTimeoutMs: 1_000 });
    assert.equal(value.action, action);
  }

  // /game is not the mtcompat game path: preflight rejects under the mtcompat profile.
  const insideFoundryPage = createMtcompatRuntimeClient({
    runtimeSource,
    getWebContents: () => contentsWith({ ...pageState, path: "/game", url: "https://mt.example.test/game" }),
  });
  await assert.rejects(insideFoundryPage.call("worldInfo", {}, { readyTimeoutMs: 0 }), error => {
    assert.equal(error.code, "FOUNDRY_SDK_FOUNDRY_NOT_GAME");
    assert.equal(error.details.profile, "mtcompat");
    return true;
  });
});
