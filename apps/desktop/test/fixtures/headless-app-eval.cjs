// Official Desk App Headless Eval Runner — Electron side.
// Runs the REAL production AgentHost / Pi / tool stack headlessly against an
// external Foundry/ArcaneMap CDP endpoint (default, `--transport=cdp`) or a
// hidden Electron WebContentsView (`--transport=offscreen`).
//
// Credential handoff: copies the encrypted `Local State` + `config/providers.json`
// from `--qa-root` into a clean temporary userData scratch directory (never
// mutating the QA profile's sessions and never printing API keys).
//
// Discipline: a trial that ends `indeterminate` or times out preserves evidence
// (no cleanup, no replay) and pauses the batch. Everything else is cleaned up
// through the suite contract's `cleanup(cdp, fixture, ctx)`.
const { app, safeStorage, WebContentsView, BrowserWindow } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { pathToFileURL } = require("node:url");
const { EventEmitter } = require("node:events");

const HERE = __dirname;
const DESKTOP_ROOT = path.resolve(HERE, "..", "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "..", "..");
const MAIN_SRC = path.join(DESKTOP_ROOT, "src", "main");
const SHARED = path.join(HERE, "..", "benchmark-shared");

const option = (name, fallback) => {
  const prefix = `--${name}=`;
  const arg = process.argv.find((item) => item.startsWith(prefix));
  return arg !== undefined ? arg.slice(prefix.length) : fallback;
};
const flag = (name) => process.argv.includes(`--${name}`);
const REDACT_SK = /sk-[A-Za-z0-9_-]+/g;
const redact = (value) => String(value ?? "").replace(REDACT_SK, "[redacted]");
const load = (file) => import(pathToFileURL(file).href);
const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

// ---------------------------------------------------------------------------
// Argument resolution (must happen before app.setPath("userData")).
// ---------------------------------------------------------------------------
const qaRootArg = option("qa-root", null);
const transport = option("transport", "cdp");
const cdpPortArg = Number(option("cdp-port", "9230"));
const targetUrl = option("target-url", "http://127.0.0.1:30000/game");
const suiteArg = option("suite", "prep-core");
const caseFilterArg = option("cases", null);
const samples = Number(option("samples", "1"));
const taskTimeoutMs = Number(option("task-timeout-ms", "180000"));
const experienceTargetMs = Number(option("experience-target-ms", "120000"));
const thinkingOverride = option("thinking", null);
const providerArg = option("provider", null);
const modelArg = option("model", null);
const skillsDirArg = option("skills-dir", null);
const baselineSkillsDirArg = option("baseline-skills-dir", null);
const disableTools = (option("disable-tools", "") || "").split(",").map((s) => s.trim()).filter(Boolean);
const outArg = option("out", null);
const artifactsDirArg = option("artifacts-dir", null);
const artifactsRoot = artifactsDirArg ? path.resolve(artifactsDirArg) : null;
const runId = `headless-${Date.now()}-${crypto.randomBytes(2).toString("hex")}`;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "arcane-headless-eval-"));
const reportPath = outArg
  ? path.resolve(outArg)
  : path.join(qaRootArg ? path.resolve(qaRootArg) : scratch, `${runId}.json`);

function saveReport(report) {
  try {
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  } catch { /* best effort while failing */ }
}

const stageLog = [];
const log = (...parts) => {
  const line = parts.map((part) => typeof part === "string" ? part : JSON.stringify(part)).join(" ");
  const clean = redact(line);
  stageLog.push(clean);
  try { console.log(clean); } catch { /* ignore */ }
};

function resolveRealNodeBinary() {
  if (process.env.ARCANE_QA_NODE && fs.existsSync(process.env.ARCANE_QA_NODE)) {
    return process.env.ARCANE_QA_NODE;
  }
  if (!process.versions?.electron) return process.execPath;
  try {
    const cmd = process.platform === "win32" ? "where.exe" : "which";
    const out = require("node:child_process").execFileSync(cmd, ["node"], { encoding: "utf8", windowsHide: true });
    const first = out.split(/\r?\n/).map((s) => s.trim()).find((s) => s && fs.existsSync(s));
    if (first) return first;
  } catch { /* fallback below */ }
  return process.execPath;
}
const realNodeBinary = resolveRealNodeBinary();
const continueOnTimeout = flag("continue-on-timeout");

// Hardening: no hardware acceleration, isolated profiles, no telemetry/approvals,
// no stray credentials in the child environment.
app.disableHardwareAcceleration();
app.setPath("userData", scratch);
for (const key of Object.keys(process.env)) {
  if (/API_KEY|TOKEN|SECRET|PASSWORD/.test(key) && key !== "ARCANE_QA_NODE") delete process.env[key];
}
Object.assign(process.env, {
  PI_CODING_AGENT_DIR: path.join(scratch, "agent"),
  LOCALAPPDATA: path.join(scratch, "local"),
  APPDATA: path.join(scratch, "roaming"),
  USERPROFILE: scratch,
  ARCANE_TELEMETRY_DISABLED: "1",
  ARCANE_APPROVALS: "0",
  ARCANE_SKILLS_UPDATE_BASE_URL: "http://127.0.0.1:1",
});

// ---- credential handoff (encrypted profile -> scratch userData) ----
function handoffCredentials(root) {
  const sourceProfile = path.resolve(root);
  const configPath = path.join(sourceProfile, "config", "providers.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  const mixedDefaultProvider = config.providers?.some((row) => row.id === "deepseek" && row.apiKeyProtected)
    ? "deepseek"
    : "alibaba-token-plan";
  const providerId = providerArg
    ?? (config.selectedModel?.providerId ?? null)
    ?? (config.providers?.some((row) => row.id === mixedDefaultProvider) ? mixedDefaultProvider : config.providers?.[0]?.id ?? null);
  const provider = config.providers?.find((row) => row.id === providerId) ?? null;
  if (!provider) throw new Error(`Provider ${providerId} is not configured in ${sourceProfile}`);
  if (!provider.apiKeyProtected) throw new Error(`Configured protected credential required for provider ${provider.id}`);
  const modelId = modelArg
    ?? (config.selectedModel?.providerId === provider.id ? config.selectedModel.modelId : null)
    ?? (provider.id === "alibaba-token-plan" ? "qwen3.7-plus" : provider.models?.[0]?.id)
    ?? null;
  if (!modelId) throw new Error(`No model selected for provider ${provider.id}; pass --model=<id>`);
  fs.mkdirSync(path.join(scratch, "config"), { recursive: true });
  fs.copyFileSync(path.join(sourceProfile, "Local State"), path.join(scratch, "Local State"));
  fs.writeFileSync(path.join(scratch, "config", "providers.json"), JSON.stringify({
    providers: [provider],
    selectedModel: { providerId: provider.id, modelId },
  }));
  return { providerId: provider.id, modelId, baseUrl: provider.baseUrl ?? null };
}

const credentials = qaRootArg
  ? handoffCredentials(qaRootArg)
  : { providerId: providerArg, modelId: modelArg, baseUrl: null };

globalThis.__arcaneHeadless = { stageLog, scratch, runId };
console.log(`[headless] starting run ${runId} transport=${transport} target=${targetUrl}`);

// ---------------------------------------------------------------------------
// Main eval loop.
// ---------------------------------------------------------------------------
app.whenReady().then(async () => {
  const { openCdpTarget, classifyTargetProfile } = await load(path.join(SHARED, "cdp-target.mjs"));
  const { createTrialTraceRecorder, buildBenchmarkReport, summarizeTrials, REPORT_SCHEMA } = await load(path.join(SHARED, "trace-recorder.mjs"));
  const { loadSuite, filterCases, DEFAULT_IMAGE_FILE } = await load(path.join(SHARED, "suite-contract.mjs"));
  const { captureWorldSnapshot, diffWorldSnapshots, captureFilesystemSnapshot, diffFilesystemSnapshots, buildContextEnvelope, writeTrialEvidenceBundle } = await load(path.join(SHARED, "evidence-harvester.mjs"));
  const { ProviderStore } = await load(path.join(MAIN_SRC, "providers.js"));
  const { SecretStorage } = await load(path.join(MAIN_SRC, "secret-storage.js"));
  const { configPath } = await load(path.join(MAIN_SRC, "config-dir.js"));
  const { AgentHost } = await load(path.join(MAIN_SRC, "agent-host.js"));
  const { DirectFoundryRuntime, createMtcompatRuntimeClient, PageProfileRoutedRuntime, adoptMtcompatRuntimeFromPage, resolveMtAgentRuntimeSource } = await load(path.join(MAIN_SRC, "direct-foundry-runtime.js"));
  const { ExecutionScheduler } = await load(path.join(MAIN_SRC, "scheduling", "execution-scheduler.js"));
  const { DESKTOP_FOUNDRY_ACTIONS, normalizePolicyProfile } = await load(path.join(MAIN_SRC, "foundry-tool-policy.js"));
  const { PAGE_PROFILES, resolvePageProfile } = await load(path.join(MAIN_SRC, "page-profiles.js"));
  const { readFoundryPageState } = await load(path.join(MAIN_SRC, "foundry-web.js"));

  const store = new ProviderStore(configPath("providers.json"), () => {}, {}, new SecretStorage(safeStorage));

  const suite = await loadSuite(suiteArg, { runId });
  const cases = filterCases(suite.cases, caseFilterArg);
  const arms = baselineSkillsDirArg ? ["baseline", "candidate"] : ["candidate"];
  const defaultSkillsDir = path.join(DESKTOP_ROOT, "skills", "prep");
  const armSkillsDir = {
    candidate: skillsDirArg ? path.resolve(skillsDirArg) : defaultSkillsDir,
    baseline: baselineSkillsDirArg ? path.resolve(baselineSkillsDirArg) : defaultSkillsDir,
  };
  const targetProfile = classifyTargetProfile(targetUrl) ?? "foundry";

  const gitCommit = (() => {
    try { return require("node:child_process").execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim(); }
    catch { return null; }
  })();

  const inputHashes = {
    unifiedMdSha256: (() => { try { return sha256(fs.readFileSync(path.join(DESKTOP_ROOT, "system-prompts", "unified.md"))); } catch { return null; } })(),
    foundryToolsSha256: (() => { try { return sha256(fs.readFileSync(path.join(MAIN_SRC, "foundry-tools.js"))); } catch { return null; } })(),
    runtimeSourceSha256: (() => {
      try {
        const source = fs.readFileSync(path.join(REPO_ROOT, "packages", "foundry-sdk", "src", "runtime-source.ts"), "utf8");
        const match = source.match(/export const runtimeFunction: string = (.*);/);
        return match ? sha256(JSON.parse(match[1])) : null;
      } catch { return null; }
    })(),
  };

  const report = buildBenchmarkReport({
    runId,
    track: "app",
    startedAt: new Date().toISOString(),
    status: "completed",
    model: { providerId: credentials.providerId, modelId: credentials.modelId, baseUrl: credentials.baseUrl ?? null, thinking: thinkingOverride ?? "provider-default" },
    target: { url: targetUrl, cdpPort: cdpPortArg, profile: targetProfile, worldId: null },
    experiment: {
      suite: suite.name,
      cases: cases.map((c) => c.id),
      arms,
      samplesPerCase: samples,
      taskTimeoutMs,
      experienceTargetMs,
      commit: gitCommit,
      inputs: { ...inputHashes, skillsDir: armSkillsDir.candidate, baselineSkillsDir: baselineSkillsDirArg ? armSkillsDir.baseline : null },
      transport,
      disableTools,
    },
    trials: [],
  });
  report.schema = REPORT_SCHEMA;

  // ---- page transport ----
  let cdp = null;
  let page = null;
  let view = null;
  let cleanupFns = [];
  let pageShim = null;
  let worldId = null;

  if (transport === "cdp") {
    cdp = await openCdpTarget({ port: cdpPortArg, targetUrl });
    await cdp.bringToFront();
    const info = await cdp.describePage();
    worldId = info.worldId ?? null;
    report.target.profile = cdp.profile ?? targetProfile;
    view = cdp.createElectronViewShim({ nativeImage: require("electron").nativeImage });
    pageShim = view.webContents;
    page = { evaluate: (expression, options) => cdp.evaluate(expression, options) };
    cleanupFns.push(() => cdp.close());
    log(`[headless] attached via CDP ${cdp.host}:${cdp.port} profile=${cdp.profile} world=${worldId ?? "?"} url=${cdp.url}`);
  } else {
    // Hidden Electron WebContentsView (no CDP required).
    const win = new BrowserWindow({ show: false, width: 1280, height: 900, webPreferences: { backgroundThrottling: false } });
    cleanupFns.push(() => { try { win.destroy(); } catch { /* ignore */ } });
    view = new WebContentsView({ webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    win.contentView.addChildView(view);
    view.setBounds({ x: 0, y: 0, width: 1280, height: 900 });
    view.setVisible(false);
    pageShim = view.webContents;
    pageShim.setBackgroundThrottling(false);
    await pageShim.loadURL(targetUrl);
    const state = await readFoundryPageState(pageShim, { timeoutMs: 30_000 });
    worldId = state?.state?.world ?? null;
    report.target.profile = resolvePageProfile(targetUrl)?.id ?? targetProfile;
    page = {
      evaluate: (expression, { timeoutMs = 60_000 } = {}) => Promise.race([
        pageShim.executeJavaScript(expression),
        new Promise((_, reject) => setTimeout(() => reject(new Error(`page evaluate timed out after ${timeoutMs}ms`)), timeoutMs)),
      ]),
    };
    cleanupFns.push(() => { try { view.webContents.close(); } catch { /* ignore */ } });
    log(`[headless] attached via offscreen WebContentsView profile=${report.target.profile} world=${worldId ?? "?"}`);
  }
  report.target.worldId = worldId;

  const viewForHost = () => ({ webContents: pageShim });
  const originOf = (url) => { try { return new URL(url).origin; } catch { return null; } };
  const allowedOrigin = originOf(targetUrl);

  const sdkRuntimeSource = (() => {
    try {
      const source = fs.readFileSync(path.join(REPO_ROOT, "packages", "foundry-sdk", "src", "runtime-source.ts"), "utf8");
      const match = source.match(/export const runtimeFunction: string = (.*);/);
      return match ? JSON.parse(match[1]) : undefined;
    } catch { return undefined; }
  })();

  /** Production runtime routing: Foundry client + mtcompat client behind PageProfileRoutedRuntime. */
  const buildRuntime = (profileId, trial) => {
    const onCallResult = (record) => trial.runtime?.push(record);
    const getWebContents = () => pageShim;
    const foundry = new DirectFoundryRuntime({
      getWebContents,
      runtimeSource: sdkRuntimeSource,
      allowedActions: DESKTOP_FOUNDRY_ACTIONS,
      onCallResult,
      log() {},
    });
    const activeProfileId = normalizePolicyProfile(profileId);
    const mtcompat = activeProfileId === PAGE_PROFILES.mtcompat.id
      ? createMtcompatRuntimeClient({
        runtimeSource: bundledMtSource?.source,
        getWebContents,
        onCallResult,
        log() {},
      })
      : null;
    const routed = new PageProfileRoutedRuntime({
      foundry,
      mtcompat,
      getActiveProfileId: () => activeProfileId,
      log() {},
    });
    // Adopt the live page's runtime source when the mtcompat page self-attests (read-only probe).
    if (activeProfileId === PAGE_PROFILES.mtcompat.id) {
      void adoptMtcompatRuntimeFromPage({
        routed,
        currentSource: bundledMtSource?.source ?? null,
        readPageSource: async () => {
          const value = await (pageShim._cdp?.evaluate
            ? pageShim._cdp.evaluate("({ source: typeof window.__MT_AGENT_RUNTIME_SOURCE__ === 'string' ? window.__MT_AGENT_RUNTIME_SOURCE__ : null, handle: typeof window.__MT_AGENT_RUNTIME__ === 'function' })")
            : pageShim.executeJavaScript("({ source: typeof window.__MT_AGENT_RUNTIME_SOURCE__ === 'string' ? window.__MT_AGENT_RUNTIME_SOURCE__ : null, handle: typeof window.__MT_AGENT_RUNTIME__ === 'function' })"));
          if (!value?.source) return { ok: false, reason: "absent" };
          return { ok: true, source: value.source, handle: Boolean(value.handle) };
        },
        createRuntime: (source) => createMtcompatRuntimeClient({ runtimeSource: source, getWebContents, onCallResult, log() {} }),
        log() {},
      }).catch(() => {});
    }
    return routed;
  };

  const hostProfileId = report.target.profile === "mtcompat" ? "mtcompat" : "foundry";
  const bundledMtSource = report.target.profile === "mtcompat"
    ? resolveMtAgentRuntimeSource({ bundledFile: path.join(DESKTOP_ROOT, "runtime", "mt-agent-runtime.js") })
    : null;
  const terminalStates = new Set(["completed", "failed", "stopped", "cancelled", "interrupted"]);
  const activeStates = new Set(["running", "queued", "waiting_user", "stopping"]);
  const waitForTerminal = (hostRef, timeoutMs) => new Promise((resolve) => {
    let timer = null;
    const poll = setInterval(() => {
      const state = hostRef.task?.state;
      if (state && !activeStates.has(state)) {
        clearInterval(poll);
        if (timer) clearTimeout(timer);
        resolve({ timedOut: false });
      }
    }, 250);
    timer = setTimeout(() => {
      clearInterval(poll);
      resolve({ timedOut: true });
    }, timeoutMs);
  });

  let paused = false;
  let failed = false;

  const schedule = [];
  for (let sample = 0; sample < samples; sample++) {
    for (const testCase of cases) {
      const ordered = sample % 2 ? [...arms].reverse() : arms;
      for (const arm of ordered) schedule.push({ sample, caseId: testCase.id, arm, testCase });
    }
  }

  const resolveSandboxRoots = (testCase, fixture, ctx) => {
    const roots = [{ label: "trialDir", dir: ctx.trialDir }];
    try {
      const fromCase = typeof testCase.sandboxRoots === "function" ? testCase.sandboxRoots(fixture, ctx) : testCase.sandboxRoots;
      if (Array.isArray(fromCase)) roots.push(...fromCase);
    } catch { /* best effort */ }
    if (Array.isArray(fixture?.sandboxRoots)) roots.push(...fixture.sandboxRoots);
    return roots;
  };

  const gradingOf = (testCase) => testCase.grading
    ?? (typeof testCase.verify === "function" ? "deterministic" : "smart-judge");

  // Best-effort tool definitions from the live Pi session (falls back to names only).
  const toolDefinitionsFor = (hostRef, activeNames) => {
    try {
      const all = hostRef?.session?.getAllTools?.() ?? hostRef?.session?.allTools ?? hostRef?.session?._tools ?? null;
      const list = Array.isArray(all) ? all : (typeof all?.values === "function" ? [...all.values()] : null);
      if (list) {
        const byName = new Map(list.map((tool) => [tool?.name, tool]));
        const picked = (activeNames ?? []).map((name) => byName.get(name)).filter(Boolean);
        if (picked.length) return picked.map((tool) => ({ name: tool.name, description: typeof tool.description === "string" ? tool.description : null }));
      }
    } catch { /* best effort */ }
    return (activeNames ?? []).map((name) => ({ name }));
  };

  for (const item of schedule) {
    if (paused || failed) break;
    const { sample, caseId, arm, testCase } = item;
    const trialDir = artifactsRoot
      ? path.join(artifactsRoot, "trials", `${sample}-${caseId}-${arm}`)
      : path.join(scratch, "trials", `${sample}-${caseId}-${arm}`);
    fs.mkdirSync(trialDir, { recursive: true });
    const label = `HB${runId.split("-").at(-1)}-${sample}-${caseId}`;
    const ctx = { runId, sample, arm, caseId, label, trialDir, imagePath: path.join(trialDir, "benchmark20260508180804.jpg"), imageHash: suite.metadata?.imageSha256 ?? null, suite: suite.name };
    const trial = {
      sample, caseId, arm, track: "app", state: "prepared", ms: 0, withinExperienceTarget: false,
      verified: { ok: false, details: {} }, success: false, turns: 0, toolCalls: [], skillReads: [],
      errorCount: 0, indeterminateCount: 0,
      usage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, reasoningTokens: 0 },
      tracePath: path.join(trialDir, "agent-trace.jsonl"),
      label, taskState: null, taskError: null, timedOut: false, waitingUser: false,
      cleaned: false, retainedForReview: false, activeTools: [], thinking: null,
      fixture: null, runtime: [],
      gradingMode: gradingOf(testCase),
      evidenceBundlePath: null, evidenceDiffSummary: null,
    };
    report.trials.push(trial);
    saveReport(report);

    let fixture = null;
    let host = null;
    let unsubscribe = null;
    // Ground-truth evidence captured around agent execution (before cleanup).
    let beforeWorld = null;
    let beforeFs = null;
    let afterWorld = null;
    let afterFs = null;
    let contextEnvelope = null;
    let screenshotPath = null;
    let evidenceWritten = false;
    const writeEvidence = async ({ verified }) => {
      if (evidenceWritten) return;
      evidenceWritten = true;
      try {
        let worldDiff = null;
        let fsDiff = null;
        if (beforeWorld && afterWorld) worldDiff = diffWorldSnapshots(beforeWorld, afterWorld);
        if (beforeFs && afterFs) fsDiff = diffFilesystemSnapshots(beforeFs, afterFs);
        const bundle = writeTrialEvidenceBundle({
          trialDir,
          runId,
          track: "app",
          arm,
          sample,
          caseSpec: {
            id: testCase.id,
            description: testCase.description ?? "",
            category: testCase.category ?? null,
            grading: gradingOf(testCase),
            rubric: testCase.rubric ?? [],
            tags: testCase.tags ?? [],
          },
          prompt: trial.prompt ?? null,
          contextEnvelope: contextEnvelope ?? buildContextEnvelope({
            runId, track: "app", arm, sample, caseId: testCase.id, label,
            prompt: trial.prompt ?? null, category: testCase.category ?? null, tags: testCase.tags ?? [],
            activeTools: trial.activeTools, thinking: trial.thinking, targetProfile: report.target.profile,
            targetUrl, worldId, model: report.model, commit: gitCommit, trialDir, skillsDir: armSkillsDir[arm] ?? null,
          }),
          tracePath: trial.tracePath,
          runtimeMetrics: {
            ms: trial.ms, turns: trial.turns, toolCalls: trial.toolCalls, skillReads: trial.skillReads,
            errorCount: trial.errorCount, indeterminateCount: trial.indeterminateCount, usage: trial.usage,
            taskState: trial.taskState, timedOut: trial.timedOut, thinkingBlocks: trial.thinkingBlocks ?? null,
          },
          worldDiff,
          fsDiff,
          screenshotPath,
          verified,
        });
        trial.evidenceBundlePath = bundle.artifacts.trialBundle;
        trial.evidenceDiffSummary = worldDiff?.summary ?? null;
      } catch (error) {
        trial.evidenceError = redact(error?.message ?? String(error));
      }
    };
    try {
      if (fs.existsSync(DEFAULT_IMAGE_FILE)) fs.copyFileSync(DEFAULT_IMAGE_FILE, ctx.imagePath);
      fixture = await testCase.setup(page, ctx);
      trial.fixture = fixture;

      // Ground-truth "before" snapshot: world documents + sandbox filesystem.
      beforeWorld = await captureWorldSnapshot(page);
      beforeFs = captureFilesystemSnapshot(resolveSandboxRoots(testCase, fixture, ctx));

      const prompt = await testCase.buildPrompt(fixture, ctx);
      trial.prompt = prompt;
      const skillsDirForArm = armSkillsDir[arm] ?? armSkillsDir.candidate;
      process.env.ARCANE_FVTT_NODE = realNodeBinary;
      const candidateModManager = path.join(skillsDirForArm, "arcane-fvtt-mods", "scripts", "mod-manager.mjs");
      if (fs.existsSync(candidateModManager)) {
        process.env.ARCANE_FVTT_MOD_MANAGER = candidateModManager;
      }
      const runtime = buildRuntime(report.target.profile, trial);
      const scheduler = new ExecutionScheduler({ capacity: 1 });
      host = new AgentHost({
        foundryRuntime: runtime,
        getFoundryView: viewForHost,
        openFoundry: async (url) => {
          const current = typeof pageShim?.getURL === "function" ? pageShim.getURL() : targetUrl;
          let next = url ?? (current || targetUrl);
          if (allowedOrigin && originOf(next) !== allowedOrigin) throw new Error(`Only configured benchmark origin ${allowedOrigin} may be opened`);
          if (report.target.profile === "mtcompat" && next) {
            try {
              const parsedNext = new URL(next);
              const compatMatch = /^(\/user-files\/compat(?:-[\w-]+)?)\//.exec(new URL(targetUrl).pathname);
              if (compatMatch && (parsedNext.pathname === "/" || parsedNext.pathname === "/lobby.html")) {
                parsedNext.pathname = `${compatMatch[1]}/lobby.html`;
                next = parsedNext.href;
              }
            } catch { /* ignore */ }
          }
          if (url && next !== current && typeof pageShim?.loadURL === "function") {
            await pageShim.loadURL(next);
          }
          const landed = (typeof pageShim?.getURL === "function" && pageShim.getURL()) || next;
          const landedProfile = classifyTargetProfile(landed) ?? report.target.profile;
          return { ok: true, url: landed, profile: landedProfile, summary: `Benchmark page connected (${landedProfile})` };
        },
        sendToRenderer: (event) => {
          if (event?.type === "task_state" && event.task?.state === "waiting_user") trial.waitingUser = true;
          if (event?.type === "task_state" && event.task) trial.taskState = event.task.state;
        },
        providerStore: store,
        runtimeReady: Promise.resolve({ nodeBinary: realNodeBinary }),
        profile: {
          mode: "prep",
          getCwd: () => trialDir,
          builtinTools: true,
          systemPrompt: "append",
          fence: true,
          getSkillPaths: () => (skillsDirForArm ? [skillsDirForArm] : []),
        },
        getPanelProfileId: () => hostProfileId,
        getLocale: () => "zh-CN",
        log() {},
        scheduler,
        taskStorageDir: path.join(trialDir, "tasks"),
        operationStorageDir: path.join(trialDir, "operations"),
      });
      await host.start({ fresh: true });
      if (thinkingOverride && typeof host.session.setThinkingLevel === "function") host.session.setThinkingLevel(thinkingOverride);
      if (disableTools.length) {
        const active = host.session.getActiveToolNames();
        host.session.setActiveToolsByName(active.filter((name) => !disableTools.includes(name)));
      }
      trial.activeTools = host.session.getActiveToolNames();
      trial.thinking = host.session.thinkingLevel ?? null;
      contextEnvelope = buildContextEnvelope({
        runId,
        track: "app",
        arm,
        armConfig: { skillsDir: skillsDirForArm, thinking: thinkingOverride ?? null, disableTools },
        sample,
        caseId: testCase.id,
        label,
        prompt,
        category: testCase.category ?? null,
        tags: testCase.tags ?? [],
        activeTools: trial.activeTools,
        toolDefinitions: toolDefinitionsFor(host, trial.activeTools),
        skillsDir: skillsDirForArm,
        skillsStaged: (() => {
          try { return (host.session.resourceLoader?.getSkills?.().skills ?? []).map((s) => s.name); } catch { return []; }
        })(),
        preamble: null,
        thinking: trial.thinking,
        targetProfile: report.target.profile,
        targetUrl,
        worldId,
        model: report.model,
        commit: gitCommit,
        trialDir,
      });

      const recorder = createTrialTraceRecorder({ tracePath: trial.tracePath, experienceTargetMs });
      unsubscribe = recorder.attach(host.session);

      const started = performance.now();
      const submitted = host.submitInput(prompt);
      if (!submitted?.ok) throw new Error(`submit rejected: ${submitted?.code ?? "unknown"}`);
      trial.state = "submitted";
      saveReport(report);

      const outcome = await waitForTerminal(host, taskTimeoutMs);
      if (outcome.timedOut) {
        trial.timedOut = true;
        saveReport(report);
        try {
          await Promise.race([
            host.abort(),
            new Promise((resolve) => setTimeout(resolve, 10_000)),
          ]);
        } catch { /* best effort */ }
        await waitForTerminal(host, 5_000);
      }

      trial.ms = performance.now() - started;
      trial.taskState = host.task?.state ?? null;
      trial.taskError = host.task?.error ?? null;
      trial.state = "returned";

      const metrics = recorder.summary({ ms: trial.ms });
      Object.assign(trial, metrics, { trialDir, prompt });
      trial.tracePath = trial.tracePath;
      saveReport(report);

      // Ground-truth "after" snapshot BEFORE any cleanup mutates the world.
      afterWorld = await captureWorldSnapshot(page);
      afterFs = captureFilesystemSnapshot(resolveSandboxRoots(testCase, fixture, ctx));
      if (testCase.captureScreenshot && cdp && typeof cdp.captureScreenshot === "function") {
        try {
          const shot = await cdp.captureScreenshot({ format: "png" });
          screenshotPath = path.join(trialDir, "canvas-after.png");
          fs.writeFileSync(screenshotPath, shot.buffer);
          trial.screenshotPath = screenshotPath;
        } catch { /* best effort: a screenshot failure must never break a trial */ }
      }

      const resultToolsOk = trial.toolCalls.every((call) => call.ms === null || Number.isFinite(call.ms));
      const hardAmbiguous = trial.indeterminateCount > 0 || !resultToolsOk;
      const softTimeout = !hardAmbiguous && (trial.timedOut || !terminalStates.has(trial.taskState));
      if (hardAmbiguous || (softTimeout && !continueOnTimeout)) {
        // Preserve evidence and pause the batch: never clean up or replay.
        trial.retainedForReview = true;
        trial.success = false;
        trial.withinExperienceTarget = false;
        trial.verified = { ok: false, details: { skipped: true, reason: trial.timedOut ? "timed_out" : "indeterminate" } };
        trial.state = "paused";
        paused = true;
        await writeEvidence({ verified: trial.verified });
        saveReport(report);
        log(`[headless] trial ${sample}/${caseId}/${arm} paused (task=${trial.taskState} timedOut=${trial.timedOut} indeterminate=${trial.indeterminateCount}); evidence preserved in ${trialDir}`);
      } else if (softTimeout && continueOnTimeout) {
        trial.success = false;
        trial.withinExperienceTarget = false;
        trial.verified = { ok: false, mode: typeof testCase.verify === "function" ? "deterministic" : "smart-judge", details: { timedOut: trial.timedOut, taskState: trial.taskState } };
        await writeEvidence({ verified: trial.verified });
        try {
          await testCase.cleanup(page, fixture, ctx);
          trial.cleaned = true;
          trial.state = "timed_out_cleaned";
        } catch (error) {
          trial.cleanupError = redact(error?.message ?? String(error));
          trial.retainedForReview = true;
        }
        saveReport(report);
        log(`[headless] trial ${sample}/${caseId}/${arm} TIMEOUT_CLEANED ms=${Math.round(trial.ms)} task=${trial.taskState}`);
      } else if (typeof testCase.verify === "function") {
        const verified = await testCase.verify(page, fixture, ctx);
        trial.verified = verified;
        trial.success = trial.taskState === "completed" && Boolean(verified?.ok);
        trial.withinExperienceTarget = trial.success && trial.ms <= experienceTargetMs;
        await writeEvidence({ verified: trial.verified });
        try {
          await testCase.cleanup(page, fixture, ctx);
          trial.cleaned = true;
          trial.state = "cleaned";
        } catch (error) {
          trial.cleanupError = redact(error?.message ?? String(error));
          trial.retainedForReview = true;
        }
        saveReport(report);
        log(`[headless] trial ${sample}/${caseId}/${arm} ${trial.success ? "PASS" : "FAIL"} ms=${Math.round(trial.ms)} verified=${Boolean(verified?.ok)} task=${trial.taskState}`);
      } else {
        // Declarative Smart-Judge case: no procedural verify(); ground truth is
        // the evidence bundle and an offline judge scores the rubric.
        trial.verified = { ok: null, mode: "smart-judge", details: { rubricCount: testCase.rubric?.length ?? 0 } };
        trial.gradingMode = testCase.grading ?? "smart-judge";
        trial.success = null;
        trial.withinExperienceTarget = false;
        await writeEvidence({ verified: trial.verified });
        try {
          await testCase.cleanup(page, fixture, ctx);
          trial.cleaned = true;
          trial.state = "cleaned";
        } catch (error) {
          trial.cleanupError = redact(error?.message ?? String(error));
          trial.retainedForReview = true;
        }
        saveReport(report);
        log(`[headless] trial ${sample}/${caseId}/${arm} PENDING_JUDGE ms=${Math.round(trial.ms)} rubric=${testCase.rubric?.length ?? 0} task=${trial.taskState} bundle=${trial.evidenceBundlePath ?? "(failed)"}`);
      }
    } catch (error) {
      trial.state = "failed";
      trial.error = redact(error?.message ?? String(error));
      failed = true;
      saveReport(report);
      log(`[headless] trial ${sample}/${caseId}/${arm} errored: ${trial.error}`);
    } finally {
      try { unsubscribe?.(); } catch { /* ignore */ }
      if (host) { try { host.dispose(); } catch { /* ignore */ } }
    }
  }

  report.trials = report.trials.map((trial) => ({ ...trial, track: "app" }));
  report.finishedAt = new Date().toISOString();
  if (failed) report.status = "failed";
  else if (paused) report.status = "paused";
  else report.status = "completed";
  report.summary = summarizeTrials(report.trials);
  saveReport(report);

  for (const dispose of cleanupFns.reverse()) { try { dispose(); } catch { /* ignore */ } }
  log(`[headless] finished status=${report.status} trials=${report.trials.length} out=${reportPath}`);
  app.exit(failed ? 1 : 0);
}).catch((error) => {
  console.error(redact(`[headless] fatal: ${error?.stack ?? error}`));
  app.exit(1);
});
