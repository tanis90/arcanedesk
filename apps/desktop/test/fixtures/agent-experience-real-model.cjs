// Independent real-model acceptance runner for the unified agent experience.
// Reuses the encrypted credential handoff (Local State + providers.json protected
// credential) from real-model-smoke.cjs without reading or copying plaintext secrets.
// Not part of the default test run.
const { app } = require("electron");
const {
  readFileSync, writeFileSync, mkdtempSync, mkdirSync, copyFileSync, existsSync,
  readdirSync, statSync, rmSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { pathToFileURL } = require("node:url");
const assert = require("node:assert/strict");
const mixedHelper = require("./agent-experience-mixed.cjs");

const argValue = (name) => process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const profileArg = argValue("profile");
const reportPath = argValue("report");
const modelArg = argValue("model");
const providerArg = argValue("provider");
const mixedSamplesArg = argValue("mixed-samples");
const mixedMode = process.argv.includes("--mixed") || mixedSamplesArg != null;
const mixedSamples = mixedMode ? Math.max(1, Math.min(10, Number(mixedSamplesArg ?? 1) || 1)) : 0;
const foundryUrl = argValue("foundry-url") ?? process.env.ARCANE_MIXED_FOUNDRY_URL ?? "http://localhost:30199/game";
const worldId = argValue("world") ?? "test001";
const runPrefix = argValue("run-id") ?? `AXMIX-${Date.now().toString(36).toUpperCase()}`;
const taskTimeoutMs = Number(argValue("task-timeout-ms") ?? (mixedMode ? 300000 : 240000));
assert.ok(profileArg && reportPath, "Explicit credential profile and report path required");

const sourceProfile = path.resolve(profileArg);
const scratch = mkdtempSync(path.join(tmpdir(), "arcane-agent-experience-real-model-"));
const report = {
  startedAt: new Date().toISOString(),
  mode: mixedMode ? "mixed" : "math",
  model: null,
  provider: null,
  endpoint: null,
  scope: mixedMode
    ? "Production renderer/preload/main/AgentHost/FoundryServices/Pi SDK/real provider; real test001 Foundry world, mixed long-chain writes verified from model tool calls and receipts. Encrypted profile credentials copied with matching Local State."
    : "Production renderer/preload/main/TaskCoordinator/Pi SDK/real provider; unified chat shell and streamed answer. Encrypted profile credentials copied with matching Local State.",
  checks: [],
  ...(mixedMode ? {
    mixed: {
      enabled: true,
      samplesRequested: mixedSamples,
      foundryUrl,
      worldId,
      runPrefix,
      taskTimeoutMs,
      trials: [],
      notRun: [],
    },
  } : {}),
};

function saveReport() {
  try {
    mkdirSync(path.dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  } catch { /* best effort while failing */ }
}

let configError = null;
let provider = null;
let modelId = null;
try {
  const config = JSON.parse(readFileSync(path.join(sourceProfile, "config", "providers.json"), "utf8"));
  const mixedDefaultProvider = config.providers?.some((row) => row.id === "deepseek" && row.apiKeyProtected) ? "deepseek" : "alibaba-token-plan";
  const requestedProviderId = providerArg ?? (mixedMode ? mixedDefaultProvider : "alibaba-token-plan");
  provider = config.providers?.find((row) => row.id === requestedProviderId) ?? null;
  if (!provider) throw new Error(`Provider ${requestedProviderId} is not configured in ${sourceProfile}`);
  if (!provider.apiKeyProtected) throw new Error(`Configured protected credential required for provider ${provider.id}`);
  modelId = modelArg
    ?? (config.selectedModel?.providerId === provider.id ? config.selectedModel.modelId : null)
    ?? (provider.id === "alibaba-token-plan" ? "qwen3.7-plus" : provider.models?.[0]?.id)
    ?? null;
  if (!modelId) throw new Error(`No model selected for provider ${provider.id}; pass --model=<id>`);
  mkdirSync(path.join(scratch, "config"), { recursive: true });
  copyFileSync(path.join(sourceProfile, "Local State"), path.join(scratch, "Local State"));
  writeFileSync(path.join(scratch, "config", "providers.json"), JSON.stringify({
    providers: [provider],
    selectedModel: { providerId: provider.id, modelId },
  }));
  writeFileSync(path.join(scratch, "config", "ui.json"), JSON.stringify({ mode: "prep" }));
  report.model = modelId;
  report.provider = provider.id;
  report.endpoint = provider.baseUrl;
} catch (error) {
  configError = error;
}
if (configError) {
  report.ok = false;
  report.failureCategory = "environment_failure";
  report.failure = configError.message;
  report.finishedAt = new Date().toISOString();
  saveReport();
  console.error(`FAIL agent experience real model: ${configError.message}`);
  process.exit(1);
}

function findNodeOnPath() {
  const names = process.platform === "win32" ? ["node.exe", "node.cmd", "node"] : ["node"];
  for (const dir of String(process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}
const bundledNodeManifest = path.resolve(__dirname, "../../generated/bundled-node/manifest.json");
if (!process.env.ARCANE_FVTT_NODE && !existsSync(bundledNodeManifest)) {
  const systemNode = findNodeOnPath();
  if (systemNode) process.env.ARCANE_FVTT_NODE = systemNode;
}

app.setPath("userData", scratch);
app.disableHardwareAcceleration();
for (const key of Object.keys(process.env)) {
  if (/API_KEY|TOKEN|SECRET|PASSWORD/.test(key)) delete process.env[key];
}
Object.assign(process.env, {
  PI_CODING_AGENT_DIR: path.join(scratch, "agent"),
  LOCALAPPDATA: path.join(scratch, "local"),
  APPDATA: path.join(scratch, "roaming"),
  USERPROFILE: scratch,
  ARCANE_TELEMETRY_DISABLED: "1",
  ARCANE_SKILLS_UPDATE_BASE_URL: "http://127.0.0.1:1",
});

let window;
app.on("browser-window-created", (_event, value) => {
  if (window) return;
  window = value;
  if (mixedMode) {
    value.show();
    value.webContents.setBackgroundThrottling(false);
    return;
  }
  value.hide();
  value.on("show", () => value.hide());
  value.webContents.setBackgroundThrottling(false);
});

const evaluate = (code) => window.webContents.executeJavaScript(code);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, label, timeout = 240000) {
  const deadline = Date.now() + timeout;
  let lastError = null;
  while (Date.now() < deadline) {
    try { if (await check()) return; } catch (error) { lastError = error; } /* renderer may still be loading */
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  // A long synchronous main-process block can wake the timer past deadline after the condition became true.
  try { if (await check()) return; } catch (error) { lastError = error; }
  throw new Error(`Real model acceptance timed out: ${label}${lastError ? ` (${lastError.message})` : ""}`);
}
const safeClone = (value) => {
  if (value === undefined) return undefined;
  try { return JSON.parse(JSON.stringify(value)); } catch { return String(value); }
};

async function runDefaultMath() {
  const previousSession = await evaluate("selectedSessionId");
  await evaluate('document.getElementById("session-new").click()');
  await until(async () => {
    const id = await evaluate("selectedSessionId");
    if (!id || id === previousSession) return false;
    return evaluate(`workspaceReady.has(${JSON.stringify(id)}) && !restoringView`);
  }, "new unified chat ready");
  const shell = await evaluate(`(() => ({
    modeSwitchCount: document.querySelectorAll("#mode-switch, .mode-switch, [data-mode-switch]").length,
    headerButtons: [...document.querySelectorAll(".chat-header button")].map((node) => node.textContent.trim()),
    surfaceButtons: [...document.querySelectorAll("#surface-pill button")].map((node) => node.textContent.trim()),
    petExists: Boolean(document.getElementById("pet-toggle")),
  }))()`);
  assert.equal(shell.modeSwitchCount, 0, "unified shell has no prep/combat switch");
  assert.equal(shell.petExists, true, "unified shell has the pet entry");
  assert.equal(shell.surfaceButtons.length, 2, "Foundry and reader controls exist");
  report.checks.push({ name: "unified_shell", ok: true, detail: shell });

  const host = globalThis.__arcaneHosts.prep.activeHost;
  const modelRef = host.currentModelRef();
  assert.deepEqual(modelRef, { providerId: provider.id, modelId }, "configured protected model selected for the new chat");
  const events = [];
  const originalEmit = host.emit;
  host.emit = function emitted(event) { events.push(event); return originalEmit.call(this, event); };
  const prompt = "计算 19 + 23，只回复结果数字，不要调用工具。";
  const expected = "42";
  const started = Date.now();
  try {
    await evaluate(`input.value = ${JSON.stringify(prompt)}; pendingImages = []; send.click(); void 0`);
    await until(() => host.task?.id && events.some((event) => event.type === "message_delta"), "streamed model delta");
    await until(() => host.task?.state === "completed" && !host.busy && !host.tasks.run, "task completed");
    await until(async () => evaluate(`displayedTask?.id === ${JSON.stringify(host.task.id)} && !busy`), "renderer settled");
    await until(async () => evaluate(`[...messages.querySelectorAll(".msg.assistant")].some((node) => node.textContent.includes(${JSON.stringify(expected)}))`), "expected answer visible", 10000);
    const records = readFileSync(host.describeCurrent().path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const answers = records
      .filter((row) => row.type === "message" && row.message?.role === "assistant")
      .map((row) => (row.message.content ?? []).filter((part) => part.type === "text").map((part) => part.text).join(""));
    const check = {
      name: "real_streamed_text",
      elapsedMs: Date.now() - started,
      state: host.task?.state,
      deltas: events.filter((event) => event.type === "message_delta").length,
      expectedVisible: await evaluate(`[...messages.querySelectorAll(".msg.assistant")].some((node) => node.textContent.includes(${JSON.stringify(expected)}))`),
      expectedInAnswer: answers.some((text) => text.includes(expected)),
      expectedInHistoryFile: answers.some((text) => text.includes(expected)),
    };
    report.checks.push(check);
    assert.equal(check.state, "completed", JSON.stringify(check));
    assert.ok(check.deltas > 0, `expected streamed deltas: ${JSON.stringify(check)}`);
    assert.ok(check.expectedVisible && check.expectedInAnswer && check.expectedInHistoryFile, JSON.stringify(check));
  } finally {
    host.emit = originalEmit;
  }
  report.actualModel = host.currentModelRef().modelId;
  report.actualProvider = host.currentModelRef().providerId;
  report.ok = true;
  report.finishedAt = new Date().toISOString();
  report.limitations = [
    "One sample; elapsed time is not P95 or time-to-first-token",
    "No real Foundry world interaction, OS notification click or physical desktop gesture is exercised here",
    "Runs in an isolated userData with copied encrypted credentials and matching Local State",
  ];
  saveReport();
  console.log("PASS agent experience real model: unified chat streamed a real provider answer");
  app.quit();
}

// ---------- mixed long-chain mode ----------
async function createChatWithCwd(cwd) {
  const result = await evaluate(`(async () => {
    const result = await window.arcane.newSession({ ...modeContext(), cwd: ${JSON.stringify(cwd)} });
    if (!result.ok) throw new Error(result.error ?? "newSession failed");
    await installSnapshot(result);
    return { id: result.session.id, path: result.session.path };
  })()`);
  await until(async () => evaluate(`selectedSessionId === ${JSON.stringify(result.id)} && workspaceReady.has(${JSON.stringify(result.id)}) && !restoringView`), `new chat ready for ${cwd}`, 60000);
  const host = globalThis.__arcaneHosts.prep.activeHost;
  assert.equal(host.describeCurrent().id, result.id, "new chat host is active");
  return { ...result, host };
}

async function openChatHost(host) {
  const current = host.describeCurrent();
  await evaluate(`(async () => {
    const result = await window.arcane.openSession(${JSON.stringify(current.path)}, {
      ...modeContext(),
      sessionId: ${JSON.stringify(current.id)},
      taskId: undefined,
    });
    if (!result.ok) throw new Error(result.error ?? "openSession failed");
    await installSnapshot(result);
    return result.session.id;
  })()`);
  await until(async () => evaluate(`selectedSessionId === ${JSON.stringify(current.id)} && workspaceReady.has(${JSON.stringify(current.id)}) && !restoringView`), `chat ${current.id} selected`, 60000);
}

function trialView(host, sessionId) {
  const view = host.getFoundryView?.() ?? host.browserSessions?.getViewForSession?.(sessionId) ?? null;
  if (!view || view.webContents?.isDestroyed?.()) return null;
  return view;
}

const FOUNDRY_STATE_EXPRESSION = `(() => {
  const g = globalThis.game;
  return {
    href: location.href,
    path: location.pathname,
    title: document.title,
    ready: Boolean(g?.ready),
    isGM: Boolean(g?.user?.isGM),
    userName: g?.user?.name ?? null,
    userActive: g?.user ? Boolean(g.user.active) : null,
    activeGM: Boolean(g?.users?.find?.((user) => user?.isGM && user?.active)),
    canvasReady: Boolean(globalThis.canvas?.ready),
    worldId: g?.world?.id ?? null,
    worldTitle: g?.world?.title ?? null,
    systemId: g?.system?.id ?? null,
    systemVersion: g?.system?.version ?? null,
    foundryVersion: g?.version ?? null,
    hasJoinForm: Boolean(document.querySelector('form select[name="userid"]')),
    notifications: Array.from(document.querySelectorAll("#notifications .notification, .notification.error")).map((node) => String(node.textContent ?? "").trim()).filter(Boolean).slice(0, 5),
    bodyText: (document.body?.innerText ?? "").slice(0, 400),
  };
})()`;

async function evaluateWithTimeout(contents, code, timeoutMs = 4000) {
  let timer = null;
  try {
    return await Promise.race([
      contents.executeJavaScript(code),
      new Promise((resolve) => { timer = setTimeout(() => resolve({ __timeout: true }), timeoutMs); }),
    ]);
  } catch (error) {
    return { __error: error?.message ?? String(error) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readFoundryState(contents) {
  if (!contents || contents.isDestroyed?.()) return { href: "", error: "webContents unavailable" };
  const result = await evaluateWithTimeout(contents, FOUNDRY_STATE_EXPRESSION, 4000);
  if (result && typeof result === "object" && !result.__error && !result.__timeout) return result;
  return { href: "", error: result?.__error ?? (result?.__timeout ? "page state read timed out" : "invalid page state") };
}

async function submitGmLogin(contents) {
  const result = await evaluateWithTimeout(contents, `(() => {
    const selects = Array.from(document.querySelectorAll('select[name="userid"]'));
    const select = selects.find((item) => Array.from(item.options).some((option) => /^gamemaster$/i.test(String(option.textContent ?? "").trim())));
    if (!select) {
      return { ok: false, reason: "Gamemaster option missing", options: selects.flatMap((item) => Array.from(item.options).map((option) => String(option.textContent ?? "").trim())) };
    }
    const option = Array.from(select.options).find((item) => /^gamemaster$/i.test(String(item.textContent ?? "").trim()));
    select.value = option.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    const form = select.closest("form");
    const submit = form?.querySelector('button[type="submit"], button[name="join"]');
    if (!submit) return { ok: false, reason: "join submit button missing" };
    // Normal DOM selection of Gamemaster; the password input is left untouched (empty password).
    submit.click();
    return { ok: true, optionText: String(option.textContent ?? "").trim(), disabled: Boolean(option.disabled) };
  })()`, 4000);
  if (result?.__error || result?.__timeout) return { ok: false, reason: result.__error ?? "login script timed out" };
  return result;
}

async function ensureFoundryReady(host, sessionId, logLabel, options = {}) {
  const timeoutMs = options.timeoutMs ?? 180000;
  const stage = options.onStage ?? (() => {});
  let opened = null;
  let openError = null;
  stage("open_requested", { label: logLabel, url: foundryUrl });
  try { opened = await host.openFoundry(foundryUrl); }
  catch (error) { openError = error?.message ?? String(error); }
  stage("open_returned", { label: logLabel, ok: opened?.ok ?? false, summary: opened?.summary ?? null, openError });
  let view = trialView(host, sessionId);
  if (!view) {
    await until(() => Boolean(trialView(host, sessionId)), "Foundry view exists", 60000).catch(() => {});
    view = trialView(host, sessionId);
  }
  if (!view) throw new Error(`Foundry view unavailable for ${logLabel}: ${openError ?? opened?.error ?? opened?.summary ?? "no view"}`);
  const contents = view.webContents;
  const readState = () => readFoundryState(contents);
  const deadline = Date.now() + timeoutMs;
  let loginUsed = false;
  let loginAttempts = 0;
  let loginSubmittedAt = 0;
  let lastState = null;
  let lastLogAt = 0;
  while (Date.now() < deadline) {
    const state = await readState();
    lastState = state;
    if (Date.now() - lastLogAt > 15000) {
      lastLogAt = Date.now();
      console.log(`[mixed] waiting foundry ${logLabel}: href=${state.href} ready=${state.ready} gm=${state.isGM} user=${state.userName ?? "null"} canvas=${state.canvasReady}`);
      stage("waiting", { label: logLabel, href: state.href ?? null, ready: state.ready ?? null, gm: state.isGM ?? null });
    }
    if (state.ready && state.isGM && state.worldId === worldId) {
      const ready = {
        view, contents, opened, openError, loginUsed, loginAttempts,
        url: contents.getURL(), state: { ...state, bodyText: undefined },
      };
      stage("ready", { label: logLabel, url: ready.url, loginUsed, loginAttempts });
      return ready;
    }
    if (state.hasJoinForm) {
      if (loginSubmittedAt) {
        if (Date.now() - loginSubmittedAt < 10000) { await sleep(300); continue; }
        throw new Error(`Foundry login stayed on the join form for ${logLabel}: ${JSON.stringify(state)}`);
      }
      loginAttempts += 1;
      const login = await submitGmLogin(contents);
      if (!login.ok) {
        if (/Gamemaster option missing/i.test(login.reason) && !loginSubmittedAt && loginAttempts < 3) { await sleep(500); continue; }
        throw new Error(`Foundry login DOM failed for ${logLabel}: ${login.reason} options=${JSON.stringify(login.options ?? [])}`);
      }
      loginUsed = true;
      loginSubmittedAt = Date.now();
      stage("login_submitted", { label: logLabel, optionText: login.optionText ?? null });
      await sleep(800);
      continue;
    }
    await sleep(400);
  }
  throw new Error(`Foundry world ${worldId} did not become GM-ready for ${logLabel}: ${JSON.stringify({ ...lastState, viewVisible: view.getVisible?.(), windowVisible: window?.isVisible?.() })}`);
}

async function readProtectedFixtures(view) {
  try { return await view.webContents.executeJavaScript(mixedHelper.buildProtectedFixturesExpression()); }
  catch (error) { return { error: error?.message ?? String(error) }; }
}

function listFilesRecursive(dir) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

function inspectTrialNote(trialDir, tools, runId) {
  const calls = tools
    .filter((tool) => ["write", "edit"].includes(tool.name))
    .map((tool) => {
      const rawPath = typeof tool.args?.path === "string" ? tool.args.path : null;
      const absolutePath = rawPath ? (path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(trialDir, rawPath)) : null;
      const relative = absolutePath ? path.relative(trialDir, absolutePath) : null;
      const insideCwd = Boolean(absolutePath && relative !== null && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
      let exists = false;
      let content = null;
      let sha256 = null;
      let bytes = null;
      if (insideCwd && absolutePath && existsSync(absolutePath)) {
        try {
          const buffer = readFileSync(absolutePath);
          exists = true;
          bytes = buffer.length;
          sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
          content = buffer.toString("utf8");
        } catch { exists = false; }
      }
      return {
        id: tool.id, name: tool.name, isError: Boolean(tool.isError),
        startMs: tool.startMs ?? null, rawPath, absolutePath, insideCwd, exists,
        content, sha256, bytes,
      };
    });
  const preferred = [...calls].reverse().find((call) => !call.isError && call.insideCwd && call.exists && String(call.rawPath ?? "").includes(runId) && /\.md$/i.test(call.rawPath ?? ""))
    ?? [...calls].reverse().find((call) => !call.isError && call.insideCwd && call.exists);
  return {
    cwd: trialDir,
    calls: calls.map(({ content, ...rest }) => ({ ...rest, contentBytes: content ? Buffer.byteLength(content) : 0 })),
    toolId: preferred?.id ?? null,
    toolName: preferred?.name ?? null,
    argPath: preferred?.rawPath ?? null,
    absolutePath: preferred?.absolutePath ?? null,
    insideCwd: Boolean(preferred?.insideCwd),
    exists: Boolean(preferred?.exists),
    content: preferred?.content ?? null,
    sha256: preferred?.sha256 ?? null,
    bytes: preferred?.bytes ?? null,
    files: listFilesRecursive(trialDir),
    outsideCwdWrites: calls.filter((call) => !call.insideCwd).map((call) => ({ id: call.id, name: call.name, rawPath: call.rawPath })),
  };
}

function classifyFailureCategory(categories) {
  const list = [...new Set(categories.filter(Boolean))];
  if (list.includes("environment_failure") && list.length === 1) return "environment_failure";
  if (list.includes("tool_failure")) return "tool_failure";
  if (list.includes("model_selection_failure")) return "model_selection_failure";
  if (list.includes("environment_failure")) return "environment_failure";
  return null;
}

function providerFailureText(trial) {
  const errors = [
    ...(trial.modelErrors ?? []),
    ...(trial.taskError ? [String(trial.taskError)] : []),
    ...(trial.sessionError ? [String(trial.sessionError)] : []),
  ].filter(Boolean);
  return [...new Set(errors)].join(" | ");
}

async function runMixedTrial({ sample, observer, warmup }) {
  const runId = `${runPrefix}-S${sample + 1}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
  const trialDir = path.join(scratch, "mixed-trials", runId);
  const trial = {
    sample: sample + 1,
    runId,
    cwd: trialDir,
    chatId: null,
    chatPath: null,
    startedAt: new Date().toISOString(),
    elapsedMs: null,
    taskState: null,
    taskError: null,
    sessionError: null,
    waitingUser: false,
    timedOut: false,
    stages: [],
    tools: [],
    modelErrors: [],
    usage: [],
    finalAssistantText: null,
    binding: null,
    environment: null,
    note: null,
    world: null,
    panelState: null,
    observerPanelState: null,
    managerProjectedSessionId: null,
    protectedAtStart: null,
    protectedBeforeCleanup: null,
    protectedAfterCleanup: null,
    verification: null,
    cleanup: null,
    failureCategory: null,
    failureCategories: [],
    failureDetails: [],
    failureReason: null,
    ok: false,
  };
  report.mixed.trials.push(trial);
  saveReport();
  const trialStartedEpoch = Date.now();
  const stage = (name, detail = null) => {
    const entry = { name, at: new Date().toISOString(), elapsedMs: Date.now() - trialStartedEpoch, detail: detail === null ? null : safeClone(detail) };
    trial.stages.push(entry);
    console.log(`[mixed] ${runId} stage=${name} elapsed=${entry.elapsedMs}ms${detail ? ` ${JSON.stringify(detail).slice(0, 300)}` : ""}`);
    saveReport();
  };
  let trialHost = null;
  let trialChat = null;
  let unsubscribe = null;
  let environmentError = null;
  let coordinator = null;
  let originalBindInputWorld = null;
  let originalBindMethod = null;
  let originalEmit = null;
  let sendAtEpoch = 0;
  let subscribeStart = 0;
  const lateBindCalls = [];
  const bindingEvents = [];
  const findBindingInput = (taskId) => [...(trialHost?.tasks?.inputs?.values?.() ?? [])].find((item) => item.taskId === taskId) ?? null;
  const fail = (code, message, category, stageName = "trial") => {
    trial.failureDetails.push({ code, message, category, stage: stageName });
    if (!trial.failureCategories.includes(category)) trial.failureCategories.push(category);
  };

  try {
    mkdirSync(trialDir, { recursive: true });
    stage("trial_start", { runId, trialDir });
    trialChat = await createChatWithCwd(trialDir);
    trialHost = trialChat.host;
    trial.chatId = trialChat.id;
    trial.chatPath = trialChat.path;
    assert.equal(trialHost.cwd(), trialDir, "trial chat cwd is the isolated trial directory");
    assert.equal(trialHost.profile.mode, "prep", "trial chat uses the unified profile");
    stage("chat_created", { chatId: trial.chatId, cwd: trialDir });

    trial.protectedAtStart = await readProtectedFixtures(warmup.view);
    const preWorld = await warmup.view.webContents.executeJavaScript(mixedHelper.buildWorldReadExpression({
      runId, worldId, actorUuid: null, sceneUuid: null,
    }));
    trial.environment = {
      foundryUrl,
      warmup: {
        chatId: warmup.id,
        viewUrl: warmup.foundry.url,
        loginUsed: warmup.foundry.loginUsed,
        loginAttempts: warmup.foundry.loginAttempts,
        openSummary: warmup.foundry.opened?.summary ?? null,
        openError: warmup.foundry.openError ?? null,
        worldReady: warmup.foundry.state,
      },
      viewUrl: null,
      loginUsed: false,
      loginAttempts: 0,
      openSummary: null,
      openError: null,
      pageOpenedDuringTurn: false,
      firstViewSeenMs: null,
      worldReadyMs: null,
      worldReady: null,
      preExistingRunObjects: {
        actors: preWorld.matching?.actors?.length ?? 0,
        scenes: preWorld.matching?.scenes?.length ?? 0,
        journals: preWorld.matching?.journals?.length ?? 0,
      },
    };
    if (trial.environment.preExistingRunObjects.actors + trial.environment.preExistingRunObjects.scenes + trial.environment.preExistingRunObjects.journals > 0) {
      throw new Error(`runId ${runId} already exists in the world before the trial`);
    }
    stage("preflight_world_checked", { preExisting: trial.environment.preExistingRunObjects });

    // Warmup only established the remembered GM cookie and world identity. Disconnect it so the
    // trial page is the single GM session and submitting the prompt has no ready page.
    try { await warmup.view.webContents.loadURL("about:blank"); } catch { /* best effort */ }
    warmup.disconnected = true;
    stage("warmup_disconnected");

    const session = trialHost.session;
    if (!session || typeof session.subscribe !== "function") throw new Error("AgentHost session subscription unavailable");
    coordinator = typeof trialHost.taskCoordinator === "function" ? trialHost.taskCoordinator() : trialHost.tasks;
    if (!coordinator || typeof coordinator.bindInputWorld !== "function") throw new Error("TaskCoordinator.bindInputWorld unavailable for late world binding trace");
    subscribeStart = Date.now();
    originalBindMethod = coordinator.bindInputWorld;
    originalBindInputWorld = originalBindMethod.bind(coordinator);
    coordinator.bindInputWorld = async function instrumentedBindInputWorld(inputId, world) {
      const call = { at: Date.now() - subscribeStart, epoch: Date.now(), inputId, world: safeClone(world), result: null, error: null };
      lateBindCalls.push(call);
      try {
        const result = await originalBindInputWorld(inputId, world);
        call.result = safeClone(result);
        call.elapsedMs = Date.now() - call.epoch;
        stage("late_world_bind_returned", { inputId, world: call.world, result: call.result, elapsedMs: call.elapsedMs });
        return result;
      } catch (error) {
        call.error = error?.message ?? String(error);
        call.elapsedMs = Date.now() - call.epoch;
        stage("late_world_bind_threw", { inputId, error: call.error });
        throw error;
      }
    };
    originalEmit = trialHost.emit;
    trialHost.emit = function instrumentedEmit(event) {
      if (event && event.type === "input_binding") {
        bindingEvents.push({
          at: Date.now() - subscribeStart,
          type: "input_binding",
          inputId: event.inputId ?? null,
          taskId: event.taskId ?? null,
          world: safeClone(event.world),
          selectedTokenUuids: safeClone(event.selectedTokenUuids ?? []),
        });
      }
      return originalEmit.call(this, event);
    };
    unsubscribe = session.subscribe((event) => {
      if (!event || typeof event !== "object") return;
      if (event.type === "tool_execution_start") {
        trial.tools.push({
          id: event.toolCallId ?? null,
          name: event.toolName ?? "unknown",
          args: safeClone(event.args),
          startMs: Date.now() - subscribeStart,
          endMs: null,
          ms: null,
          isError: null,
          receipt: null,
          resultText: null,
        });
        return;
      }
      if (event.type === "tool_execution_end") {
        const tool = [...trial.tools].reverse().find((item) => item.id === event.toolCallId) ?? null;
        const receipt = event.result?.details && typeof event.result.details === "object"
          ? safeClone(event.result.details)
          : null;
        const resultText = Array.isArray(event.result?.content)
          ? event.result.content.filter((part) => part?.type === "text").map((part) => part.text ?? "").join("\n").slice(0, 4000)
          : null;
        if (tool) {
          tool.endMs = Date.now() - subscribeStart;
          tool.ms = tool.startMs != null ? tool.endMs - tool.startMs : null;
          tool.isError = Boolean(event.isError);
          tool.receipt = receipt;
          tool.resultText = resultText;
        } else {
          trial.tools.push({
            id: event.toolCallId ?? null, name: event.toolName ?? "unknown", args: null,
            startMs: null, endMs: Date.now() - subscribeStart, ms: null,
            isError: Boolean(event.isError), receipt, resultText,
          });
        }
        return;
      }
      if (event.type === "message_end" && event.message?.role === "assistant") {
        const message = event.message;
        if (message.errorMessage) trial.modelErrors.push(String(message.errorMessage));
        if (message.usage) trial.usage.push(safeClone(message.usage));
        const text = Array.isArray(message.content)
          ? message.content.filter((part) => part?.type === "text").map((part) => part.text ?? "").join("")
          : "";
        if (text.trim()) trial.finalAssistantText = text.slice(-4000);
      }
    });

    const prompt = mixedHelper.buildMixedPrompt({ runId, worldId, foundryUrl });
    await openChatHost(trialHost);
    await sleep(300);
    sendAtEpoch = Date.now();
    await evaluate(`input.value = ${JSON.stringify(prompt)}; pendingImages = []; send.click(); void 0`);
    stage("prompt_submitted", { promptChars: prompt.length });
    await until(() => Boolean(trialHost.task?.id && trialHost.tasks?.inputs?.size), "mixed trial task created", 180000);
    const taskId = trialHost.task.id;
    stage("task_created", { taskId, state: trialHost.task.state });

    // Submitting with no ready Foundry page is allowed: selection must freeze empty and null
    // world; the one-time world bind is expected later from TaskCoordinator.bindInputWorld.
    let bindingInput = null;
    const captureWaitStart = Date.now();
    while (Date.now() - captureWaitStart < 30000) {
      bindingInput = findBindingInput(taskId);
      if (bindingInput?.captureSettled) break;
      await sleep(50);
    }
    if (!bindingInput?.captureSettled) {
      throw new Error(`submit-time input capture did not settle within 15s: ${JSON.stringify(bindingInput ? { state: bindingInput.state, metadata: bindingInput.metadata ?? null } : null)}`);
    }
    const initialWorld = bindingInput.world ? safeClone(bindingInput.world) : null;
    const initialMetadata = bindingInput.metadata ? safeClone(bindingInput.metadata) : null;
    trial.binding = {
      inputId: bindingInput.id ?? null,
      taskId,
      captureWaitMs: Date.now() - captureWaitStart,
      selectionFrozen: Boolean(bindingInput.selectionFrozen),
      initial: initialMetadata,
      initialWorld,
      after: null,
      afterWorld: null,
      timing: null,
      lateBindCalls,
      bindingEvents,
    };
    stage("submit_capture_recorded", { inputId: trial.binding.inputId, initial: initialMetadata, initialWorld });

    try {
      await openChatHost(observer.host);
      trial.observerSelectedBeforeCompletion = true;
      stage("observer_projected", { observerId: observer.id });
    } catch (error) {
      fail("observer_projection_failed", `could not project observer chat: ${error?.message ?? error}`, "environment_failure", "trial");
      stage("observer_projection_failed", { error: error?.message ?? String(error) });
    }

    const activeStates = new Set(["running", "queued", "waiting_user", "stopping"]);
    const deadline = sendAtEpoch + taskTimeoutMs;
    const envInitTimeoutMs = Math.min(210000, Math.max(60000, taskTimeoutMs - 60000));
    let terminal = false;
    let envInitFailure = null;
    let viewFirstSeenAt = 0;
    let loginSubmittedAt = 0;
    let loginAttempts = 0;
    let loginUsed = false;
    let pageReadyRecorded = false;
    let lastViewState = null;
    let lastProbeLogAt = 0;
    while (Date.now() < deadline) {
      const state = trialHost.task?.state;
      if (state === "waiting_user") {
        trial.waitingUser = true;
        try { await trialHost.abort(trialHost.task?.id); } catch { /* best effort */ }
        break;
      }
      const probeView = trialView(trialHost, trial.chatId);
      if (probeView && !probeView.webContents.isDestroyed?.()) {
        const pageState = await readFoundryState(probeView.webContents);
        lastViewState = pageState;
        trial.environment.viewUrl = probeView.webContents.getURL?.() ?? null;
        if (!viewFirstSeenAt) {
          viewFirstSeenAt = Date.now();
          trial.environment.firstViewSeenMs = viewFirstSeenAt - sendAtEpoch;
          trial.environment.pageOpenedDuringTurn = viewFirstSeenAt >= sendAtEpoch;
          stage("foundry_view_seen", {
            href: pageState.href ?? null, path: pageState.path ?? null, title: pageState.title ?? null,
            ready: pageState.ready ?? null, gm: pageState.isGM ?? null, hasJoinForm: pageState.hasJoinForm ?? null,
            error: pageState.error ?? null,
          });
        }
        if (!pageState.error && pageState.hasJoinForm) {
          if (loginSubmittedAt) {
            if (Date.now() - loginSubmittedAt > 15000) {
              envInitFailure = { code: "foundry_login_stuck", message: "Foundry login stayed on the join form", state: pageState };
            }
          } else if (loginAttempts < 3) {
            loginAttempts += 1;
            const login = await submitGmLogin(probeView.webContents);
            trial.environment.loginAttempts = loginAttempts;
            if (!login.ok) {
              stage("foundry_login_failed", { attempt: loginAttempts, login });
              if (loginAttempts >= 3) envInitFailure = { code: "foundry_login_unavailable", message: `GM login DOM failed: ${login.reason}`, state: pageState, login };
              await sleep(500);
            } else {
              loginSubmittedAt = Date.now();
              loginUsed = true;
              trial.environment.loginUsed = true;
              stage("foundry_login_submitted", { attempt: loginAttempts, optionText: login.optionText ?? null });
            }
          }
        }
        if (!pageState.error && pageState.ready && pageState.isGM && pageState.worldId === worldId && !pageReadyRecorded) {
          pageReadyRecorded = true;
          trial.environment.worldReady = { ...pageState, bodyText: undefined };
          trial.environment.worldReadyMs = Date.now() - sendAtEpoch;
          stage("foundry_ready", { readyAtMs: trial.environment.worldReadyMs, canvasReady: pageState.canvasReady, loginUsed, href: pageState.href });
        }
      }
      if (!pageReadyRecorded && !envInitFailure && Date.now() - sendAtEpoch > envInitTimeoutMs) {
        envInitFailure = {
          code: viewFirstSeenAt ? "foundry_init_stuck" : "foundry_open_not_started",
          message: `Foundry page did not reach GM-ready ${worldId} within ${envInitTimeoutMs}ms of submit`,
          state: lastViewState,
        };
      }
      if (envInitFailure) {
        fail(envInitFailure.code, `${envInitFailure.message}; lastViewState=${JSON.stringify(lastViewState)}; tools=${JSON.stringify(trial.tools.map((tool) => ({ name: tool.name, isError: tool.isError, status: tool.receipt?.status ?? null })))}`, "environment_failure", "environment");
        stage("environment_init_failed", { code: envInitFailure.code, lastViewState });
        try { await trialHost.abort(trialHost.task?.id); } catch { /* best effort */ }
        break;
      }
      if (state && !activeStates.has(state) && !trialHost.busy && !trialHost.tasks?.run) { terminal = true; break; }
      if (Date.now() - lastProbeLogAt > 15000) {
        lastProbeLogAt = Date.now();
        console.log(`[mixed] ${runId} waiting task=${state ?? "null"} view=${Boolean(probeView)} ready=${lastViewState?.ready ?? null} gm=${lastViewState?.isGM ?? null} tools=${trial.tools.length}`);
      }
      await sleep(400);
    }
    if (!terminal && !trial.waitingUser && !envInitFailure) {
      trial.timedOut = true;
      try { await trialHost.abort(trialHost.task?.id); } catch { /* best effort */ }
    }
    if (trial.timedOut || trial.waitingUser || envInitFailure) {
      await until(() => {
        const state = trialHost.task?.state;
        return Boolean(state && !activeStates.has(state) && !trialHost.tasks?.run && !trialHost.busy);
      }, "trial task settles after abort", 30000).catch(() => {});
    }
    trial.elapsedMs = Date.now() - sendAtEpoch;
    trial.taskState = trialHost.task?.state ?? null;
    trial.taskError = trialHost.task?.error ?? null;
    trial.sessionError = trialHost.session?.lastError ?? null;
    const afterInput = findBindingInput(taskId) ?? bindingInput;
    trial.binding.after = afterInput?.metadata ? safeClone(afterInput.metadata) : null;
    trial.binding.afterWorld = afterInput?.world ? safeClone(afterInput.world) : null;
    const initialWorldMatches = Boolean(trial.binding.initialWorld && trial.binding.initialWorld.id === worldId);
    const afterWorldMatches = Boolean(trial.binding.afterWorld && trial.binding.afterWorld.id === worldId);
    const lateBindMatched = lateBindCalls.some((call) => call.result?.ok === true && call.world?.id === worldId);
    trial.binding.timing = initialWorldMatches
      ? "submit-capture"
      : afterWorldMatches && lateBindMatched
        ? "late-first-write"
        : afterWorldMatches ? "late-unrecorded" : "missing";
    stage("task_terminal", {
      taskState: trial.taskState,
      elapsedMs: trial.elapsedMs,
      bindingTiming: trial.binding.timing,
      tools: trial.tools.map((tool) => ({ name: tool.name, ms: tool.ms, isError: tool.isError, status: tool.receipt?.status ?? null })),
    });
    saveReport();

    const chainToolCount = trial.tools.filter((tool) => tool.name.startsWith("foundry_") || tool.name === "open_document").length;
    if (trial.waitingUser) fail("model_asked_question", "model entered waiting_user instead of completing the chain", "model_selection_failure", "task");
    if (trial.timedOut) fail("trial_timeout", `trial exceeded ${taskTimeoutMs}ms; aborted without replay`, chainToolCount ? "model_selection_failure" : "environment_failure", "task");

    let view = trialView(trialHost, trial.chatId);
    if ((!view || view.webContents?.isDestroyed?.()) && !envInitFailure) {
      try {
        const repaired = await ensureFoundryReady(trialHost, trial.chatId, `${runId}-post`, { timeoutMs: 90000 });
        view = repaired.view;
        trial.environment.viewUrl = repaired.url;
        trial.environment.worldReady = trial.environment.worldReady ?? { ...repaired.state, bodyText: undefined };
        stage("post_turn_foundry_ready", { href: repaired.url, loginUsed: repaired.loginUsed });
      } catch (error) {
        stage("post_turn_foundry_failed", { error: error?.message ?? String(error) });
      }
    }
    const actorReceiptTool = trial.tools.find((tool) => tool.name === "foundry_actor_create" && !tool.isError
      && tool.receipt?.status === "completed" && String(tool.args?.name ?? "").includes(runId));
    const sceneReceiptTool = trial.tools.find((tool) => tool.name === "foundry_scene_apply" && !tool.isError
      && tool.receipt?.status === "completed" && tool.args?.operation === "create"
      && String(tool.args?.scene?.name ?? "").includes(runId));
    const actorUuid = actorReceiptTool?.receipt?.verification?.[0]?.actorUuid ?? null;
    const sceneUuid = sceneReceiptTool?.receipt?.verification?.[0]?.sceneUuid ?? null;

    trial.note = inspectTrialNote(trialDir, trial.tools, runId);
    if (view && !view.webContents.isDestroyed()) {
      if (!pageReadyRecorded && !envInitFailure) {
        await until(async () => {
          const state = await readFoundryState(view.webContents);
          return Boolean(state.ready && state.isGM && state.worldId === worldId);
        }, "trial view ready for verification", 15000).catch(() => {});
      }
      try {
        trial.world = await view.webContents.executeJavaScript(mixedHelper.buildWorldReadExpression({
          runId, worldId, actorUuid, sceneUuid,
        }));
      } catch (error) {
        fail("world_read_failed", `could not read world for verification: ${error?.message ?? error}`, "environment_failure", "verification");
      }
      trial.protectedBeforeCleanup = await readProtectedFixtures(view);
    } else {
      fail("trial_view_missing", "trial Foundry view unavailable for verification", "environment_failure", "verification");
    }

    const manager = trialHost.browserSessions ?? null;
    try {
      trial.panelState = manager?.panelState?.(trial.chatId) ? safeClone(manager.panelState(trial.chatId)) : null;
      trial.observerPanelState = manager?.panelState?.(observer.id) ? safeClone(manager.panelState(observer.id)) : null;
      trial.managerProjectedSessionId = manager?.projectedSessionId ?? null;
    } catch (error) {
      fail("panel_state_unavailable", `could not inspect panel projection state: ${error?.message ?? error}`, "environment_failure", "verification");
    }

    const analysis = mixedHelper.analyzeMixedTrial({
      trial,
      world: trial.world,
      note: trial.note,
      panel: trial.panelState,
      observerPanel: trial.observerPanelState,
      managerProjectedSessionId: trial.managerProjectedSessionId,
      binding: trial.binding,
      worldId,
      observerId: observer.id,
    });
    trial.verification = analysis;
    const providerError = providerFailureText(trial);
    const providerRootFailure = Boolean(providerError && (trial.taskState === "failed" || (chainToolCount === 0 && !analysis.ok)));
    if (providerRootFailure) {
      fail("provider_failure", providerError, "environment_failure", "model");
    } else {
      for (const failure of analysis.failures) fail(failure.name, failure.message, failure.category, "verification");
      if (providerError && trial.taskState === "failed") fail("provider_failure", providerError, "environment_failure", "model");
    }
  } catch (error) {
    environmentError = error;
    const message = error?.message ?? String(error);
    const category = environmentError?.environmentCategory ?? "environment_failure";
    fail("trial_setup_or_runtime_error", message, category, "setup");
  } finally {
    if (trialHost?.task && ["running", "queued", "waiting_user", "stopping"].includes(trialHost.task.state)) {
      try { await trialHost.abort(trialHost.task.id); } catch { /* best effort */ }
      await until(() => {
        const state = trialHost.task?.state;
        return Boolean(state && !["running", "queued", "waiting_user", "stopping"].includes(state) && !trialHost.tasks?.run);
      }, "trial task settles before cleanup", 30000).catch(() => {});
    }
    if (unsubscribe) { try { unsubscribe(); } catch { /* ignore */ } }
    if (coordinator && originalBindMethod) { try { coordinator.bindInputWorld = originalBindMethod; } catch { /* ignore */ } }
    if (trialHost && originalEmit) { try { trialHost.emit = originalEmit; } catch { /* ignore */ } }
    // Cleanup runs even after failures/timeouts; it never replays a write or touches non-runId objects.
    const view = trialHost ? trialView(trialHost, trial.chatId) : null;
    const operationRefs = trial.tools.map((tool) => tool.receipt?.operationRef).filter(Boolean);
    const cleanup = {
      attempted: Boolean(view && !view.webContents.isDestroyed()),
      skippedReason: null,
      world: null,
      files: { trialDir, removedFiles: [], removedDirectory: false },
      protectedPreserved: null,
      violations: [],
    };
    if (!cleanup.attempted) cleanup.skippedReason = "no trial Foundry view available";
    else {
      try {
        trial.protectedBeforeCleanup = trial.protectedBeforeCleanup ?? await readProtectedFixtures(view);
        cleanup.world = await view.webContents.executeJavaScript(mixedHelper.buildCleanupExpression({ runId, operationRefs }));
      } catch (error) {
        cleanup.skippedReason = `cleanup failed: ${error?.message ?? error}`;
        cleanup.error = error?.message ?? String(error);
      }
      try { trial.protectedAfterCleanup = await readProtectedFixtures(view); }
      catch (error) { cleanup.protectedReadError = error?.message ?? String(error); }
      const before = trial.protectedBeforeCleanup;
      const after = trial.protectedAfterCleanup;
      if (before && after && !before.error && !after.error) {
        const beforeIds = new Set([...(before.actors ?? []), ...(before.scenes ?? []), ...(before.journals ?? [])].map((item) => item.uuid ?? item.id));
        const afterIds = new Set([...(after.actors ?? []), ...(after.scenes ?? []), ...(after.journals ?? [])].map((item) => item.uuid ?? item.id));
        const missing = [...beforeIds].filter((id) => !afterIds.has(id));
        cleanup.protectedPreserved = missing.length === 0;
        if (missing.length) {
          cleanup.violations.push({ code: "protected_fixture_removed", ids: missing });
          fail("protected_fixture_removed", `protected fixture objects disappeared during trial cleanup: ${missing.join(",")}`, "environment_failure", "cleanup");
        }
      }
      if (cleanup.world) {
        const world = cleanup.world;
        const protectedNeedle = mixedHelper.PROTECTED_FIXTURE_NEEDLE;
        const deletedDocs = [
          ...(world.deletedActors ?? []), ...(world.deletedScenes ?? []), ...(world.deletedJournals ?? []),
          ...(world.deletedTokens ?? []),
        ];
        const bad = deletedDocs.filter((doc) => !(typeof doc.name === "string" && doc.name.includes(runId)) || String(doc.name).includes(protectedNeedle));
        if (bad.length) {
          cleanup.violations.push({ code: "non_runid_deletion", objects: bad.map((doc) => ({ id: doc.id, name: doc.name })) });
          fail("non_runid_deletion", `cleanup removed objects not strictly matching runId ${runId}`, "environment_failure", "cleanup");
        }
        if ((world.errors ?? []).length) {
          cleanup.violations.push({ code: "cleanup_errors", errors: world.errors });
          fail("cleanup_errors", `cleanup left errors: ${JSON.stringify(world.errors).slice(0, 600)}`, "environment_failure", "cleanup");
        }
      }
    }
    try {
      cleanup.files.removedFiles = listFilesRecursive(trialDir);
      rmSync(trialDir, { recursive: true, force: true });
      cleanup.files.removedDirectory = !existsSync(trialDir);
    } catch (error) {
      cleanup.files.error = error?.message ?? String(error);
      fail("file_cleanup_failed", `trial file cleanup failed: ${cleanup.files.error}`, "environment_failure", "cleanup");
    }
    trial.cleanup = cleanup;
  }

  const providerText = providerFailureText(trial);
  if (providerText && trial.taskState === "failed") {
    trial.providerFailure = providerText;
  }
  const providerFailed = trial.failureDetails.some((entry) => entry.code === "provider_failure");
  trial.failureCategory = trial.verification?.ok && trial.failureCategories.length === 0
    ? null
    : providerFailed
      ? "environment_failure"
      : classifyFailureCategory(trial.failureCategories);
  if (trial.failureCategory === "environment_failure" && providerText && trial.taskState === "failed") {
    trial.providerFailure = providerText;
  }
  trial.failureReason = trial.failureDetails.length ? trial.failureDetails.map((entry) => `${entry.category}:${entry.code}: ${entry.message}`).join(" ; ") : null;
  trial.ok = !trial.failureCategory && Boolean(trial.verification?.ok) && trial.cleanup?.files?.removedDirectory === true
    && !(trial.cleanup?.violations?.length);
  if (!trial.ok && !trial.failureCategory) {
    trial.failureCategory = "environment_failure";
    trial.failureCategories.push("environment_failure");
    trial.failureReason = trial.failureReason ?? "trial did not complete cleanly";
  }
  trial.finishedAt = new Date().toISOString();
  saveReport();
  return trial;
}

async function runMixedMode() {
  const observerDir = path.join(scratch, "observer-cwd");
  mkdirSync(observerDir, { recursive: true });
  const observerChat = await createChatWithCwd(observerDir);
  const observer = { id: observerChat.id, path: observerChat.path, host: observerChat.host };
  report.mixed.observer = { id: observer.id, path: observer.path, cwd: observerDir };
  saveReport();

  const warmupDir = path.join(scratch, "warmup-cwd");
  mkdirSync(warmupDir, { recursive: true });
  const warmupChat = await createChatWithCwd(warmupDir);
  const warmup = { id: warmupChat.id, path: warmupChat.path, host: warmupChat.host, foundry: null, disconnected: false };
  report.mixed.warmup = { id: warmup.id, path: warmup.path, cwd: warmupDir, stages: [], foundryUrl, worldId };
  saveReport();
  const onWarmupStage = (name, detail) => {
    report.mixed.warmup.stages.push({ name, at: new Date().toISOString(), ...(detail ? { detail: safeClone(detail) } : {}) });
    saveReport();
  };
  const failWarmup = (error) => {
    const lastStage = report.mixed.warmup.stages.at(-1) ?? null;
    report.mixed.warmup.error = { message: error?.message ?? String(error), lastStage };
    console.error(`[mixed] warmup initialization failed at stage=${lastStage?.name ?? "unknown"} elapsed=${lastStage ? "last" : "none"}: ${error?.message ?? error}`);
    report.ok = false;
    report.failureCategory = "environment_failure";
    report.failure = `environment_failure:warmup_init: ${error?.message ?? error}`;
    report.finishedAt = new Date().toISOString();
    report.mixed.summary = {
      samplesRequested: mixedSamples,
      samplesRun: 0,
      successCount: 0,
      failureCount: 1,
      p50Ms: null,
      failureCategories: { environment_failure: 1 },
      modelSelectionFailures: [],
      toolFailures: [],
      environmentFailures: ["warmup"],
      cleanupSummary: [],
    };
    saveReport();
    console.error(`FAIL agent experience real model mixed: warmup initialization failed at ${lastStage?.name ?? "unknown"}; report=${reportPath}`);
    app.exit(1);
  };

  for (let sample = 0; sample < mixedSamples; sample += 1) {
    if (!warmup.foundry || warmup.disconnected) {
      try {
        warmup.foundry = await ensureFoundryReady(warmup.host, warmup.id, `warmup-${sample + 1}`, {
          timeoutMs: 180000,
          onStage: onWarmupStage,
        });
        warmup.disconnected = false;
        warmup.view = warmup.foundry.view;
        report.mixed.warmup.worldReady = { ...warmup.foundry.state, bodyText: undefined };
        report.mixed.warmup.loginUsed = warmup.foundry.loginUsed;
        report.mixed.warmup.loginAttempts = warmup.foundry.loginAttempts;
        saveReport();
      } catch (error) {
        failWarmup(error);
        return;
      }
    }
    const trial = await runMixedTrial({ sample, observer, warmup });
    saveReport();
    const summary = {
      runId: trial.runId,
      ok: trial.ok,
      failureCategory: trial.failureCategory,
      elapsedMs: trial.elapsedMs,
      taskState: trial.taskState,
    };
    console.log(`${trial.ok ? "OK" : "FAIL"} MIXED ${JSON.stringify(summary)}`);
    await openChatHost(observer.host).catch(() => {});
    if (trial.failureCategory === "environment_failure" && trial.environment === null) {
      const skipped = Array.from({ length: mixedSamples - sample - 1 }, (_, index) => ({
        sample: sample + 2 + index,
        reason: "environment setup failed before a trial chat could run",
      }));
      report.mixed.notRun.push(...skipped);
      break;
    }
  }

  const successful = report.mixed.trials.filter((trial) => trial.ok && Number.isFinite(trial.elapsedMs));
  const failed = report.mixed.trials.filter((trial) => !trial.ok);
  report.mixed.summary = {
    samplesRequested: mixedSamples,
    samplesRun: report.mixed.trials.length,
    successCount: successful.length,
    failureCount: failed.length,
    p50Ms: successful.length ? mixedHelper.median(successful.map((trial) => trial.elapsedMs)) : null,
    failureCategories: failed.reduce((acc, trial) => {
      const key = trial.failureCategory ?? "unknown";
      acc[key] = (acc[key] ?? 0) + 1;
      return acc;
    }, {}),
    modelSelectionFailures: failed.filter((trial) => trial.failureCategories?.includes("model_selection_failure")).map((trial) => trial.runId),
    toolFailures: failed.filter((trial) => trial.failureCategories?.includes("tool_failure")).map((trial) => trial.runId),
    environmentFailures: failed.filter((trial) => trial.failureCategories?.includes("environment_failure")).map((trial) => trial.runId),
    cleanupSummary: report.mixed.trials.map((trial) => ({
      runId: trial.runId,
      deletedActors: trial.cleanup?.world?.deletedActors?.length ?? 0,
      deletedScenes: trial.cleanup?.world?.deletedScenes?.length ?? 0,
      deletedTokens: trial.cleanup?.world?.deletedTokens?.length ?? 0,
      deletedJournals: trial.cleanup?.world?.deletedJournals?.length ?? 0,
      deletedEffects: trial.cleanup?.world?.deletedEffects?.length ?? 0,
      skipped: trial.cleanup?.world?.skipped?.length ?? 0,
      protectedPreserved: trial.cleanup?.protectedPreserved ?? null,
      filesRemoved: trial.cleanup?.files?.removedFiles?.length ?? 0,
    })),
  };
  report.actualModel = modelId;
  report.actualProvider = provider.id;
  report.ok = report.mixed.trials.length > 0 && failed.length === 0 && report.mixed.notRun.length === 0;
  report.finishedAt = new Date().toISOString();
  report.limitations = mixedMode ? [
    "Model and world are real; trial count is small and P50 is only meaningful when multiple successful samples exist.",
    "No physical desktop click is exercised in this mixed runner; real OS notifications and Pet are covered by the Electron smoke fixture.",
    "Runs in isolated userData with copied encrypted credentials and matching Local State; cleanup removes only this trial's runId objects and trial files.",
  ] : [];
  saveReport();
  if (report.ok) {
    console.log(`PASS agent experience real model: mixed ${successful.length}/${report.mixed.trials.length} trial(s) verified; p50Ms=${report.mixed.summary.p50Ms}`);
    app.quit();
  } else {
    const categories = report.mixed.summary.failureCategories;
    console.error(`FAIL agent experience real model mixed: ${JSON.stringify({ ran: report.mixed.trials.length, requested: mixedSamples, success: successful.length, failureCategories: categories, report: reportPath })}`);
    app.exit(1);
  }
}

(async () => {
  const startupStage = (name, detail = null) => {
    if (mixedMode) {
      report.mixed.startup = { stage: name, at: new Date().toISOString(), detail };
      saveReport();
    }
    console.log(`[real-model] startup ${name}${detail ? ` ${JSON.stringify(detail)}` : ""}`);
  };
  saveReport();
  try {
    startupStage("importing_main", { profile: sourceProfile, scratch, mode: mixedMode ? "mixed" : "math" });
    await import(pathToFileURL(path.resolve(__dirname, "../../src/main/main.js")).href);
    startupStage("waiting_renderer");
    await until(async () => evaluate('typeof selectedSessionId !== "undefined" && !!selectedSessionId && workspaceReady.has(selectedSessionId)'), "renderer ready");
    startupStage("renderer_ready");
    if (mixedMode) await runMixedMode();
    else await runDefaultMath();
  } catch (error) {
    report.ok = false;
    report.finishedAt = new Date().toISOString();
    report.failure = error?.stack ?? String(error);
    report.failureCategory = report.failureCategory ?? "environment_failure";
    saveReport();
    console.error(`FAIL agent experience real model: ${error?.message ?? error}`);
    app.exit(1);
  }
})();
