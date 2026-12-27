// Headless Electron Worker for the 16-Case D&D 5e Rules Ruling A/B Evaluation Suite.
//
// Decrypts `--qa-root` credentials in-memory via Electron `safeStorage` inside a
// temporary scratch userData profile (never mutating the source profile and never
// printing API keys). Instantiates real `AgentHost` instances with:
//   - No Foundry browser / CDP dependency (`getFoundryView: () => null`)
//   - Empty isolated temp `cwd` outside the monorepo + zero skill paths (`[]`)
//   - `arm0_prior_web`: active tools filtered strictly to `["web_search", "web_fetch"]`
//   - `arm2_content_5e_fetch`: active tools filtered strictly to `["content_5e_fetch", "web_search", "web_fetch"]`
const { app, safeStorage } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { pathToFileURL } = require("node:url");

const HERE = __dirname;
const DESKTOP_ROOT = path.resolve(HERE, "..", "..");
const REPO_ROOT = path.resolve(DESKTOP_ROOT, "..", "..");
const MAIN_SRC = path.join(DESKTOP_ROOT, "src", "main");
const SHARED = path.join(HERE, "..", "benchmark-shared");

function readOption(name, fallback) {
  const prefix = `--${name}=`;
  for (let i = 0; i < process.argv.length; i++) {
    const item = process.argv[i];
    if (item.startsWith(prefix)) return item.slice(prefix.length);
    if (item === `--${name}` && process.argv[i + 1] !== undefined) return process.argv[i + 1];
  }
  return fallback;
}

const REDACT_SECRET = /(?:sk-[A-Za-z0-9_-]{8,}|Bearer\s+[A-Za-z0-9._-]{12,})/g;
const redact = (value) => String(value ?? "").replace(REDACT_SECRET, "[redacted]");
const load = (file) => import(pathToFileURL(file).href);
const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

// ---------------------------------------------------------------------------
// Argument resolution (before app.setPath("userData")).
// ---------------------------------------------------------------------------
const qaRootArg = readOption("qa-root", null);
const providerArg = readOption("provider", null);
const modelArg = readOption("model", null);
const thinkingOverride = readOption("thinking", null);
const casesArg = readOption("cases", null);
const samples = Math.max(1, Number(readOption("samples", "1")) || 1);
const concurrency = Math.min(8, Math.max(1, Number(readOption("concurrency", "2")) || 2));
const taskTimeoutMs = Math.max(5_000, Number(readOption("task-timeout-ms", "120000")) || 120_000);
const outArg = readOption("out", null);
const artifactsDirArg = readOption("artifacts-dir", null);
const artifactsRoot = artifactsDirArg ? path.resolve(artifactsDirArg) : null;

const runId = `rules-ruling-ab-${Date.now()}-${crypto.randomBytes(2).toString("hex")}`;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "arcane-rules-ruling-ab-"));
const reportPath = outArg
  ? path.resolve(outArg)
  : path.join(artifactsRoot ?? scratch, `${runId}.json`);

function saveReport(report) {
  try {
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  } catch {
    /* best effort */
  }
}

const log = (...parts) => {
  const line = parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ");
  try {
    console.log(redact(line));
  } catch {
    /* ignore */
  }
};

function resolveRealNodeBinary() {
  if (process.env.ARCANE_QA_NODE && fs.existsSync(process.env.ARCANE_QA_NODE)) {
    return process.env.ARCANE_QA_NODE;
  }
  if (!process.versions?.electron) return process.execPath;
  try {
    const cmd = process.platform === "win32" ? "where.exe" : "which";
    const out = require("node:child_process").execFileSync(cmd, ["node"], {
      encoding: "utf8",
      windowsHide: true,
    });
    const first = out.split(/\r?\n/).map((s) => s.trim()).find((s) => s && fs.existsSync(s));
    if (first) return first;
  } catch {
    /* fallback below */
  }
  return process.execPath;
}
const realNodeBinary = resolveRealNodeBinary();

// Hardening: isolated scratch userData, no hardware acceleration, no telemetry/approvals,
// strip ambient API keys from child environment.
app.disableHardwareAcceleration();
app.setPath("userData", scratch);
for (const key of Object.keys(process.env)) {
  if (/API_KEY|TOKEN|SECRET|PASSWORD/.test(key) && key !== "ARCANE_QA_NODE") {
    delete process.env[key];
  }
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

// Copy encrypted Local State + providers.json (+ search.json if present so web_search
// works when configured in the QA profile) without ever logging secrets.
function handoffCredentials(root) {
  const sourceProfile = path.resolve(root);
  const sourceProvidersPath = path.join(sourceProfile, "config", "providers.json");
  const config = JSON.parse(fs.readFileSync(sourceProvidersPath, "utf8"));
  const mixedDefaultProvider = config.providers?.some((row) => row.id === "deepseek" && row.apiKeyProtected)
    ? "deepseek"
    : "alibaba-token-plan";
  const providerId =
    providerArg ??
    config.selectedModel?.providerId ??
    (config.providers?.some((row) => row.id === mixedDefaultProvider)
      ? mixedDefaultProvider
      : config.providers?.[0]?.id ?? null);
  const provider = config.providers?.find((row) => row.id === providerId) ?? null;
  if (!provider) throw new Error(`Provider ${providerId} is not configured in ${sourceProfile}`);
  if (!provider.apiKeyProtected) {
    throw new Error(`Configured protected credential required for provider ${provider.id}`);
  }
  const modelId =
    modelArg ??
    (config.selectedModel?.providerId === provider.id ? config.selectedModel.modelId : null) ??
    (provider.id === "alibaba-token-plan" ? "qwen3.7-plus" : provider.models?.[0]?.id) ??
    null;
  if (!modelId) throw new Error(`No model selected for provider ${provider.id}; pass --model=<id>`);

  fs.mkdirSync(path.join(scratch, "config"), { recursive: true });
  fs.copyFileSync(path.join(sourceProfile, "Local State"), path.join(scratch, "Local State"));
  // Preserve all configured providers (e.g., arcane-spark / deepseek for SearchStore)
  // while pinning selectedModel to the benchmark target model.
  fs.writeFileSync(
    path.join(scratch, "config", "providers.json"),
    JSON.stringify({
      ...config,
      providers: Array.isArray(config.providers) ? config.providers : [provider],
      selectedModel: { providerId: provider.id, modelId },
    }),
  );

  const sourceSearchPath = path.join(sourceProfile, "config", "search.json");
  if (fs.existsSync(sourceSearchPath)) {
    fs.copyFileSync(sourceSearchPath, path.join(scratch, "config", "search.json"));
  }

  return { providerId: provider.id, modelId, baseUrl: provider.baseUrl ?? null };
}

const preloadedCredentials = qaRootArg ? handoffCredentials(qaRootArg) : null;

function extractMessageText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("");
}

function extractFinalAssistantText(host, streamedTexts) {
  try {
    const branch = host?.sessionManager?.getBranch?.();
    const msgs = Array.isArray(branch)
      ? branch.filter((e) => e?.type === "message").map((e) => e.message)
      : Array.isArray(host?.session?.messages)
        ? host.session.messages
        : [];
    const assistantTexts = msgs
      .filter((m) => m?.role === "assistant")
      .map((m) => extractMessageText(m).trim())
      .filter(Boolean);
    if (assistantTexts.length > 0) return assistantTexts.at(-1);
  } catch {
    /* fallback to streamedTexts */
  }
  const nonEmpty = streamedTexts.map((t) => t.trim()).filter(Boolean);
  return nonEmpty.at(-1) ?? "";
}

const ARM_ALLOWED_TOOLS = Object.freeze({
  arm0_prior_web: new Set(["web_search", "web_fetch"]),
  arm2_content_5e_fetch: new Set(["content_5e_fetch", "web_search", "web_fetch"]),
});

const FORBIDDEN_TOOLS = new Set([
  "powershell",
  "bash",
  "read",
  "write",
  "edit",
  "grep",
  "find",
  "ls",
]);

app.whenReady().then(async () => {
  let exitCode = 0;
  try {
    if (!qaRootArg || !preloadedCredentials) throw new Error("--qa-root is required for live worker execution");
    const credentials = preloadedCredentials;

    const {
      RULES_RULING_CASES,
      filterRulingCases,
      validateRulingCaseRubrics,
    } = await load(path.join(HERE, "rules-ruling-cases.mjs"));
    const {
      RULING_REPORT_SCHEMA,
      ARMS,
      buildInterleavedSchedule,
      summarizeRulingAbTrials,
      formatRulingAbMarkdownSummary,
    } = await load(path.join(HERE, "..", "run-rules-ruling-ab.mjs"));
    const { createTrialTraceRecorder } = await load(path.join(SHARED, "trace-recorder.mjs"));
    const { ProviderStore } = await load(path.join(MAIN_SRC, "providers.js"));
    const { SecretStorage } = await load(path.join(MAIN_SRC, "secret-storage.js"));
    const { SearchStore, DEEPSEEK_SEARCH_HOST } = await load(path.join(MAIN_SRC, "search", "store.js"));
    const { ensureRegionEnv } = await load(path.join(MAIN_SRC, "region.mjs"));
    const { configPath } = await load(path.join(MAIN_SRC, "config-dir.js"));
    const { AgentHost } = await load(path.join(MAIN_SRC, "agent-host.js"));
    const { ExecutionScheduler } = await load(path.join(MAIN_SRC, "scheduling", "execution-scheduler.js"));

    validateRulingCaseRubrics();
    const cases = filterRulingCases(RULES_RULING_CASES, casesArg);
    const caseById = new Map(cases.map((c) => [c.id, c]));
    const schedule = buildInterleavedSchedule({ cases, arms: ARMS, samples });

    const region = ensureRegionEnv();
    const secretStorage = new SecretStorage(safeStorage);
    const providerStore = new ProviderStore(configPath("providers.json"), () => {}, {}, secretStorage);
    const searchStore = new SearchStore(
      configPath("search.json"),
      () => {},
      secretStorage,
      { zaiBaseUrl: region.searchZaiBaseUrl, zaiSearchEngine: region.searchZaiEngine },
    );

    const searchDeps = {
      store: searchStore,
      spark: () => providerStore.credentialForProvider("arcane-spark"),
      ownChatKeys: () => ({
        deepseek: providerStore.credentialForHost(DEEPSEEK_SEARCH_HOST),
      }),
    };

    const gitCommit = (() => {
      try {
        return require("node:child_process")
          .execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" })
          .trim();
      } catch {
        return null;
      }
    })();

    const report = {
      schema: RULING_REPORT_SCHEMA,
      runId,
      status: "running",
      startedAt: new Date().toISOString(),
      finishedAt: null,
      reportPath,
      model: {
        providerId: credentials.providerId,
        modelId: credentials.modelId,
        baseUrl: credentials.baseUrl,
        thinking: thinkingOverride ?? "provider-default",
      },
      experiment: {
        arms: [...ARMS],
        totalCases: cases.length,
        cases: cases.map((c) => ({ id: c.id, group: c.group, title: c.title })),
        samplesPerCase: samples,
        totalScheduledTrials: schedule.length,
        concurrency,
        taskTimeoutMs,
        commit: gitCommit,
        webSearchConfigured: Boolean(
          searchStore.usable(searchDeps.spark(), searchDeps.ownChatKeys()),
        ),
      },
      trials: new Array(schedule.length).fill(null),
      summary: null,
    };
    saveReport(report);

    log(
      `[ruling-ab] starting ${runId} model=${credentials.providerId}/${credentials.modelId} cases=${cases.length} trials=${schedule.length} concurrency=${concurrency} webSearch=${report.experiment.webSearchConfigured}`,
    );

    const activeStates = new Set(["running", "queued", "waiting_user", "stopping"]);
    const waitForTerminal = (hostRef, timeoutMs) =>
      new Promise((resolve) => {
        let timer = null;
        const poll = setInterval(() => {
          const state = hostRef.task?.state;
          if (state && !activeStates.has(state)) {
            clearInterval(poll);
            if (timer) clearTimeout(timer);
            resolve({ timedOut: false });
          }
        }, 200);
        timer = setTimeout(() => {
          clearInterval(poll);
          resolve({ timedOut: true });
        }, timeoutMs);
      });

    const noopFoundryRuntime = {
      call: async () => {
        throw new Error("Foundry runtime is disabled in pure rules ruling benchmark");
      },
    };

    async function runSingleTrial(slot) {
      const { trialIndex, sample, caseId, arm } = slot;
      const testCase = caseById.get(caseId);
      const trialSlug = `${String(trialIndex).padStart(2, "0")}-s${sample}-${caseId}-${arm}`;
      const trialDir = artifactsRoot
        ? path.join(artifactsRoot, "trials", trialSlug)
        : path.join(scratch, "trials", trialSlug);
      const emptyCwd = path.join(trialDir, "empty-cwd");
      fs.mkdirSync(emptyCwd, { recursive: true });

      const tracePath = path.join(trialDir, "agent-trace.jsonl");
      const trial = {
        trialIndex,
        sample,
        caseId,
        group: testCase.group,
        title: testCase.title,
        arm,
        state: "running",
        ms: 0,
        turns: 0,
        activeTools: [],
        toolCalls: [],
        errorCount: 0,
        usage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, reasoningTokens: 0 },
        taskState: null,
        taskError: null,
        timedOut: false,
        answerText: "",
        evaluation: { passed: false, score: 0, checks: [] },
        tracePath,
      };
      report.trials[trialIndex] = trial;

      let host = null;
      let unsubscribeTrace = null;
      let unsubscribeText = null;
      const streamedTexts = [];

      try {
        const scheduler = new ExecutionScheduler({ capacity: 1 });
        host = new AgentHost({
          foundryRuntime: noopFoundryRuntime,
          getFoundryView: () => null,
          openFoundry: async () => ({
            ok: false,
            error: "Foundry panel is not available in pure D&D rules ruling mode",
          }),
          sendToRenderer: (event) => {
            if (event?.type === "task_state" && event.task) {
              trial.taskState = event.task.state;
            }
          },
          providerStore,
          runtimeReady: Promise.resolve({ nodeBinary: realNodeBinary }),
          profile: {
            mode: "prep",
            getCwd: () => emptyCwd,
            builtinTools: true,
            systemPrompt: "append",
            fence: true,
            skillPaths: [],
            getSkillPaths: () => [],
          },
          search: searchDeps,
          getPanelProfileId: () => "foundry",
          getLocale: () => "zh-CN",
          log() {},
          scheduler,
          taskStorageDir: path.join(trialDir, "tasks"),
          operationStorageDir: path.join(trialDir, "operations"),
        });

        await host.start({ fresh: true });
        if (thinkingOverride && typeof host.session.setThinkingLevel === "function") {
          host.session.setThinkingLevel(thinkingOverride);
        }

        // Strict arm tool isolation: disable ALL shell/file/Foundry/Map tools on both arms!
        const allowedSet = ARM_ALLOWED_TOOLS[arm];
        const registeredNames = host.session.getActiveToolNames();
        const filteredTools = registeredNames.filter((name) => allowedSet.has(name));
        host.session.setActiveToolsByName(filteredTools);
        trial.activeTools = host.session.getActiveToolNames();

        for (const activeName of trial.activeTools) {
          if (FORBIDDEN_TOOLS.has(activeName) || !allowedSet.has(activeName)) {
            throw new Error(`Tool isolation violation on ${arm}: unexpected active tool ${activeName}`);
          }
        }
        if (arm === "arm0_prior_web" && trial.activeTools.includes("content_5e_fetch")) {
          throw new Error("Tool isolation violation: content_5e_fetch active in arm0_prior_web");
        }
        if (arm === "arm2_content_5e_fetch" && !trial.activeTools.includes("content_5e_fetch")) {
          throw new Error("Tool registration missing: content_5e_fetch is not registered in AgentHost");
        }

        const recorder = createTrialTraceRecorder({ tracePath, experienceTargetMs: taskTimeoutMs });
        unsubscribeTrace = recorder.attach(host.session);
        unsubscribeText = host.session.subscribe((event) => {
          if (event?.type === "message_end" && event.message?.role === "assistant") {
            const txt = extractMessageText(event.message);
            if (txt) streamedTexts.push(txt);
          }
        });

        const started = performance.now();
        const submitted = host.submitInput(testCase.prompt);
        if (!submitted?.ok) {
          throw new Error(`submitInput rejected: ${submitted?.code ?? "unknown"}`);
        }

        const outcome = await waitForTerminal(host, taskTimeoutMs);
        if (outcome.timedOut) {
          trial.timedOut = true;
          try {
            await Promise.race([
              host.abort(),
              new Promise((resolve) => setTimeout(resolve, 5_000)),
            ]);
          } catch {
            /* best effort */
          }
        }

        trial.ms = Math.round(performance.now() - started);
        trial.taskState = host.task?.state ?? trial.taskState;
        trial.taskError = host.task?.error ? redact(host.task.error) : null;

        const metrics = recorder.summary({ ms: trial.ms });
        trial.turns = metrics.turns;
        trial.toolCalls = metrics.toolCalls;
        trial.errorCount = metrics.errorCount;
        trial.usage = metrics.usage;
        trial.thinking = host.session?.thinkingLevel ?? null;

        trial.answerText = redact(extractFinalAssistantText(host, streamedTexts));
        if (artifactsRoot) {
          fs.writeFileSync(path.join(trialDir, "answer.md"), `${trial.answerText}\n`);
        }
        trial.evaluation = testCase.evaluate(trial.answerText);
        trial.state = trial.timedOut ? "timed_out" : "completed";
      } catch (error) {
        trial.state = "failed";
        trial.taskError = redact(error?.message ?? String(error));
        trial.evaluation = { passed: false, score: 0, checks: [], error: trial.taskError };
      } finally {
        try { unsubscribeText?.(); } catch { /* ignore */ }
        try { unsubscribeTrace?.(); } catch { /* ignore */ }
        try { host?.dispose?.(); } catch { /* ignore */ }
      }

      const completedTrials = report.trials.filter(Boolean);
      report.summary = summarizeRulingAbTrials(completedTrials, cases);
      saveReport(report);

      const statusTag = trial.evaluation?.passed
        ? "PASS"
        : `FAIL(score=${(trial.evaluation?.score ?? 0).toFixed(2)}${trial.evaluation?.trapTriggered ? `,trap=${trial.evaluation.trapTriggered}` : ""})`;
      log(
        `[ruling-ab] [${trialIndex + 1}/${schedule.length}] ${caseId} (${arm}) -> ${statusTag} ms=${trial.ms} tools=${trial.toolCalls.length}`,
      );
    }

    // Worker pool with bounded `--concurrency`
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, schedule.length) }, async () => {
      while (true) {
        const nextIndex = cursor++;
        if (nextIndex >= schedule.length) break;
        await runSingleTrial(schedule[nextIndex]);
      }
    });
    await Promise.all(workers);

    report.finishedAt = new Date().toISOString();
    report.status = report.trials.some((t) => t?.state === "failed") ? "completed_with_errors" : "completed";
    report.summary = summarizeRulingAbTrials(report.trials.filter(Boolean), cases);
    saveReport(report);

    const md = formatRulingAbMarkdownSummary(report);
    log(`\n${md}\n\n[ruling-ab] report saved to ${reportPath}`);
  } catch (error) {
    exitCode = 1;
    console.error(`[ruling-ab] fatal: ${redact(error?.stack ?? error?.message ?? String(error))}`);
  } finally {
    if (!artifactsRoot) {
      try {
        fs.rmSync(scratch, { recursive: true, force: true });
      } catch {
        /* best effort cleanup */
      }
    }
    app.exit(exitCode);
  }
});
