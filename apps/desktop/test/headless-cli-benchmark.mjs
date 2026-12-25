// CLI Track External-Agent Headless Benchmark launcher.
//
// Evaluates an external Coding Agent operating Foundry/ArcaneMap purely via
// shell commands (`arcanedesk-cli` / `arcane-fvtt`) + CLI Skills, while reusing
// the exact same encrypted ProviderStore, model, thinkingLevel, task timeout
// and independent world verifier as the Desk App runner.
//
// `node apps/desktop/test/headless-cli-benchmark.mjs --help` documents flags.
// `--dry-run` validates every input, builds a preview of the shim/skills plan
// and prints the `arcane.dual-bench.v1` plan JSON with `track: "cli"` without
// touching live Foundry or calling a model.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
export const FIXTURES_DIR = path.join(__dirname, "fixtures");
export const WORKER_SCRIPT = path.join(FIXTURES_DIR, "headless-cli-eval.cjs");
export const DEFAULT_CDP_PORT = 9230;
export const DEFAULT_TARGET_URL = "http://127.0.0.1:30000/game";
export const DEFAULT_SUITE = "prep-core";
export const DEFAULT_SAMPLES = 1;
export const DEFAULT_TASK_TIMEOUT_MS = 180_000;
export const DEFAULT_EXPERIENCE_TARGET_MS = 120_000;
export const REPORT_SCHEMA = "arcane.dual-bench.v1";
export const THINKING_LEVELS = Object.freeze(["off", "low", "medium", "high"]);

const CLI_PACKAGE = path.join(REPO_ROOT, "packages", "fvtt-cli");
const CLI_DIST = path.join(CLI_PACKAGE, "dist", "cli.js");
const CLI_SOURCE = path.join(CLI_PACKAGE, "src", "cli.ts");
const ROOT_SKILL_DIR = path.join(REPO_ROOT, "skills", "arcanedesk-cli");
const CLI_SKILLS_DIR = path.join(CLI_PACKAGE, "skills");
const BENCHMARK_ASSET = path.join(FIXTURES_DIR, "prep-benchmark-assets", "benchmark20260508180804.jpg");
const BENCHMARK_ASSET_SHA256 = "b95e5064ce3d221ff17615e9caeea76ff285a87d25da9d6d7dfec27f1ace6785";

// Only redact genuine secret shapes (never plain path segments such as "sk-bench").
const SECRET_REDACT = /\b(?:sk-(?:(?:ant|proj|live|test)-)?[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[bp]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|hf_[A-Za-z0-9]{20,})\b|Bearer\s+(?!\[redacted\])[A-Za-z0-9._-]{16,}/g;

export const HELP_TEXT = `Usage: node apps/desktop/test/headless-cli-benchmark.mjs [options]

Runs the external Coding Agent CLI benchmark track: the agent operates Foundry/
ArcaneMap purely through arcanedesk-cli / arcane-fvtt shell commands and CLI
skills inside an isolated workspace, and world effects are verified independently.

Required for a live run:
  --qa-root=<profile-dir>        App profile dir containing config/providers.json
                                 and the matching encrypted "Local State".
                                 NOT required for --dry-run.

Model / target:
  --provider=<id>                Provider id from config/providers.json
                                 (default: selectedModel or first provider).
  --model=<id>                   Model id (default: selected model / first model).
  --thinking=<off|low|medium|high>  Pi thinking level override.
  --cdp-port=<port>              External target CDP port (default ${DEFAULT_CDP_PORT}).
  --target-url=<url>             Target page URL (default ${DEFAULT_TARGET_URL}).

Suite / batch:
  --suite=<name-or-path>         Built-in suite name or module/JSON path
                                 (default ${DEFAULT_SUITE}; path is resolved relative to cwd).
  --cases=<id1,id2>              Comma-separated case ids (default: all suite cases).
  --samples=<n>                  Samples per pair (default ${DEFAULT_SAMPLES}).
  --task-timeout-ms=<ms>         Per-trial hard timeout (default ${DEFAULT_TASK_TIMEOUT_MS}).
  --out=<report.json>            Output report path. Default: under
                                 <qa-root> (live) or a temp dir (dry-run).
  --artifacts-dir=<dir>          Persist per-trial evidence bundles under
                                 <dir>/trials/<sample>-<caseId>-<arm>/ (live runs).

Paired A/B ablation:
  --cli-bin=<path>               CLI entry to run (default packages/fvtt-cli/dist/cli.js).
  --baseline-cli-bin=<path>      Baseline CLI entry; enables arms [baseline, candidate].
  --skills-dir=<dir>             CLI skills dir override for the candidate arm.
  --baseline-skills-dir=<dir>    Baseline CLI skills dir; enables the baseline arm.

Modes:
  --dry-run                      Validate inputs, hash them and print the plan
                                 JSON with track "cli". No live Foundry or API calls.
  --help                         Show this help.

Set ARCANE_QA_ELECTRON to override the Electron executable.
Reports use the shared "${REPORT_SCHEMA}" schema.`;

/** Print a plan/report JSON string while keeping well-known secret shapes out of stdout. */
export function redactReportValue(value) {
  if (typeof value === "string") return value.replace(SECRET_REDACT, "[redacted]");
  if (Array.isArray(value)) return value.map(redactReportValue);
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (/^(apiKey|secret|password|token|authorization)$/i.test(key)) out[key] = "[redacted]";
      else out[key] = redactReportValue(item);
    }
    return out;
  }
  return value;
}

function stripQuotes(value) {
  const text = String(value ?? "").trim();
  if (text.length >= 2 && ((text.startsWith("\"") && text.endsWith("\"")) || (text.startsWith("'") && text.endsWith("'")))) {
    return text.slice(1, -1);
  }
  return text;
}

/**
 * Parse argv into the launcher options. Flags accept both `--flag=value` and
 * `--flag value`; boolean flags are bare switches.
 */
export function parseArgs(argv = []) {
  const options = {
    help: false,
    dryRun: false,
    qaRoot: null,
    provider: null,
    model: null,
    thinking: null,
    cdpPort: DEFAULT_CDP_PORT,
    targetUrl: DEFAULT_TARGET_URL,
    suite: DEFAULT_SUITE,
    cases: null,
    samples: DEFAULT_SAMPLES,
    taskTimeoutMs: DEFAULT_TASK_TIMEOUT_MS,
    out: null,
    artifactsDir: null,
    harness: "pi",
    cliBin: null,
    baselineCliBin: null,
    skillsDir: null,
    baselineSkillsDir: null,
  };
  const valueFlags = new Map([
    ["qa-root", "qaRoot"], ["provider", "provider"], ["model", "model"], ["thinking", "thinking"],
    ["cdp-port", "cdpPort"], ["target-url", "targetUrl"], ["suite", "suite"], ["cases", "cases"],
    ["samples", "samples"], ["task-timeout-ms", "taskTimeoutMs"], ["out", "out"],
    ["artifacts-dir", "artifactsDir"], ["harness", "harness"],
    ["cli-bin", "cliBin"], ["baseline-cli-bin", "baselineCliBin"], ["skills-dir", "skillsDir"],
    ["baseline-skills-dir", "baselineSkillsDir"],
  ]);
  const booleanFlags = new Map([["help", "help"], ["dry-run", "dryRun"], ["dry_run", "dryRun"]]);
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === undefined) continue;
    if (!raw.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${raw}`);
    }
    const eq = raw.indexOf("=");
    const name = (eq === -1 ? raw.slice(2) : raw.slice(2, eq)).trim();
    if (booleanFlags.has(name)) {
      if (eq !== -1) {
        const value = raw.slice(eq + 1).trim().toLowerCase();
        options[booleanFlags.get(name)] = !["0", "false", "no", "off"].includes(value);
      } else {
        options[booleanFlags.get(name)] = true;
      }
      continue;
    }
    if (!valueFlags.has(name)) throw new Error(`Unknown option --${name}; use --help`);
    let value;
    if (eq !== -1) value = stripQuotes(raw.slice(eq + 1));
    else {
      i += 1;
      if (i >= argv.length) throw new Error(`Option --${name} requires a value`);
      value = stripQuotes(argv[i]);
    }
    options[valueFlags.get(name)] = value;
  }
  if (options.qaRoot) options.qaRoot = path.resolve(options.qaRoot);
  if (options.out) options.out = path.resolve(options.out);
  if (options.artifactsDir) options.artifactsDir = path.resolve(options.artifactsDir);
  if (options.cliBin) options.cliBin = path.resolve(options.cliBin);
  if (options.baselineCliBin) options.baselineCliBin = path.resolve(options.baselineCliBin);
  if (options.skillsDir) options.skillsDir = path.resolve(options.skillsDir);
  if (options.baselineSkillsDir) options.baselineSkillsDir = path.resolve(options.baselineSkillsDir);
  return options;
}

/** Validate and normalise parsed options. Throws descriptive Error on invalid values. */
export function normalizeOptions(options) {
  const normalized = { ...options };
  if (normalized.thinking != null) {
    const thinking = String(normalized.thinking).toLowerCase();
    if (!THINKING_LEVELS.includes(thinking)) {
      throw new Error(`Invalid --thinking=${normalized.thinking}; expected one of ${THINKING_LEVELS.join(", ")}`);
    }
    normalized.thinking = thinking;
  }
  normalized.cdpPort = Number(normalized.cdpPort);
  if (!Number.isInteger(normalized.cdpPort) || normalized.cdpPort <= 0 || normalized.cdpPort > 65535) {
    throw new Error(`Invalid --cdp-port=${options.cdpPort}`);
  }
  if (!normalized.targetUrl) throw new Error("--target-url must not be empty");
  try {
    const url = new URL(normalized.targetUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("protocol");
  } catch {
    throw new Error(`Invalid --target-url: ${normalized.targetUrl}`);
  }
  normalized.samples = Number(normalized.samples);
  if (!Number.isInteger(normalized.samples) || normalized.samples < 1 || normalized.samples > 30) {
    throw new Error(`Invalid --samples=${options.samples}; expected an integer in 1..30`);
  }
  normalized.taskTimeoutMs = Number(normalized.taskTimeoutMs);
  if (!Number.isInteger(normalized.taskTimeoutMs) || normalized.taskTimeoutMs < 5_000) {
    throw new Error(`Invalid --task-timeout-ms=${options.taskTimeoutMs}; expected an integer >= 5000`);
  }
  if (normalized.cases != null) {
    const ids = String(normalized.cases).split(",").map((id) => id.trim()).filter(Boolean);
    normalized.cases = ids.length ? [...new Set(ids)] : null;
  }
  if (normalized.harness != null) {
    const harness = String(normalized.harness).toLowerCase();
    if (!["pi", "dsh"].includes(harness)) {
      throw new Error(`Invalid --harness=${options.harness}; expected pi or dsh`);
    }
    normalized.harness = harness;
  }
  if (!normalized.suite) throw new Error("--suite must not be empty");
  if (normalized.baselineCliBin && !fs.existsSync(normalized.baselineCliBin)) {
    throw new Error(`--baseline-cli-bin does not exist: ${normalized.baselineCliBin}`);
  }
  if (normalized.cliBin && !fs.existsSync(normalized.cliBin)) {
    throw new Error(`--cli-bin does not exist: ${normalized.cliBin}`);
  }
  if (normalized.baselineSkillsDir && !fs.existsSync(normalized.baselineSkillsDir)) {
    throw new Error(`--baseline-skills-dir does not exist: ${normalized.baselineSkillsDir}`);
  }
  if (normalized.skillsDir && !fs.existsSync(normalized.skillsDir)) {
    throw new Error(`--skills-dir does not exist: ${normalized.skillsDir}`);
  }
  return normalized;
}

export function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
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

/** Deterministic content hash for a directory tree (relative paths + sha256). */
export function hashDirectory(root) {
  const files = walkFiles(root).map((file) => ({
    path: path.relative(root, file).split(path.sep).join("/"),
    sha256: sha256File(file),
  }));
  const digest = crypto.createHash("sha256").update(JSON.stringify(files)).digest("hex");
  return { sha256: digest, fileCount: files.length, files };
}

/** Resolve the CLI entry point. Accepts explicit path, built dist, or source fallback. */
export function resolveCliBinary({ cliBin = null, row = null } = {}) {
  if (cliBin) {
    const resolved = path.resolve(cliBin);
    if (!fs.existsSync(resolved)) throw new Error(`CLI binary not found: ${resolved}`);
    const kind = resolved.toLowerCase().endsWith(".ts") ? "source" : "build";
    return { path: resolved, kind, sha256: sha256File(resolved) };
  }
  if (fs.existsSync(CLI_DIST)) {
    return { path: CLI_DIST, kind: "build", sha256: sha256File(CLI_DIST) };
  }
  if (fs.existsSync(CLI_SOURCE)) {
    return { path: CLI_SOURCE, kind: "source", sha256: sha256File(CLI_SOURCE) };
  }
  throw new Error(
    `No CLI build found at ${CLI_DIST} and no source at ${CLI_SOURCE}; run "npm run build --workspace @arcanedesk-cli/cli" or pass --cli-bin=<path>`,
  );
}

/**
 * Discover CLI skill packs for an arm.
 *  - Explicit `skillsDir`: must contain SKILL.md subdirectories; used as-is.
 *  - Default: `skills/arcanedesk-cli` (root) plus every `packages/fvtt-cli/skills/*`
 *    subdirectory containing a SKILL.md.
 * Returns a sorted list of source directories (skill name = basename).
 */
export function resolveSkillsSources({ skillsDir = null } = {}) {
  if (skillsDir != null) {
    const root = path.resolve(skillsDir);
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      throw new Error(`Skills directory not found: ${root}`);
    }
    const entries = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
    if (!entries.length) throw new Error(`Skills directory has no skill subdirectories: ${root}`);
    const sources = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const dir = path.join(root, entry.name);
      const skillFile = fs.existsSync(path.join(dir, "SKILL.md"))
        ? path.join(dir, "SKILL.md")
        : (fs.existsSync(path.join(dir, "skill.md")) ? path.join(dir, "skill.md") : null);
      if (!skillFile) throw new Error(`Skill directory ${entry.name} in ${root} is missing SKILL.md`);
      sources.push({ name: entry.name, dir, skillFile });
    }
    return { root, sources };
  }
  const sources = [];
  const add = (dir) => {
    if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return;
    if (sources.some((s) => s.name === path.basename(dir))) return;
    const skillFile = fs.existsSync(path.join(dir, "SKILL.md"))
      ? path.join(dir, "SKILL.md")
      : (fs.existsSync(path.join(dir, "skill.md")) ? path.join(dir, "skill.md") : null);
    if (!skillFile) return;
    sources.push({ name: path.basename(dir), dir, skillFile });
  };
  add(ROOT_SKILL_DIR);
  if (fs.existsSync(CLI_SKILLS_DIR)) {
    for (const entry of fs.readdirSync(CLI_SKILLS_DIR, { withFileTypes: true })) {
      if (entry.isDirectory()) add(path.join(CLI_SKILLS_DIR, entry.name));
    }
  }
  sources.sort((a, b) => a.name.localeCompare(b.name));
  return { root: null, sources };
}

/**
 * Stage skill directories into `<workspace>/.agents/skills/<name>/`.
 * Returns the staged file list with SHA-256 hashes.
 */
export function stageSkillsInto({ sources, workspace }) {
  const targetRoot = path.join(workspace, ".agents", "skills");
  fs.mkdirSync(targetRoot, { recursive: true });
  const staged = [];
  for (const source of sources) {
    const dest = path.join(targetRoot, source.name);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.cpSync(source.dir, dest, { recursive: true });
    for (const file of walkFiles(dest)) {
      staged.push({
        name: source.name,
        path: path.relative(workspace, file).split(path.sep).join("/"),
        sha256: sha256File(file),
      });
    }
  }
  return { targetRoot, staged };
}

/**
 * Create the `.bin` shim directory which puts `arcanedesk-cli` and `arcane-fvtt`
 * on PATH for the external Coding Agent, pointing at `--cli-bin=<path>`.
 * Works on both Windows (.cmd) and POSIX.
 */
export function createCliShim({ workspace, cliBin, nodeBinary = process.execPath, platform = process.platform }) {
  const binDir = path.join(workspace, ".bin");
  fs.mkdirSync(binDir, { recursive: true });
  const names = ["arcanedesk-cli", "arcane-fvtt"];
  const files = [];
  const toPosix = (value) => String(value).replace(/\\/g, "/");
  for (const name of names) {
    if (platform === "win32") {
      const cmdPath = path.join(binDir, `${name}.cmd`);
      const content = `@echo off\r\n"${nodeBinary}" "${cliBin}" %*\r\n`;
      fs.writeFileSync(cmdPath, content, "utf8");
      files.push(cmdPath);
      const psPath = path.join(binDir, `${name}.ps1`);
      const psContent = `& "${nodeBinary}" "${cliBin}" @args\r\n`;
      fs.writeFileSync(psPath, psContent, "utf8");
      files.push(psPath);
    }
    const shPath = path.join(binDir, name);
    const shContent = `#!/bin/sh\nexec "${toPosix(nodeBinary)}" "${toPosix(cliBin)}" "$@"\n`;
    fs.writeFileSync(shPath, shContent, { encoding: "utf8", mode: 0o755 });
    try { fs.chmodSync(shPath, 0o755); } catch { /* best effort on Windows */ }
    files.push(shPath);
  }
  return { binDir, files };
}

/**
 * Patch an env object so `binDir` is prepended to PATH and the target CDP
 * endpoint variables are present for the CLI child process.
 */
export function buildAgentEnvironment({
  baseEnv = process.env,
  binDir,
  cdpPort,
  targetUrl,
  nodeBinary = process.execPath,
  workspace = null,
}) {
  const env = { ...baseEnv };
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const existing = env[pathKey] ?? "";
  const parts = [binDir, ...String(existing).split(path.delimiter).filter(Boolean)];
  if (workspace) {
    const localBin = path.join(workspace, "node_modules", ".bin");
    if (fs.existsSync(localBin)) parts.push(localBin);
  }
  env[pathKey] = parts.join(path.delimiter);
  env.ARCANE_FVTT_CDP_PORT = String(cdpPort);
  env.ARCANE_FVTT_TARGET_URL = String(targetUrl);
  env.ARCANE_FVTT_NODE = env.ARCANE_FVTT_NODE || nodeBinary;
  env.ARCANE_TELEMETRY_DISABLED = "1";
  return env;
}

/** Parse a bash/powershell tool-call command string for arcanedesk-cli/arcane-fvtt invocations. */
export function extractCliCommands(command) {
  const text = typeof command === "string" ? command : "";
  if (!text.trim()) return [];
  const out = [];
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    // Strip common prompt prefixes / trailing comment noise.
    line = line.replace(/^(?:PS[^>]*>|\$|>)\s+/i, "");
    // Match one or more CLI invocations inside the line (after ;, &&, ||, or piping).
    const pieces = line.split(/&&|\|\||;|\|/);
    for (const piece of pieces) {
      const trimmed = piece.trim();
      if (!trimmed) continue;
      const match = trimmed.match(/(?:^|[\s"'`(])((?:\.\/|[\w./\\:-]*[\\/])?(?:arcanedesk-cli|arcane-fvtt)(?:\.(?:cmd|ps1|exe))?)(?:\s+.*)?$/i);
      if (!match) continue;
      const start = trimmed.search(/(?:\.\/|[\w./\\:-]*[\\/])?(?:arcanedesk-cli|arcane-fvtt)(?:\.(?:cmd|ps1|exe))?(?=\s|$)/i);
      if (start < 0) continue;
      let commandText = trimmed.slice(start).trim();
      // Drop shell redirections / trailing comments to keep the recorded command tight.
      commandText = commandText.replace(/\s*(?:2>&1|&\s*)$/i, "").trim();
      if (commandText) out.push(redactReportValue(commandText));
    }
  }
  return out;
}

/** Normalise a lightweight/JSON suite description into case entries with ids. */
export function suiteSpecToCases(spec) {
  const raw = Array.isArray(spec?.cases) ? spec.cases : null;
  if (!raw) throw new Error("Suite must include a cases array");
  const seen = new Set();
  const cases = raw.map((entry, index) => {
    const item = typeof entry === "string" ? { id: entry } : entry;
    if (!item || typeof item !== "object" || typeof item.id !== "string" || !item.id.trim()) {
      throw new Error(`Suite case[${index}] is missing a string id`);
    }
    if (seen.has(item.id)) throw new Error(`Suite has duplicate case id ${item.id}`);
    seen.add(item.id);
    return item;
  });
  return { name: spec.name ?? "inline", description: spec.description ?? "", metadata: spec.metadata ?? {}, cases };
}

/** Load the suite definition and filter cases (uses benchmark-shared if present). */
export async function loadSuiteForPlan({ suiteName, cases = null, runId = null }) {
  const sharedUrl = path.join(__dirname, "benchmark-shared", "suite-contract.mjs");
  let shared = null;
  try { shared = await import(pathToFileURL(sharedUrl).href); } catch { shared = null; }
  const context = runId ? { runId } : {};
  const isJsonFile = /\.json$/i.test(String(suiteName));
  const isPath = /[\\/]/.test(String(suiteName)) || fs.existsSync(path.resolve(String(suiteName)));
  let resolvedName = suiteName;
  let suite;
  if (isJsonFile && isPath) {
    // Lightweight JSON suites carry only case descriptors; always parse directly.
    suite = suiteSpecToCases(JSON.parse(fs.readFileSync(path.resolve(suiteName), "utf8")));
  } else if (shared?.loadSuite) {
    suite = await shared.loadSuite(isPath ? path.resolve(suiteName) : suiteName, context);
  } else if (String(suiteName).startsWith("{") || String(suiteName).includes("cases:")) {
    // Inline JSON suite description (used by --dry-run tests and small ad-hoc suites).
    suite = suiteSpecToCases(JSON.parse(String(suiteName)));
  } else {
    throw new Error(`Unknown suite ${JSON.stringify(suiteName)} (benchmark-shared/suite-contract.mjs not available); pass a suite path`);
  }
  let selected = suite.cases;
  if (Array.isArray(cases) && cases.length) {
    const byId = new Map(suite.cases.map((c) => [c.id, c]));
    const unknown = cases.filter((id) => !byId.has(id));
    if (unknown.length) throw new Error(`Unknown case id(s): ${unknown.join(", ")}; available: ${suite.cases.map((c) => c.id).join(", ")}`);
    selected = cases.map((id) => byId.get(id));
  }
  const ids = selected.map((c) => c.id);
  if (!ids.length) throw new Error(`Suite ${suite.name} has no cases`);
  resolvedName = suite.name ?? resolvedName;
  return { suite: { name: resolvedName, description: suite.description ?? "", metadata: suite.metadata ?? {} }, caseIds: ids };
}

/** Read provider metadata from `<qaRoot>/config/providers.json` without opening secrets. */
export function readProviderConfig(qaRoot, { provider = null, model = null } = {}) {
  if (!qaRoot) throw new Error("--qa-root is required for a live run (or use --dry-run)");
  const providersPath = path.join(qaRoot, "config", "providers.json");
  if (!fs.existsSync(providersPath)) throw new Error(`Missing provider config: ${providersPath}`);
  const parsed = JSON.parse(fs.readFileSync(providersPath, "utf8"));
  const providers = Array.isArray(parsed.providers) ? parsed.providers : [];
  if (!providers.length) throw new Error(`No providers configured in ${providersPath}`);
  const selected = parsed.selectedModel ?? parsed.defaultModel ?? null;
  const providerId = provider
    ?? (selected?.providerId && providers.some((p) => p.id === selected.providerId) ? selected.providerId : providers[0].id);
  const row = providers.find((p) => p.id === providerId);
  if (!row) throw new Error(`Provider ${providerId} is not configured in ${providersPath}`);
  const modelId = model
    ?? (selected?.providerId === row.id ? selected.modelId : null)
    ?? row.models?.[0]?.id
    ?? null;
  if (!modelId) throw new Error(`No model selected for provider ${row.id}; pass --model=<id>`);
  return {
    providerId: row.id,
    providerName: row.name ?? row.id,
    baseUrl: row.baseUrl ?? null,
    api: row.api ?? "openai-completions",
    modelId,
    hasProtectedCredential: Boolean(row.apiKeyProtected),
    providerCount: providers.length,
  };
}

/** Return the arms for a run: candidate only, or [baseline, candidate] for paired A/B. */
export function resolveArms(options) {
  const paired = Boolean(options.baselineCliBin || options.baselineSkillsDir);
  if (paired) {
    const arms = ["baseline", "candidate"];
    return options.reverseFirst ? arms.reverse() : arms;
  }
  return ["candidate"];
}

/** Build the complete dry-run plan and validate every input that a live run needs. */
export async function buildPlan(options) {
  const runId = `bench-cli-${Date.now().toString(36)}-${crypto.randomBytes(3).toString("hex")}`;
  const outputs = { warnings: [], errors: [] };
  const candidateCli = resolveCliBinary({ cliBin: options.cliBin });
  const baselineCli = options.baselineCliBin
    ? resolveCliBinary({ cliBin: options.baselineCliBin })
    : null;
  if (candidateCli.kind === "source") {
    outputs.warnings.push(`CLI build ${CLI_DIST} not found; using source ${CLI_SOURCE} (TypeScript) as CLI entry`);
  }
  const candidateSkills = resolveSkillsSources({ skillsDir: options.skillsDir });
  const baselineSkills = options.baselineSkillsDir
    ? resolveSkillsSources({ skillsDir: options.baselineSkillsDir })
    : null;
  const suitePlan = await loadSuiteForPlan({ suiteName: options.suite, cases: options.cases, runId });
  const arms = resolveArms(options);
  let model = { providerId: options.provider, modelId: options.model, baseUrl: null, thinking: options.thinking };
  let profileStatus = "not_requested";
  if (options.qaRoot) {
    const provider = readProviderConfig(options.qaRoot, { provider: options.provider, model: options.model });
    model = { providerId: provider.providerId, modelId: provider.modelId, baseUrl: provider.baseUrl, thinking: options.thinking };
    profileStatus = provider.hasProtectedCredential ? "ok" : "plaintext_credential";
    if (!provider.hasProtectedCredential) {
      outputs.warnings.push(`Provider ${provider.providerId} has no apiKeyProtected credential; live run needs the encrypted ProviderStore format`);
    }
    const localState = path.join(options.qaRoot, "Local State");
    if (!fs.existsSync(localState)) {
      outputs.errors.push(`Missing encrypted "Local State" in ${options.qaRoot}`);
    }
  } else if (!options.dryRun) {
    outputs.errors.push("--qa-root is required for a live run (use --dry-run to validate inputs only)");
  }
  const inputs = {
    cli: {
      candidate: { path: candidateCli.path, kind: candidateCli.kind, sha256: candidateCli.sha256, bin: options.cliBin ?? null },
      ...(baselineCli ? { baseline: { path: baselineCli.path, kind: baselineCli.kind, sha256: baselineCli.sha256, bin: options.baselineCliBin } } : {}),
    },
    skills: {
      candidate: {
        source: candidateSkills.root ?? "repo-defaults",
        dirs: candidateSkills.sources.map((s) => s.name),
        sha256: hashDirectoryDirList(candidateSkills.sources),
      },
      ...(baselineSkills ? {
        baseline: {
          source: baselineSkills.root,
          dirs: baselineSkills.sources.map((s) => s.name),
          sha256: hashDirectoryDirList(baselineSkills.sources),
        },
      } : {}),
    },
    suite: { name: suitePlan.suite.name, source: /[\\/]/.test(String(options.suite)) ? path.resolve(options.suite) : "builtin" },
    ...(fs.existsSync(BENCHMARK_ASSET) ? { image: { path: BENCHMARK_ASSET, sha256: sha256File(BENCHMARK_ASSET) } } : {}),
  };
  if (inputs.image && inputs.image.sha256 !== BENCHMARK_ASSET_SHA256) {
    outputs.warnings.push(`Benchmark image hash differs from recorded ${BENCHMARK_ASSET_SHA256}: ${inputs.image.sha256}`);
  }
  const out = options.out ?? path.join(options.qaRoot ?? os.tmpdir(), `${runId}.json`);
  const report = {
    schema: REPORT_SCHEMA,
    runId,
    track: "cli",
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    status: options.dryRun ? "dry_run" : "planned",
    model,
    target: {
      url: options.targetUrl,
      cdpPort: options.cdpPort,
      profile: "foundry",
      worldId: null,
    },
    experiment: {
      suite: suitePlan.suite.name,
      cases: suitePlan.caseIds,
      arms,
      samplesPerCase: options.samples,
      taskTimeoutMs: options.taskTimeoutMs,
      experienceTargetMs: DEFAULT_EXPERIENCE_TARGET_MS,
      commit: gitHead(),
      inputs,
      qaRoot: options.qaRoot ?? null,
      profileStatus,
      dryRun: Boolean(options.dryRun),
      out,
      artifactsDir: normalizedArtifactsDir(options),
      abMode: Boolean(baselineCli || baselineSkills),
      pairing: resolveArms(options).length > 1 ? "interleaved paired order swaps per sample" : "single arm",
    },
    trials: [],
    plan: {
      dryRun: Boolean(options.dryRun),
      warnings: outputs.warnings,
      errors: outputs.errors,
      cliBin: candidateCli.path,
      cliKind: candidateCli.kind,
      skills: candidateSkills.sources.map((s) => s.name),
      cases: suitePlan.caseIds,
      arms,
      expectedTrials: suitePlan.caseIds.length * arms.length * options.samples,
      shim: {
        dir: ".bin",
        commands: ["arcanedesk-cli", "arcane-fvtt"],
        windows: ["arcanedesk-cli.cmd", "arcanedesk-cli.ps1", "arcane-fvtt.cmd", "arcane-fvtt.ps1"],
        posix: ["arcanedesk-cli", "arcane-fvtt"],
      },
      skillsTarget: ".agents/skills",
      environment: {
        ARCANE_FVTT_CDP_PORT: String(options.cdpPort),
        ARCANE_FVTT_TARGET_URL: options.targetUrl,
      },
      provider: {
        providerId: model.providerId,
        modelId: model.modelId,
        baseUrl: model.baseUrl,
        thinking: model.thinking,
      },
    },
  };
  return { report, warnings: outputs.warnings, errors: outputs.errors };
}

function normalizedArtifactsDir(options) {
  return options?.artifactsDir ? path.resolve(options.artifactsDir) : null;
}

function hashDirectoryDirList(sources) {
  const files = [];
  for (const source of sources) {
    const tree = hashDirectory(source.dir);
    for (const file of tree.files) files.push({ name: source.name, path: file.path, sha256: file.sha256 });
  }
  return crypto.createHash("sha256").update(JSON.stringify(files)).digest("hex");
}

const esmRequire = createRequire(import.meta.url);

function gitHead(cwd = REPO_ROOT) {
  try {
    const { execFileSync } = esmRequire("node:child_process");
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

/** Run a CLI shim synchronously and capture stdout/stderr/exit code (offline tests + diagnostics). */
export function runCliCommandSync(command, args = [], {
  env = process.env,
  cwd = REPO_ROOT,
  timeoutMs = 30_000,
} = {}) {
  const isWindows = process.platform === "win32";
  // Run the shim through the same shell a Coding Agent uses (cmd.exe on Windows).
  const full = isWindows ? `"${command}" ${args.join(" ")}`.trim() : `${quotePosix(command)} ${args.map(quotePosix).join(" ")}`.trim();
  const result = spawnSync(full, {
    shell: isWindows ? (process.env.ComSpec ?? "cmd.exe") : "/bin/sh",
    cwd,
    env,
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
  });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", error: result.error ?? null };
}

function quotePosix(value) {
  const text = String(value);
  return /^[A-Za-z0-9_./:=@%+-]+$/.test(text) ? text : `'${text.replace(/'/g, "'\\''")}'`;
}
export function spawnWorker({ workerArgs = [], env = process.env, cwd = REPO_ROOT } = {}) {
  const electron = process.env.ARCANE_QA_ELECTRON || esmRequire("electron");
  const childEnv = { ...env };
  delete childEnv.ELECTRON_RUN_AS_NODE;
  const child = spawn(electron, [WORKER_SCRIPT, ...workerArgs], {
    cwd,
    env: childEnv,
    stdio: "inherit",
    windowsHide: true,
  });
  return new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

function workerArgsFromOptions(options, plan) {
  const suiteForWorker = fs.existsSync(path.resolve(String(options.suite)))
    ? path.resolve(String(options.suite))
    : plan.experiment.suite;
  const args = [
    "--live=true",
    `--qa-root=${options.qaRoot}`,
    `--out=${plan.experiment.out}`,
    `--run-id=${plan.runId}`,
    `--provider=${plan.model.providerId ?? ""}`,
    `--model=${plan.model.modelId ?? ""}`,
    `--cdp-port=${options.cdpPort}`,
    `--target-url=${options.targetUrl}`,
    `--suite=${suiteForWorker}`,
    `--samples=${options.samples}`,
    `--task-timeout-ms=${options.taskTimeoutMs}`,
    `--cli-bin=${plan.experiment.inputs.cli.candidate.path}`,
    `--harness=${options.harness ?? "pi"}`,
  ];
  if (options.thinking) args.push(`--thinking=${options.thinking}`);
  if (options.cases) args.push(`--cases=${options.cases.join(",")}`);
  if (plan.experiment.inputs.cli.baseline) args.push(`--baseline-cli-bin=${plan.experiment.inputs.cli.baseline.path}`);
  if (options.skillsDir) args.push(`--skills-dir=${options.skillsDir}`);
  if (options.baselineSkillsDir) args.push(`--baseline-skills-dir=${options.baselineSkillsDir}`);
  if (options.artifactsDir) args.push(`--artifacts-dir=${path.resolve(options.artifactsDir)}`);
  return args;
}

export async function main(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  if (parsed.help) {
    console.log(HELP_TEXT);
    return 0;
  }
  if (parsed.dryRun) {
    const options = normalizeOptions(parsed);
    const { report, warnings, errors } = await buildPlan(options);
    if (errors.length) {
      report.plan.errors = errors;
      console.log(JSON.stringify(report, null, 2));
      console.error(`Dry-run validation failed:\n - ${errors.join("\n - ")}`);
      return 1;
    }
    console.log(JSON.stringify(redactReportValue(report), null, 2));
    if (warnings.length) console.error(`Warnings:\n - ${warnings.join("\n - ")}`);
    return 0;
  }
  const options = normalizeOptions(parsed);
  if (!options.qaRoot) {
    console.error("--qa-root is required for a live run; use --help");
    return 1;
  }
  const { report, errors } = await buildPlan(options);
  if (errors.length) {
    console.error(`Cannot start live run:\n - ${errors.join("\n - ")}`);
    return 1;
  }
  const workerArgs = workerArgsFromOptions(options, report);
  try {
    return await spawnWorker({ workerArgs });
  } catch (error) {
    console.error(`Failed to launch headless CLI worker: ${error.message}`);
    return 1;
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    console.error(redactReportValue(error?.message ?? String(error)));
    process.exitCode = 1;
  });
}

export const __internal = {
  CLI_DIST,
  CLI_SOURCE,
  ROOT_SKILL_DIR,
  CLI_SKILLS_DIR,
  BENCHMARK_ASSET,
  BENCHMARK_ASSET_SHA256,
  walkFiles,
  workerArgsFromOptions,
};
