// Electron headless worker for the CLI External-Agent benchmark track.
//
// Why Electron at all: we need the OS safeStorage key (Electron's encrypted
// "Local State") to open the user's ProviderStore credentials without ever
// exposing plaintext API keys to this process or to the child agent.
//
// What runs here (hidden, hardware acceleration disabled):
//   1. Copy the encrypted profile (Local State + config/providers.json) into a
//      scratch userData directory and instantiate the real ProviderStore with
//      SecretStorage(safeStorage); register it on the real Pi ModelRuntime.
//   2. For every trial: prepare an isolated workspace, stage the arm's CLI
//      skills into `.agents/skills/`, create `.bin/arcanedesk-cli(.cmd|.ps1)`
//      and `.bin/arcane-fvtt(.cmd|.ps1)` shims pointing to the arm's CLI entry,
//      create a clean Pi coding-agent session with ONLY coding tools
//      (powershell/bash, read, write, edit, grep, find, ls) and ZERO foundry_*
//      / map_* / browser_evaluate tools.
//   3. Drive setup -> agent prompt -> trace -> independent world verify ->
//      cleanup through the shared CDP facade (benchmark-shared/cdp-target.mjs),
//      falling back to an internal CDP client when the shared module is absent.
//   4. Emit an `arcane.dual-bench.v1` report with `track: "cli"`.
"use strict";

// Electron is only required at runtime inside the Electron process. Pure
// helpers (shims, skill staging, redaction, preamble) stay importable under
// plain Node for offline unit tests.
let electron = null;
try { electron = require("electron"); } catch { electron = null; }
const app = electron?.app ?? null;
const safeStorage = electron?.safeStorage ?? null;
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { pathToFileURL } = require("node:url");

const argValue = (name, fallback = null) => {
  const prefix = `--${name}=`;
  for (const arg of process.argv) if (arg.startsWith(prefix)) return arg.slice(prefix.length);
  return fallback;
};

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..", "..");
const REPORT_SCHEMA = "arcane.dual-bench.v1";
const DEFAULT_EXPERIENCE_TARGET_MS = 120_000;
const SECRET_PATTERN = /\b(?:sk-(?:(?:ant|proj|live|test)-)?[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[bp]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|hf_[A-Za-z0-9]{20,})\b|Bearer\s+(?!\[redacted\])[A-Za-z0-9._-]{16,}/g;

// ---------------------------------------------------------------------------
// Small shared helpers (kept local so the worker has zero runtime deps on
// sibling launcher modules; can also be required by offline tests).
// ---------------------------------------------------------------------------

function redactSecrets(value) {
  if (typeof value === "string") return value.replace(SECRET_PATTERN, "[redacted]");
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (/^(apiKey|secret|password|token|authorization)$/i.test(key)) out[key] = "[redacted]";
      else out[key] = redactSecrets(item);
    }
    return out;
  }
  return value;
}

function walkFiles(root) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  walk(root);
  return out;
}

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/**
 * Create `.bin/arcanedesk-cli` + `.bin/arcane-fvtt` shims for a trial workspace.
 * Windows gets `.cmd` and `.ps1` companions plus the POSIX shell script.
 */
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

function createCliShim({ workspace, cliBin, nodeBinary = resolveRealNodeBinary(), platform = process.platform }) {
  const binDir = path.join(workspace, ".bin");
  fs.mkdirSync(binDir, { recursive: true });
  const files = [];
  const posixPath = (value) => String(value).replace(/\\/g, "/");
  for (const name of ["arcanedesk-cli", "arcane-fvtt"]) {
    if (platform === "win32") {
      const cmdPath = path.join(binDir, `${name}.cmd`);
      fs.writeFileSync(cmdPath, `@echo off\r\n"${nodeBinary}" "${cliBin}" %*\r\n`, "utf8");
      files.push(cmdPath);
      const psPath = path.join(binDir, `${name}.ps1`);
      fs.writeFileSync(psPath, `& "${nodeBinary}" "${cliBin}" @args\r\n`, "utf8");
      files.push(psPath);
    }
    const shPath = path.join(binDir, name);
    fs.writeFileSync(shPath, `#!/bin/sh\nexec "${posixPath(nodeBinary)}" "${posixPath(cliBin)}" "$@"\n`, { encoding: "utf8", mode: 0o755 });
    try { fs.chmodSync(shPath, 0o755); } catch { /* best effort */ }
    files.push(shPath);
  }
  return { binDir, files };
}

/** Stage skill dirs into `<workspace>/.agents/skills/<name>/` (and `.dsh/skills/` + `.claude/skills/` when mirrorClaude=true), plus a minimal `.git` root marker so external CLI harnesses that walk up to `.git` stop at `<workspace>` instead of escaping into a parent repository. */
function stageSkills({ sources, workspace, mirrorClaude = false }) {
  const targetRoot = path.join(workspace, ".agents", "skills");
  fs.mkdirSync(targetRoot, { recursive: true });
  const claudeRoot = mirrorClaude ? path.join(workspace, ".claude", "skills") : null;
  const dshRoot = mirrorClaude ? path.join(workspace, ".dsh", "skills") : null;
  if (claudeRoot) fs.mkdirSync(claudeRoot, { recursive: true });
  if (dshRoot) fs.mkdirSync(dshRoot, { recursive: true });
  if (mirrorClaude) {
    const gitDir = path.join(workspace, ".git");
    fs.mkdirSync(gitDir, { recursive: true });
    const headFile = path.join(gitDir, "HEAD");
    if (!fs.existsSync(headFile)) fs.writeFileSync(headFile, "ref: refs/heads/main\n", "utf8");
  }
  const staged = [];
  for (const source of sources) {
    const dest = path.join(targetRoot, source.name);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.cpSync(source.dir, dest, { recursive: true });
    if (claudeRoot) {
      const claudeDest = path.join(claudeRoot, source.name);
      fs.rmSync(claudeDest, { recursive: true, force: true });
      fs.cpSync(source.dir, claudeDest, { recursive: true });
    }
    if (dshRoot) {
      const dshDest = path.join(dshRoot, source.name);
      fs.rmSync(dshDest, { recursive: true, force: true });
      fs.cpSync(source.dir, dshDest, { recursive: true });
    }
    for (const file of walkFiles(dest)) {
      staged.push({ name: source.name, path: path.relative(workspace, file).split(path.sep).join("/"), sha256: sha256File(file) });
    }
  }
  return { targetRoot, staged };
}

function resolveSkillSources(skillsDir) {
  const root = path.resolve(skillsDir);
  if (!fs.existsSync(root)) throw new Error(`Skills dir not found: ${root}`);
  const sources = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    if (!fs.existsSync(path.join(dir, "SKILL.md")) && !fs.existsSync(path.join(dir, "skill.md"))) continue;
    sources.push({ name: entry.name, dir });
  }
  sources.sort((a, b) => a.name.localeCompare(b.name));
  if (!sources.length) throw new Error(`No skill directories with SKILL.md under ${root}`);
  return sources;
}

function listRepoDefaultSkills() {
  const sources = [];
  const rootSkill = path.join(REPO_ROOT, "skills", "arcanedesk-cli");
  if (fs.existsSync(path.join(rootSkill, "SKILL.md"))) sources.push({ name: "arcanedesk-cli", dir: rootSkill });
  const cliSkills = path.join(REPO_ROOT, "packages", "fvtt-cli", "skills");
  if (fs.existsSync(cliSkills)) {
    for (const entry of fs.readdirSync(cliSkills, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(cliSkills, entry.name);
      if (!fs.existsSync(path.join(dir, "SKILL.md"))) continue;
      if (sources.some((s) => s.name === entry.name)) continue;
      sources.push({ name: entry.name, dir });
    }
  }
  sources.sort((a, b) => a.name.localeCompare(b.name));
  return sources;
}

function buildAgentEnv({ baseEnv = process.env, binDir, cdpPort, targetUrl, nodeBinary = resolveRealNodeBinary() }) {
  const env = { ...baseEnv };
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const existing = env[pathKey] ?? "";
  env[pathKey] = [binDir, ...String(existing).split(path.delimiter).filter(Boolean)].join(path.delimiter);
  env.ARCANE_FVTT_CDP_PORT = String(cdpPort);
  env.ARCANE_FVTT_TARGET_URL = String(targetUrl);
  env.ARCANE_FVTT_NODE = env.ARCANE_FVTT_NODE || nodeBinary;
  if (!env.ARCANE_MOD_INDEX_URL) {
    env.ARCANE_MOD_INDEX_URL = "https://arcane-package.oss-cn-beijing.aliyuncs.com/index.json";
  }
  const repoModManager = path.join(REPO_ROOT, "apps", "desktop", "skills", "prep", "arcane-fvtt-mods", "scripts", "mod-manager.mjs");
  if (!env.ARCANE_FVTT_MOD_MANAGER && fs.existsSync(repoModManager)) {
    env.ARCANE_FVTT_MOD_MANAGER = repoModManager;
  }
  env.ARCANE_TELEMETRY_DISABLED = "1";
  return env;
}

/** Resolve an arm's skill sources: explicit `skillsDir` override or repo defaults. */
function skillSourcesForArm(skillsDir) {
  return skillsDir ? resolveSkillSources(skillsDir) : listRepoDefaultSkills();
}

/** Neutral coding-agent preamble: no tool or world hints, no benchmark caseId or repo path leaks. */
function buildAgentPreamble({ targetUrl, cdpPort }) {
  return [
    "You are an external coding agent working in an isolated workspace.",
    "Use your standard coding tools (shell, read, write, edit, grep, find, ls) and any skills available in this workspace.",
    `The Foundry VTT target is already running at ${targetUrl} (CDP port ${cdpPort}); the relevant CLI environment variables are already set.`,
    "Complete the user's task on the live world, then reply with a short summary of what you changed.",
    "Never print API keys or secrets.",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Internal CDP fallback (used only when benchmark-shared/cdp-target.mjs is not
// present). Mirrors the shared facade shape: evaluate/describePage/close.
// ---------------------------------------------------------------------------

async function openFallbackCdpTarget({ port, host = "127.0.0.1", targetUrl }) {
  const listResponse = await fetch(`http://${host}:${port}/json/list`);
  if (!listResponse.ok) throw new Error(`CDP /json/list failed on ${host}:${port}: HTTP ${listResponse.status}`);
  const targets = (await listResponse.json()).filter((t) => t.type === "page" && t.webSocketDebuggerUrl);
  const match = targets.find((t) => t.url === targetUrl)
    ?? targets.find((t) => { try { const a = new URL(t.url); const b = new URL(targetUrl); return a.origin === b.origin && a.pathname.replace(/\/+$/, "") === b.pathname.replace(/\/+$/, ""); } catch { return false; } })
    ?? (targets.length === 1 ? targets[0] : null);
  if (!match) throw new Error(`No CDP page target matches ${targetUrl}`);
  const socket = new WebSocket(match.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("CDP WebSocket connect timed out")), 10_000);
    socket.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("CDP WebSocket connection failed")); }, { once: true });
  });
  const pending = new Map();
  let seq = 0;
  let closed = false;
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(typeof event.data === "string" ? event.data : Buffer.from(event.data).toString("utf8"));
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) entry.reject(new Error(redactSecrets(message.error.message ?? "CDP error")));
    else entry.resolve(message.result ?? {});
  });
  const send = (method, params = {}, timeoutMs = 60_000) => new Promise((resolve, reject) => {
    if (closed) return reject(new Error("CDP closed"));
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP ${method} timed out`)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
  async function evaluate(expression, { timeoutMs = 60_000, guard = null } = {}) {
    const script = guard ? `{${guard}}\n${expression}` : expression;
    const result = await send("Runtime.evaluate", { expression: script, returnByValue: true, awaitPromise: true }, timeoutMs);
    if (result.exceptionDetails) {
      const details = result.exceptionDetails;
      throw new Error(redactSecrets(details.exception?.description ?? details.exception?.value ?? details.text ?? "page evaluation failed"));
    }
    return result.result?.value;
  }
  async function describePage() {
    return evaluate(`(() => { const g = globalThis.game; return { url: location.href, ready: Boolean(g?.ready), isGM: Boolean(g?.user?.isGM), worldId: g?.world?.id ?? null }; })()`);
  }
  return {
    host, port, url: match.url, targetId: match.id ?? null, profile: "foundry",
    evaluate, describePage,
    close() { if (closed) return; closed = true; for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error("CDP closed")); } pending.clear(); try { socket.close(); } catch { /* best effort */ } },
  };
}

// ---------------------------------------------------------------------------
// Trace recorder fallback (used only when benchmark-shared/trace-recorder.mjs
// is not present). Produces the same trial shape as the shared recorder.
// ---------------------------------------------------------------------------

function createFallbackTraceRecorder({ tracePath = null, track = "cli" } = {}) {
  const started = performance.now();
  let sequence = 0;
  let assistantTurns = 0;
  const toolCalls = [];
  const skillReads = new Set();
  const cliCommands = [];
  const usage = { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, reasoningTokens: 0 };
  const SKILL_FILE_PATTERN = /(?:^|[\\/])(SKILL\.md|references[\\/][^\\/]+\.md)$/i;
  const CLI_PATTERN = /(?:^|[\s"'`(])(?:\.\/|[\w./\\:-]*[\\/])?(?:arcanedesk-cli|arcane-fvtt)(?:\.(?:cmd|ps1|exe))?(?=\s|$)/i;
  if (tracePath) { try { fs.mkdirSync(path.dirname(tracePath), { recursive: true }); fs.writeFileSync(tracePath, ""); } catch { /* best effort */ } }
  const append = (line) => { if (!tracePath) return; try { fs.appendFileSync(tracePath, `${line}\n`); } catch { /* best effort */ } };
  function record(event) {
    if (!event || typeof event !== "object") return;
    let data = null;
    if (event.type === "tool_execution_start") {
      const args = event.args ?? {};
      const skillPath = typeof args.path === "string" && SKILL_FILE_PATTERN.test(args.path) ? args.path.replace(/\\/g, "/") : null;
      if (skillPath) skillReads.add(skillPath);
      const command = typeof args.command === "string" ? args.command : "";
      if (command && CLI_PATTERN.test(command)) {
        for (const line of command.split(/\r?\n/)) {
          const trimmed = line.trim().replace(/^(?:PS[^>]*>|\$|>)\s+/i, "");
          if (CLI_PATTERN.test(trimmed)) cliCommands.push(redactSecrets(trimmed));
        }
      }
      toolCalls.push({ name: event.toolName ?? "unknown", callId: event.toolCallId ?? null, ms: null, isError: null, status: null, code: null, resultBytes: 0, startedAt: performance.now() });
      data = { toolCallId: event.toolCallId, toolName: event.toolName, args: event.args };
    } else if (event.type === "tool_execution_end") {
      const call = [...toolCalls].reverse().find((item) => item.callId === event.toolCallId && item.ms === null) ?? null;
      if (call) {
        call.ms = performance.now() - call.startedAt;
        call.isError = Boolean(event.isError);
        call.status = event.result?.details?.status ?? null;
        call.code = event.result?.details?.code ?? null;
        call.resultBytes = Buffer.byteLength(JSON.stringify(event.result ?? null));
      }
      data = { toolCallId: event.toolCallId ?? null, toolName: event.toolName ?? call?.name ?? "unknown", isError: Boolean(event.isError), result: event.result };
    } else if (event.type === "message_end") {
      const message = event.message;
      if (message?.role === "assistant") {
        assistantTurns += 1;
        if (message.usage) {
          usage.inputTokens += Number(message.usage.input ?? message.usage.inputTokens ?? 0) || 0;
          usage.cacheReadTokens += Number(message.usage.cacheRead ?? message.usage.cacheReadTokens ?? 0) || 0;
          usage.outputTokens += Number(message.usage.output ?? message.usage.outputTokens ?? 0) || 0;
          usage.reasoningTokens += Number(message.usage.reasoning ?? message.usage.reasoningTokens ?? 0) || 0;
        }
      }
      data = { message };
    } else if (event.type === "agent_start" || event.type === "agent_end") {
      data = {};
    } else return;
    append(JSON.stringify(redactSecrets({ sequence: sequence++, elapsedMs: performance.now() - started, type: event.type, ...data })));
  }
  function summary({ ms } = {}) {
    const elapsed = Number.isFinite(ms) ? ms : performance.now() - started;
    const calls = toolCalls.map(({ startedAt: _s, ...rest }) => ({ ...rest, ms: rest.ms == null ? null : Number(rest.ms.toFixed(2)) }));
    return {
      type: "trial",
      track: "cli",
      ms: elapsed,
      turns: assistantTurns,
      toolCalls: calls,
      skillReads: [...skillReads],
      cliCommands: [...cliCommands],
      errorCount: calls.filter((c) => c.isError === true).length,
      indeterminateCount: calls.filter((c) => c.status === "indeterminate").length,
      usage: { ...usage },
      tracePath,
    };
  }
  return { record, attach: (session) => session.subscribe((e) => { try { record(e); } catch { /* never break trial */ } }), summary };
}

// ---------------------------------------------------------------------------
// Suite loading fallback for the worker (uses benchmark-shared when present).
// ---------------------------------------------------------------------------

async function loadSuiteShared({ suiteName, runId }) {
  const sharedUrl = pathToFileURL(path.join(__dirname, "..", "benchmark-shared", "suite-contract.mjs")).href;
  let shared = null;
  try { shared = await import(sharedUrl); } catch { shared = null; }
  if (!shared?.loadSuite) return null;
  return shared.loadSuite(suiteName, { runId });
}

function normalizeSuiteSpec(spec) {
  const raw = Array.isArray(spec?.cases) ? spec.cases : [];
  return {
    name: spec?.name ?? "inline",
    description: spec?.description ?? "",
    cases: raw.map((entry, index) => {
      const item = typeof entry === "string" ? { id: entry } : entry;
      if (!item || typeof item.id !== "string") throw new Error(`suite case[${index}] missing id`);
      return item;
    }),
  };
}

async function loadSuiteForWorker({ suiteName, runId }) {
  const shared = await loadSuiteShared({ suiteName, runId });
  if (shared) return shared;
  const isJson = /\.json$/i.test(String(suiteName));
  const resolved = path.resolve(String(suiteName));
  if ((/[\\/]/.test(String(suiteName)) || fs.existsSync(resolved)) && fs.existsSync(resolved)) {
    if (isJson) return normalizeSuiteSpec(JSON.parse(fs.readFileSync(resolved, "utf8")));
    throw new Error(`Suite ${resolved} needs benchmark-shared/suite-contract.mjs to load non-JSON suites in the worker`);
  }
  if (String(suiteName).startsWith("{")) {
    return normalizeSuiteSpec(JSON.parse(String(suiteName)));
  }
  throw new Error(`Unknown suite ${JSON.stringify(suiteName)}; benchmark-shared/suite-contract.mjs is required for built-in suites`);
}

// ---------------------------------------------------------------------------
// ProviderStore + ModelRuntime (encrypted credential handoff, no key leaks)
// ---------------------------------------------------------------------------

async function prepareEncryptedProvider({ qaRoot, providerArg, modelArg, scratch: prestagedScratch = null }) {
  const scratch = prestagedScratch ?? fs.mkdtempSync(path.join(os.tmpdir(), "arcane-cli-bench-"));
  const providersPath = path.join(qaRoot, "config", "providers.json");
  if (!fs.existsSync(providersPath)) throw new Error(`Missing provider config: ${providersPath}`);
  const source = JSON.parse(fs.readFileSync(providersPath, "utf8"));
  const providers = Array.isArray(source.providers) ? source.providers : [];
  if (!providers.length) throw new Error(`No providers configured in ${providersPath}`);
  const selected = source.selectedModel ?? source.defaultModel ?? null;
  const providerId = providerArg || selected?.providerId || providers[0].id;
  const row = providers.find((p) => p.id === providerId);
  if (!row) throw new Error(`Provider ${providerId} is not configured in ${qaRoot}`);
  if (!row.apiKeyProtected) throw new Error(`Provider ${providerId} has no encrypted apiKeyProtected credential`);
  const modelId = modelArg || (selected?.providerId === row.id ? selected.modelId : null) || row.models?.[0]?.id;
  if (!modelId) throw new Error(`No model selected for provider ${providerId}; pass --model=<id>`);
  const localState = path.join(qaRoot, "Local State");
  if (!fs.existsSync(localState)) throw new Error(`Missing encrypted "Local State" in ${qaRoot}`);
  fs.mkdirSync(path.join(scratch, "config"), { recursive: true });
  fs.copyFileSync(localState, path.join(scratch, "Local State"));
  fs.writeFileSync(path.join(scratch, "config", "providers.json"), JSON.stringify({
    providers: [row],
    selectedModel: { providerId, modelId },
  }));
  // ProviderStore + SecretStorage read from the scratch copy *before* Electron
  // moves userData, then stay in memory for the whole run.
  const providersModule = await import(pathToFileURL(path.join(REPO_ROOT, "apps", "desktop", "src", "main", "providers.js")).href);
  const secretModule = await import(pathToFileURL(path.join(REPO_ROOT, "apps", "desktop", "src", "main", "secret-storage.js")).href);
  const store = new providersModule.ProviderStore(
    path.join(scratch, "config", "providers.json"),
    () => {},
    {},
    new secretModule.SecretStorage(safeStorage),
  );
  const resolvedProvider = store.data.providers.find((p) => p.id === providerId);
  if (!resolvedProvider) throw new Error(`Provider ${providerId} failed to load from ProviderStore`);
  if (!resolvedProvider.apiKey) throw new Error(`Protected credential could not be opened for provider ${providerId}`);
  return {
    scratch,
    store,
    providerId,
    modelId,
    apiKey: resolvedProvider.apiKey,
    baseUrl: resolvedProvider.baseUrl ?? null,
    api: resolvedProvider.api ?? "openai-completions",
    providerName: resolvedProvider.name ?? providerId,
  };
}

function resolveDshBinary() {
  const cmd = process.platform === "win32" ? "where.exe" : "which";
  const candidates = process.platform === "win32" ? ["dsh.cmd", "dsh.exe", "dsh"] : ["dsh"];
  for (const name of candidates) {
    try {
      const out = require("node:child_process").execFileSync(cmd, [name], { encoding: "utf8", windowsHide: true });
      const first = out.split(/\r?\n/).map((s) => s.trim()).find((s) => s && fs.existsSync(s));
      if (first) return first;
    } catch { /* try next */ }
  }
  throw new Error("Local dsh CLI binary was not found on PATH");
}

function runDshHeadlessSession({
  workspace,
  trialDir,
  prompt,
  env,
  provider,
  thinking,
  taskTimeoutMs,
  trace,
}) {
  const { spawn, spawnSync } = require("node:child_process");
  const dshBin = resolveDshBinary();
  const dshProvider = provider.providerId === "deepseek" ? "deepseek-official" : provider.providerId;
  const effortMap = { off: "off", low: "low", medium: "high", high: "high", max: "max" };
  const reasoningEffort = thinking && effortMap[thinking] ? effortMap[thinking] : undefined;
  const patchEntries = [
    {
      id: "agent-default-model",
      config: {
        provider: dshProvider,
        model: provider.modelId,
        ...(reasoningEffort ? { reasoningEffort } : {}),
      },
    },
  ];
  const patchPath = path.join(trialDir, "dsh-model-patch.json");
  fs.writeFileSync(patchPath, `${JSON.stringify(patchEntries, null, 2)}\n`, "utf8");

  const dshEnv = { ...env };
  const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), "arcane-cli-home-"));
  dshEnv.DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  dshEnv.DSH_AGENTS_HOME = path.join(workspace, ".agents");
  dshEnv.USERPROFILE = isolatedHome;
  dshEnv.HOME = isolatedHome;
  if (dshProvider === "deepseek-official" && provider.apiKey) {
    dshEnv.DEEPSEEK_API_KEY = provider.apiKey;
  } else if (provider.apiKey) {
    dshEnv.QWEN_API_KEY = provider.apiKey;
    dshEnv.OPENAI_API_KEY = provider.apiKey;
  }

  const args = [
    "--profile", "headless",
    "--patch", patchPath,
    "--json",
    "--permission-mode", "danger-full-access",
    "--approval-policy", "never",
    "-",
  ];

  const isCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(dshBin);
  const spawnCmd = isCmd ? (process.env.ComSpec || "cmd.exe") : dshBin;
  const spawnArgs = isCmd ? ["/d", "/s", "/c", `"${dshBin}" ${args.map((a) => (a.includes(" ") ? `"${a}"` : a)).join(" ")}`] : args;

  return new Promise((resolve) => {
    trace.record({ type: "agent_start" });
    const child = spawn(spawnCmd, spawnArgs, {
      cwd: workspace,
      env: dshEnv,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: isCmd,
    });

    let timedOut = false;
    let stderrBuf = "";
    let stdoutRemainder = "";
    let candidateText = "";
    let terminalError = null;
    let sawTerminal = false;
    const toolNameById = new Map();

    const killTree = () => {
      if (!child.pid) return;
      if (process.platform === "win32") {
        try { spawnSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], { windowsHide: true }); } catch {}
      } else {
        try { child.kill("SIGKILL"); } catch {}
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, taskTimeoutMs);

    const handleDshEvent = (ev) => {
      if (!ev || typeof ev !== "object") return;
      const t = ev.type;
      if (t === "tool_call" || t === "tool/call") {
        const id = ev.id || ev.callId || ev.toolCallId || `dsh_call_${toolNameById.size + 1}`;
        const name = ev.name || ev.tool || ev.toolName || "tool";
        const rawArgs = ev.input ?? ev.args ?? ev.arguments ?? {};
        toolNameById.set(id, name);
        trace.record({ type: "tool_execution_start", toolCallId: id, toolName: name, args: rawArgs });
        candidateText = "";
      } else if (t === "tool_result" || t === "tool/result") {
        const id = ev.id || ev.callId || ev.toolCallId || null;
        const name = ev.name || ev.tool || ev.toolName || toolNameById.get(id) || "tool";
        const isError = Boolean(ev.isError || ev.is_error || ev.error);
        const out = ev.error ?? ev.output ?? ev.result ?? ev.content ?? null;
        trace.record({
          type: "tool_execution_end",
          toolCallId: id,
          toolName: name,
          isError,
          result: typeof out === "object" && out !== null ? out : { content: out },
        });
      } else if (t === "text" || t === "message" || t === "assistant_message" || t === "assistant/message") {
        if (typeof ev.delta === "string") candidateText += ev.delta;
        else {
          for (const k of ["text", "result", "response", "answer", "output", "content"]) {
            if (typeof ev[k] === "string") { candidateText = ev[k]; break; }
          }
        }
      } else if (t === "error") {
        terminalError = ev.message || ev.error?.message || ev.error || "dsh stream error";
      } else if (t === "final" || t === "result" || t === "done" || t === "turn/end") {
        sawTerminal = true;
        if (ev.isError || ev.is_error || ev.reason?.kind === "error" || ev.error) {
          terminalError = ev.error?.message || ev.error || ev.reason?.message || ev.message || "dsh terminal error";
        }
        let finalReply = candidateText;
        for (const k of ["text", "result", "response", "answer", "output", "content"]) {
          if (typeof ev[k] === "string" && ev[k].trim()) { finalReply = ev[k]; break; }
        }
        trace.record({
          type: "message_end",
          message: {
            role: "assistant",
            content: [{ type: "text", text: finalReply || "" }],
            usage: ev.usage ?? null,
          },
        });
      }
    };

    child.stdout.on("data", (chunk) => {
      stdoutRemainder += chunk.toString("utf8");
      let nl;
      while ((nl = stdoutRemainder.indexOf("\n")) !== -1) {
        const line = stdoutRemainder.slice(0, nl).trim();
        stdoutRemainder = stdoutRemainder.slice(nl + 1);
        if (!line || !line.startsWith("{")) continue;
        try { handleDshEvent(JSON.parse(line)); } catch { /* ignore non-json line */ }
      }
    });

    child.stderr.on("data", (chunk) => {
      if (stderrBuf.length < 16_384) stderrBuf += chunk.toString("utf8");
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      trace.record({ type: "agent_end" });
      resolve({ timedOut, error: redactSecrets(err?.message ?? String(err)) });
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      const tail = stdoutRemainder.trim();
      if (tail.startsWith("{")) {
        try { handleDshEvent(JSON.parse(tail)); } catch {}
      }
      if (!sawTerminal && candidateText) {
        trace.record({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: candidateText }] },
        });
      }
      trace.record({ type: "agent_end" });
      if (timedOut) {
        resolve({ timedOut: true, error: "task timeout" });
      } else if (terminalError) {
        resolve({ timedOut: false, error: redactSecrets(String(terminalError)) });
      } else if (code !== 0 && !sawTerminal) {
        resolve({ timedOut: false, error: redactSecrets(`dsh exited with code ${code}: ${stderrBuf.slice(-500)}`) });
      } else {
        resolve({ timedOut: false, error: null });
      }
    });

    try {
      child.stdin.write(prompt, "utf8");
      child.stdin.end();
    } catch { /* ignore broken pipe */ }
  });
}

/**
 * Build a Pi coding-agent session with ONLY standard coding tools. There are
 * deliberately NO foundry_* / map_* / browser_evaluate tools here: the external
 * agent can only affect the world through the CLI on PATH + workspace skills.
 */
async function createCliCodingSession({
  pi,
  workspace,
  agentDir,
  model,
  modelRuntime,
  skillsDir,
  preamble,
}) {
  const cwd = workspace;
  const { createAgentSession, DefaultResourceLoader, SessionManager, getAgentDir } =
    pi ?? await import("@earendil-works/pi-coding-agent");
  const piDir = agentDir ?? getAgentDir();
  // Loader discovers `<workspace>/.agents/skills/**` natively (plus any explicit
  // additional skill dirs). The append preamble is neutral environment facts.
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: piDir,
    appendSystemPromptOverride: () => [preamble].filter(Boolean),
    additionalSkillPaths: skillsDir ? [skillsDir] : [],
  });
  await loader.reload();
  const sessionManager = SessionManager.create(cwd, path.join(workspace, ".sessions"));
  const { session } = await createAgentSession({
    cwd,
    agentDir: piDir,
    model,
    modelRuntime,
    resourceLoader: loader,
    sessionManager,
    // Register the standard coding built-ins via the SDK default (noTools unset).
  });
  const activeTools = session.getActiveToolNames?.() ?? [];
  const forbidden = activeTools.filter((name) => /^(foundry_|map_|browser_evaluate)/.test(name));
  if (forbidden.length) {
    throw new Error(`CLI track must not expose App tools; got: ${forbidden.join(", ")}`);
  }
  return { session, loader, sessionManager };
}

// ---------------------------------------------------------------------------
// Live orchestration
// ---------------------------------------------------------------------------

/**
 * Build the flat trial-evidence arguments shared by both tracks. Exported so
 * offline tests can drive the exact same shape the worker writes.
 */
function buildTrialEvidence({
  trialDir, runId, arm, sample, testCase, prompt, contextEnvelope, tracePath,
  metrics, worldDiff, fsDiff, screenshotPath, verified,
}) {
  return {
    trialDir,
    runId,
    track: "cli",
    arm,
    sample,
    caseSpec: {
      id: testCase.id,
      description: testCase.description ?? "",
      category: testCase.category ?? null,
      grading: testCase.grading ?? (typeof testCase.verify === "function" ? "deterministic" : "smart-judge"),
      rubric: testCase.rubric ?? [],
      tags: testCase.tags ?? [],
    },
    prompt,
    contextEnvelope,
    tracePath,
    runtimeMetrics: metrics,
    worldDiff,
    fsDiff,
    screenshotPath,
    verified,
  };
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function buildReportPlaceholder(config) {
  const arms = Array.isArray(config.arms) && config.arms.length
    ? config.arms
    : ((config.baselineCliBin || config.baselineSkillsDir) ? ["baseline", "candidate"] : ["candidate"]);
  const inputs = {
    cli: { candidate: { path: config.cliBin, sha256: sha256File(config.cliBin) } },
    skills: { candidate: { dirs: skillSourcesForArm(config.skillsDir).map((s) => s.name) } },
  };
  if (config.baselineCliBin) inputs.cli.baseline = { path: config.baselineCliBin, sha256: sha256File(config.baselineCliBin) };
  if (config.baselineSkillsDir) inputs.skills.baseline = { dirs: skillSourcesForArm(config.baselineSkillsDir).map((s) => s.name) };
  let commit = null;
  try { commit = require("node:child_process").execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { commit = null; }
  return {
    schema: REPORT_SCHEMA,
    runId: config.runId,
    track: "cli",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    status: "running",
    model: { providerId: null, modelId: config.model, baseUrl: null, thinking: config.thinking },
    target: { url: config.targetUrl, cdpPort: config.cdpPort, profile: "foundry", worldId: null },
    experiment: {
      suite: config.suite,
      cases: [],
      arms,
      samplesPerCase: config.samples,
      taskTimeoutMs: config.taskTimeoutMs,
      experienceTargetMs: DEFAULT_EXPERIENCE_TARGET_MS,
      commit,
      inputs,
      artifactsDir: config.artifactsDir ?? null,
    },
    trials: [],
  };
}

async function runLive(config, prestagedScratch = null) {
  if (!app || !safeStorage) throw new Error("headless-cli-eval.cjs must run inside Electron (app/safeStorage unavailable)");
  for (const key of Object.keys(process.env)) {
    if (/API_KEY|TOKEN|SECRET|PASSWORD/.test(key)) delete process.env[key];
  }
  process.env.ARCANE_TELEMETRY_DISABLED = "1";

  const report = await buildReportPlaceholder(config);
  const save = () => { try { fs.mkdirSync(path.dirname(config.out), { recursive: true }); fs.writeFileSync(config.out, `${JSON.stringify(redactSecrets(report), null, 2)}\n`); } catch { /* best effort */ } };

  const provider = await prepareEncryptedProvider({ qaRoot: config.qaRoot, providerArg: config.provider, modelArg: config.model, scratch: prestagedScratch });
  report.model = { providerId: provider.providerId, modelId: provider.modelId, baseUrl: provider.baseUrl, thinking: config.thinking };

  // Real ModelRuntime + ProviderStore registration (same as production App).
  const pi = await import("@earendil-works/pi-coding-agent");
  const { ModelRuntime, SessionManager } = pi;
  const agentDir = path.join(provider.scratch, "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath: path.join(agentDir, "models.json"),
  });
  provider.store.applyToRuntime(modelRuntime);
  const model = modelRuntime.getModel(provider.providerId, provider.modelId);
  if (!model) throw new Error(`Model ${provider.providerId}/${provider.modelId} not found in ModelRuntime`);

  // Connect to the external target CDP endpoint (benchmark-shared when present).
  const sharedCdpUrl = pathToFileURL(path.join(__dirname, "..", "benchmark-shared", "cdp-target.mjs")).href;
  let sharedCdp = null;
  try { sharedCdp = await import(sharedCdpUrl); } catch { sharedCdp = null; }
  const cdp = sharedCdp?.openCdpTarget
    ? await sharedCdp.openCdpTarget({ port: config.cdpPort, targetUrl: config.targetUrl })
    : await openFallbackCdpTarget({ port: config.cdpPort, targetUrl: config.targetUrl });
  const pageInfo = cdp.describePage ? await cdp.describePage() : null;
  if (pageInfo) {
    report.target.worldId = pageInfo.worldId ?? null;
    report.target.profile = pageInfo.profile ?? "foundry";
  }

  // Load suite through the shared contract.
  const suite = await loadSuiteForWorker({ suiteName: config.suite, runId: config.runId });
  const cases = suite.cases ?? [];
  const wanted = config.cases ? new Set(String(config.cases).split(",").map((s) => s.trim()).filter(Boolean)) : null;
  const selectedCases = wanted ? cases.filter((c) => wanted.has(c.id)) : cases;
  if (!selectedCases.length) throw new Error(`Suite ${suite.name} has no selected cases`);
  report.experiment.suite = suite.name ?? config.suite;
  report.experiment.cases = selectedCases.map((c) => c.id);
  save();

  // Trace recorder (shared when present; fallback otherwise).
  const sharedTraceUrl = pathToFileURL(path.join(__dirname, "..", "benchmark-shared", "trace-recorder.mjs")).href;
  let sharedTrace = null;
  try { sharedTrace = await import(sharedTraceUrl); } catch { sharedTrace = null; }
  const createTrace = sharedTrace?.createTrialTraceRecorder ?? createFallbackTraceRecorder;

  // Ground-truth evidence harvester (shared when present; graceful no-op otherwise).
  let sharedEvidence = null;
  try { sharedEvidence = await import(pathToFileURL(path.join(__dirname, "..", "benchmark-shared", "evidence-harvester.mjs")).href); } catch { sharedEvidence = null; }
  const harvester = sharedEvidence ?? {
    captureWorldSnapshot: async () => ({ available: false, pageKind: "non-world", collections: {}, packs: [], builderSources: null }),
    diffWorldSnapshots: () => null,
    captureFilesystemSnapshot: () => ({ capturedAt: new Date().toISOString(), roots: [] }),
    diffFilesystemSnapshots: () => null,
    buildContextEnvelope: (value) => value,
    writeTrialEvidenceBundle: null,
  };

  const runIdTag = config.runId.split("-").at(-1) ?? "run";
  const arms = report.experiment.arms;
  const sampleCount = report.experiment.samplesPerCase;
  const cliForArm = (arm) => (arm === "baseline" ? config.baselineCliBin : config.cliBin);
  const skillsForArm = (arm) => (arm === "baseline" ? config.baselineSkillsDir : config.skillsDir);
  const resolveSandboxRoots = (testCase, fixture, ctx) => {
    const roots = [{ label: "workspace", dir: workspaceOf(ctx) }];
    try {
      const fromCase = typeof testCase.sandboxRoots === "function" ? testCase.sandboxRoots(fixture, ctx) : testCase.sandboxRoots;
      if (Array.isArray(fromCase)) roots.push(...fromCase);
    } catch { /* best effort */ }
    if (Array.isArray(fixture?.sandboxRoots)) roots.push(...fixture.sandboxRoots);
    return roots;
  };
  function workspaceOf(ctx) { return ctx.workspace ?? path.join(ctx.trialDir, "workspace"); }

  for (let sample = 0; sample < sampleCount; sample += 1) {
    const armOrder = sample % 2 ? [...arms].reverse() : arms;
    for (const testCase of selectedCases) {
      for (const arm of armOrder) {
        const label = `CB${runIdTag}-${sample}-${testCase.id}`;
        const trialDir = config.artifactsDir
          ? path.join(config.artifactsDir, "trials", `${sample}-${testCase.id}-${arm}`)
          : path.join(config.workRoot, config.runId, `${sample}-${testCase.id}-${arm}`);
        fs.mkdirSync(trialDir, { recursive: true });
        // Place the agent's cwd in os.tmpdir() (outside --artifacts-dir / arcane-bench)
        // so `pwd` and parent-directory walks never leak the benchmark repository path or task.json.
        const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "arcane-cli-ws-"));
        const ctx = {
          runId: config.runId, sample, arm, caseId: testCase.id, label,
          trialDir, workspace, experienceTargetMs: DEFAULT_EXPERIENCE_TARGET_MS,
        };
        const trial = {
          sample, caseId: testCase.id, arm, track: "cli", state: "prepared", ms: null,
          withinExperienceTarget: false, verified: null, success: false, turns: 0, toolCalls: [],
          skillReads: [], cliCommands: [], errorCount: 0, indeterminateCount: 0,
          usage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, reasoningTokens: 0 },
          tracePath: path.join(trialDir, "agent-trace.jsonl"),
          gradingMode: typeof testCase.verify === "function" ? (testCase.grading ?? "deterministic") : (testCase.grading ?? "smart-judge"),
          evidenceBundlePath: null, evidenceDiffSummary: null,
        };
        report.trials.push(trial);
        save();

        const fixture = await testCase.setup(cdp, ctx);
        const prompt = [
          buildAgentPreamble({ targetUrl: config.targetUrl, cdpPort: config.cdpPort, runId: config.runId, caseId: testCase.id, arm }),
          "",
          testCase.buildPrompt ? testCase.buildPrompt(fixture, ctx) : "",
        ].join("\n");

        // Stage arm assets (skills + shim) and environment for this trial BEFORE capturing beforeFs
        // so fsDiff reflects only changes made by the agent itself.
        const useDsh = String(config.harness || "pi").toLowerCase() === "dsh";
        const sources = skillSourcesForArm(skillsForArm(arm));
        const staged = stageSkills({ sources, workspace, mirrorClaude: useDsh });
        trial.skillsStaged = staged.staged.map((f) => f.path);
        const shim = createCliShim({ workspace, cliBin: cliForArm(arm) });
        trial.shimDir = path.relative(workspace, shim.binDir).split(path.sep).join("/");

        // Ground-truth "before" snapshot: world documents + workspace files.
        const beforeWorld = await harvester.captureWorldSnapshot(cdp);
        const beforeFs = harvester.captureFilesystemSnapshot(resolveSandboxRoots(testCase, fixture, ctx));

        const previousEnv = { ...process.env };
        const agentEnv = buildAgentEnv({
          baseEnv: previousEnv, binDir: shim.binDir, cdpPort: config.cdpPort, targetUrl: config.targetUrl,
        });

        const trace = createTrace({ tracePath: trial.tracePath, experienceTargetMs: DEFAULT_EXPERIENCE_TARGET_MS });
        let session = null;
        let unsubscribe = null;
        let timer = null;
        let hardTimer = null;
        const preamble = buildAgentPreamble({ targetUrl: config.targetUrl, cdpPort: config.cdpPort, runId: config.runId, caseId: testCase.id, arm });
        let contextEnvelope = null;
        if (useDsh) {
          trial.harness = "dsh";
          trial.activeTools = ["pwsh", "read", "write", "edit", "glob", "grep", "skill"];
          trial.thinking = config.thinking ?? "inherit";
          contextEnvelope = harvester.buildContextEnvelope({
            runId: config.runId,
            track: "cli",
            arm,
            armConfig: { harness: "dsh", cliBin: cliForArm(arm), skillsDir: skillsForArm(arm) ?? "repo-defaults", thinking: config.thinking ?? null },
            sample,
            caseId: testCase.id,
            label,
            prompt,
            category: testCase.category ?? null,
            tags: testCase.tags ?? [],
            activeTools: trial.activeTools,
            skillsDir: skillsForArm(arm) ?? "repo-defaults",
            skillsStaged: trial.skillsStaged,
            preamble,
            thinking: trial.thinking,
            targetProfile: report.target.profile,
            targetUrl: config.targetUrl,
            worldId: report.target.worldId,
            model: report.model,
            commit: report.experiment.commit,
            trialDir,
            cliBin: cliForArm(arm),
            baselineCliBin: config.baselineCliBin ?? null,
            baselineSkillsDir: config.baselineSkillsDir ?? null,
          });
          const started = performance.now();
          const dshOutcome = await runDshHeadlessSession({
            workspace,
            trialDir,
            prompt,
            env: agentEnv,
            provider,
            thinking: config.thinking,
            taskTimeoutMs: config.taskTimeoutMs,
            trace,
          });
          trial.ms = Math.round(performance.now() - started);
          if (dshOutcome.timedOut) {
            trial.state = "timeout";
            trial.error = "task timeout";
          } else if (dshOutcome.error) {
            trial.state = "failed";
            trial.error = dshOutcome.error;
          } else {
            trial.state = "completed";
          }
        } else {
          Object.assign(process.env, agentEnv);
          try {
            const built = await createCliCodingSession({
              pi, workspace, agentDir, model, modelRuntime,
              skillsDir: staged.targetRoot, preamble,
            });
            session = built.session;
            if (config.thinking) session.setThinkingLevel?.(config.thinking);
            trial.activeTools = session.getActiveToolNames?.() ?? [];
            trial.thinking = session.thinkingLevel ?? config.thinking ?? null;
            contextEnvelope = harvester.buildContextEnvelope({
              runId: config.runId,
              track: "cli",
              arm,
              armConfig: { cliBin: cliForArm(arm), skillsDir: skillsForArm(arm) ?? "repo-defaults", thinking: config.thinking ?? null },
              sample,
              caseId: testCase.id,
              label,
              prompt,
              category: testCase.category ?? null,
              tags: testCase.tags ?? [],
              activeTools: trial.activeTools,
              skillsDir: skillsForArm(arm) ?? "repo-defaults",
              skillsStaged: trial.skillsStaged,
              preamble,
              thinking: trial.thinking,
              targetProfile: report.target.profile,
              targetUrl: config.targetUrl,
              worldId: report.target.worldId,
              model: report.model,
              commit: report.experiment.commit,
              trialDir,
              cliBin: cliForArm(arm),
              baselineCliBin: config.baselineCliBin ?? null,
              baselineSkillsDir: config.baselineSkillsDir ?? null,
            });
            unsubscribe = trace.attach(session);
            const started = performance.now();
            let timedOut = false;
            timer = setTimeout(() => { timedOut = true; try { session.abort?.(); } catch { /* best effort */ } }, config.taskTimeoutMs);
            try {
              const hardLimit = new Promise((_, reject) => {
                hardTimer = setTimeout(() => reject(new Error("task timeout")), config.taskTimeoutMs + 5_000);
                hardTimer.unref?.();
              });
              await Promise.race([session.prompt(prompt), hardLimit]);
            } catch (error) {
              if (timedOut) trial.error = "task timeout";
              else trial.error = redactSecrets(error?.message ?? String(error));
            } finally {
              clearTimeout(timer);
              clearTimeout(hardTimer);
              unsubscribe?.();
            }
            trial.ms = Math.round(performance.now() - started);
            if (timedOut) trial.state = "timeout";
            else if (trial.error) trial.state = "failed";
            else trial.state = "completed";
          } finally {
            clearTimeout(timer);
            clearTimeout(hardTimer);
            try { unsubscribe?.(); } catch { /* best effort */ }
            try { session?.dispose?.(); } catch { /* best effort */ }
            for (const key of Object.keys(process.env)) {
              if (!(key in previousEnv)) delete process.env[key];
            }
            Object.assign(process.env, previousEnv);
          }
        }

        const summary = trace.summary({ ms: trial.ms ?? undefined });
        Object.assign(trial, {
          ms: summary.ms, turns: summary.turns, toolCalls: summary.toolCalls,
          skillReads: summary.skillReads, cliCommands: summary.cliCommands,
          errorCount: summary.errorCount, indeterminateCount: summary.indeterminateCount, usage: summary.usage,
          withinExperienceTarget: summary.ms <= DEFAULT_EXPERIENCE_TARGET_MS,
        });

        // Ground-truth "after" snapshot BEFORE cleanup mutates the world.
        const afterWorld = await harvester.captureWorldSnapshot(cdp);
        const afterFs = harvester.captureFilesystemSnapshot(resolveSandboxRoots(testCase, fixture, ctx));
        let worldDiff = null;
        let fsDiff = null;
        try { worldDiff = harvester.diffWorldSnapshots(beforeWorld, afterWorld); } catch { worldDiff = null; }
        try { fsDiff = harvester.diffFilesystemSnapshots(beforeFs, afterFs); } catch { fsDiff = null; }
        let screenshotPath = null;
        if (testCase.captureScreenshot && typeof cdp.captureScreenshot === "function") {
          try {
            const shot = await cdp.captureScreenshot({ format: "png" });
            screenshotPath = path.join(trialDir, "canvas-after.png");
            fs.writeFileSync(screenshotPath, shot.buffer);
            trial.screenshotPath = screenshotPath;
          } catch { /* best effort */ }
        }

        // Independent world-state verification (never trusts model text).
        if (typeof testCase.verify === "function") {
          try {
            const verified = await testCase.verify(cdp, fixture, ctx);
            trial.verified = { ok: Boolean(verified?.ok), details: redactSecrets(verified?.details ?? {}) };
          } catch (error) {
            trial.verified = { ok: false, details: { verificationError: redactSecrets(error?.message ?? String(error)) } };
          }
          trial.success = trial.state === "completed" && trial.verified?.ok === true;
          trial.withinExperienceTarget = trial.success && trial.withinExperienceTarget;
        } else {
          // Declarative Smart-Judge case: ground truth is the evidence bundle.
          trial.verified = { ok: null, mode: "smart-judge", details: { rubricCount: testCase.rubric?.length ?? 0 } };
          trial.gradingMode = testCase.grading ?? "smart-judge";
          trial.success = null;
          trial.withinExperienceTarget = false;
        }

        if (typeof harvester.writeTrialEvidenceBundle === "function") {
          try {
            const bundle = harvester.writeTrialEvidenceBundle(buildTrialEvidence({
              trialDir,
              runId: config.runId,
              arm,
              sample,
              testCase,
              prompt,
              contextEnvelope,
              tracePath: trial.tracePath,
              metrics: {
                ms: trial.ms, turns: trial.turns, toolCalls: trial.toolCalls, skillReads: trial.skillReads,
                cliCommands: trial.cliCommands, errorCount: trial.errorCount,
                indeterminateCount: trial.indeterminateCount, usage: trial.usage, state: trial.state,
              },
              worldDiff,
              fsDiff,
              screenshotPath,
              verified: trial.verified,
            }));
            trial.evidenceBundlePath = bundle.artifacts.trialBundle;
            trial.evidenceDiffSummary = worldDiff?.summary ?? null;
          } catch (error) {
            trial.evidenceError = redactSecrets(error?.message ?? String(error));
          }
        }

        // Pause without cleanup ONLY when an indeterminate write occurred.
        // On a plain timeout without indeterminate writes, clean up the fixture
        // so subsequent tasks in the batch can still run cleanly.
        if (trial.indeterminateCount > 0) {
          trial.retainedForReview = true;
          report.status = "paused";
          save();
          break;
        }
        try {
          await testCase.cleanup(cdp, fixture, ctx);
          trial.cleaned = true;
        } catch (error) {
          trial.cleanupError = redactSecrets(error?.message ?? String(error));
        }
        try { fs.rmSync(workspace, { recursive: true, force: true }); } catch { /* best effort */ }
        save();
      }
      if (report.status === "paused") break;
    }
    if (report.status === "paused") break;
  }

  report.finishedAt = new Date().toISOString();
  if (report.status !== "paused") report.status = "completed";
  save();
  try { cdp.close?.(); } catch { /* best effort */ }
  return report;
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

function configFromArgs() {
  return {
    live: argValue("live") === "true",
    qaRoot: argValue("qa-root"),
    out: argValue("out"),
    runId: argValue("run-id") ?? `bench-cli-${Date.now().toString(36)}`,
    provider: argValue("provider"),
    model: argValue("model"),
    thinking: argValue("thinking"),
    cdpPort: Number(argValue("cdp-port", "9230")),
    targetUrl: argValue("target-url", "http://127.0.0.1:30000/game"),
    suite: argValue("suite", "prep-core"),
    cases: argValue("cases"),
    samples: Number(argValue("samples", "1")),
    taskTimeoutMs: Number(argValue("task-timeout-ms", "180000")),
    cliBin: argValue("cli-bin"),
    baselineCliBin: argValue("baseline-cli-bin"),
    skillsDir: argValue("skills-dir"),
    baselineSkillsDir: argValue("baseline-skills-dir"),
    harness: argValue("harness", "pi"),
    artifactsDir: argValue("artifacts-dir") ? path.resolve(argValue("artifacts-dir")) : null,
    workRoot: path.join(os.tmpdir(), "arcane-cli-bench-work"),
  };
}

async function main() {
  const config = configFromArgs();
  if (!config.live) {
    console.log(JSON.stringify({ track: "cli", worker: path.basename(__filename), dryRun: true, help: "Launch via headless-cli-benchmark.mjs (--dry-run or --live=true)." }));
    return 0;
  }
  if (!config.qaRoot || !config.out || !config.cliBin) throw new Error("--qa-root, --out and --cli-bin are required for --live=true");
  if (config.baselineCliBin && !fs.existsSync(config.baselineCliBin)) throw new Error(`--baseline-cli-bin not found: ${config.baselineCliBin}`);
  if (config.skillsDir && !fs.existsSync(config.skillsDir)) throw new Error(`--skills-dir not found: ${config.skillsDir}`);
  if (config.baselineSkillsDir && !fs.existsSync(config.baselineSkillsDir)) throw new Error(`--baseline-skills-dir not found: ${config.baselineSkillsDir}`);
  // Stage userData + Local State BEFORE app.whenReady() so Chromium's OSCrypt
  // binds to the exact DPAPI key that encrypted config/providers.json.
  const prestagedScratch = fs.mkdtempSync(path.join(os.tmpdir(), "arcane-cli-bench-"));
  const srcLocalState = path.join(config.qaRoot, "Local State");
  if (!fs.existsSync(srcLocalState)) throw new Error(`Missing encrypted "Local State" in ${config.qaRoot}`);
  fs.copyFileSync(srcLocalState, path.join(prestagedScratch, "Local State"));
  app.setPath("userData", prestagedScratch);
  try { app.disableHardwareAcceleration(); } catch { /* ignore */ }
  await app.whenReady();
  const report = await runLive(config, prestagedScratch);
  console.log(JSON.stringify(redactSecrets({ out: config.out, status: report.status, trials: report.trials.length }), null, 2));
  return report.status === "completed" ? 0 : report.status === "paused" ? 2 : 1;
}

if (require.main === module || (Boolean(process.versions?.electron) && argValue("live") === "true")) {
  main().then((code) => {
    if (app) app.exit(code ?? 0);
    else process.exitCode = code ?? 0;
  }).catch((error) => {
    console.error(redactSecrets(error?.message ?? String(error)));
    if (app) app.exit(1);
    else process.exitCode = 1;
  });
}

module.exports = {
  REPORT_SCHEMA,
  DEFAULT_EXPERIENCE_TARGET_MS,
  redactSecrets,
  walkFiles,
  sha256File,
  createCliShim,
  stageSkills,
  resolveSkillSources,
  listRepoDefaultSkills,
  buildAgentEnv,
  buildAgentPreamble,
  openFallbackCdpTarget,
  createFallbackTraceRecorder,
  loadSuiteForWorker,
  normalizeSuiteSpec,
  createCliCodingSession,
  prepareEncryptedProvider,
  buildTrialEvidence,
  configFromArgs,
  main,
};
