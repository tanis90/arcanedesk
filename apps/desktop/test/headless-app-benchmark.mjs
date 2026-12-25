// Official Desk App Headless Eval Runner (launcher).
//
// Mirrors apps/desktop/test/run-prep-benchmark.mjs: resolves the Electron
// binary, checks the arguments, then spawns the eval fixture inside Electron
// (windowsHide, no hardware acceleration, telemetry/approvals disabled).
//
// `--dry-run` works without a live Foundry server or API keys: it resolves the
// suite/cases, computes SHA-256 hashes of the benchmark inputs and prints a
// valid `arcane.dual-bench.v1` dry-run plan, then exits 0.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const FIXTURE = fileURLToPath(new URL("./fixtures/headless-app-eval.cjs", import.meta.url));

export const DEFAULT_OPTIONS = Object.freeze({
  provider: "alibaba-token-plan",
  model: null,
  thinking: null,
  cdpPort: 9230,
  targetUrl: "http://127.0.0.1:30000/game",
  transport: "cdp",
  suite: "prep-core",
  cases: null,
  samples: 1,
  taskTimeoutMs: 180_000,
  experienceTargetMs: 120_000,
  qaRoot: null,
  out: null,
  artifactsDir: null,
  skillsDir: null,
  baselineSkillsDir: null,
  disableTools: [],
});

const VALUE_FLAGS = new Map([
  ["qa-root", "qaRoot"],
  ["provider", "provider"],
  ["model", "model"],
  ["thinking", "thinking"],
  ["cdp-port", "cdpPort"],
  ["target-url", "targetUrl"],
  ["transport", "transport"],
  ["suite", "suite"],
  ["cases", "cases"],
  ["samples", "samples"],
  ["task-timeout-ms", "taskTimeoutMs"],
  ["experience-target-ms", "experienceTargetMs"],
  ["out", "out"],
  ["artifacts-dir", "artifactsDir"],
  ["skills-dir", "skillsDir"],
  ["baseline-skills-dir", "baselineSkillsDir"],
  ["disable-tools", "disableTools"],
]);

function coerceValue(key, raw) {
  if (key === "cdpPort" || key === "samples" || key === "taskTimeoutMs" || key === "experienceTargetMs") {
    const value = Number(raw);
    if (!Number.isFinite(value)) throw new Error(`--${[...VALUE_FLAGS].find(([, v]) => v === key)[0]} requires a number`);
    return value;
  }
  if (key === "disableTools") {
    return String(raw).split(",").map((item) => item.trim()).filter(Boolean);
  }
  return raw;
}

export function parseArgs(argv) {
  const options = { ...DEFAULT_OPTIONS, disableTools: [] };
  const booleans = new Set();
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") { booleans.add("help"); continue; }
    if (arg === "--dry-run") { booleans.add("dryRun"); continue; }
    if (arg === "--continue-on-timeout") { booleans.add("continueOnTimeout"); continue; }
    if (!arg.startsWith("--")) throw new Error(`Unexpected positional argument: ${arg}`);
    const eq = arg.indexOf("=");
    const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    if (!VALUE_FLAGS.has(name)) throw new Error(`Unknown option: --${name}`);
    let raw;
    if (eq >= 0) raw = arg.slice(eq + 1);
    else {
      raw = argv[++index];
      if (raw === undefined) throw new Error(`--${name} requires a value`);
    }
    const key = VALUE_FLAGS.get(name);
    options[key] = coerceValue(key, raw);
  }
  return { options, help: booleans.has("help"), dryRun: booleans.has("dryRun") };
}

export function validateOptions(options) {
  if (!["cdp", "offscreen"].includes(options.transport)) throw new Error(`Unknown --transport: ${options.transport}`);
  if (options.thinking != null && !["off", "low", "medium", "high"].includes(options.thinking)) {
    throw new Error(`Unknown --thinking: ${options.thinking}`);
  }
  if (!Number.isInteger(options.samples) || options.samples < 1 || options.samples > 30) throw new Error("--samples must be an integer between 1 and 30");
  if (!Number.isFinite(options.taskTimeoutMs) || options.taskTimeoutMs < 1000) throw new Error("--task-timeout-ms must be >= 1000");
  if (!Number.isFinite(options.experienceTargetMs) || options.experienceTargetMs < 1000) throw new Error("--experience-target-ms must be >= 1000");
  if (!Number.isInteger(options.cdpPort) || options.cdpPort <= 0 || options.cdpPort > 65535) throw new Error("--cdp-port must be a valid port");
  try { new URL(options.targetUrl); } catch { throw new Error(`Invalid --target-url: ${options.targetUrl}`); }
  if (options.skillsDir && !fs.existsSync(options.skillsDir)) throw new Error(`--skills-dir does not exist: ${options.skillsDir}`);
  if (options.baselineSkillsDir && !fs.existsSync(options.baselineSkillsDir)) throw new Error(`--baseline-skills-dir does not exist: ${options.baselineSkillsDir}`);
  return options;
}

export function usage() {
  return `Usage: node apps/desktop/test/headless-app-benchmark.mjs [options]

Runs the production ArcaneDesk AgentHost/Pi/tool stack headlessly against an
external Foundry/ArcaneMap CDP endpoint and verifies world state independently.

Options:
  --help                         Show this help and exit
  --dry-run                      Resolve suite/cases and print the arcane.dual-bench.v1 plan; no live server required
  --qa-root=<dir>                Private profile dir containing encrypted config/providers.json + Local State
  --provider=<id>                Provider id (default: alibaba-token-plan, or the profile's selected provider)
  --model=<id>                   Model id (default: the profile's selected model)
  --thinking=<off|low|medium|high>  Thinking-level override
  --cdp-port=<port>              External Chrome/Foundry CDP port (default: 9230)
  --target-url=<url>             Page URL to attach to (default: http://127.0.0.1:30000/game)
  --transport=<cdp|offscreen>    Page transport (default: cdp; offscreen uses hidden Electron WebContentsView)
  --suite=<name-or-path>         Built-in suite name or path to a custom suite module (default: prep-core)
  --cases=<id1,id2>              Comma-separated case ids (default: all cases in the suite)
  --samples=<n>                  Samples per case (default: 1)
  --task-timeout-ms=<ms>         Per-trial wall-clock budget (default: 180000)
  --experience-target-ms=<ms>    Experience latency target (default: 120000)
  --out=<report.json>            Path for the arcane.dual-bench.v1 report
  --artifacts-dir=<dir>          Persist per-trial evidence bundles under <dir>/trials/<sample>-<caseId>-<arm>/
                                 (context-envelope.json, evidence-diff.json, trial-bundle.json)
  --skills-dir=<dir>             Override skills directory (A/B skill revision comparisons)
  --baseline-skills-dir=<dir>    Run paired interleaved baseline vs candidate arms swapping skills dirs
  --disable-tools=<t1,t2>        Hide comma-separated tools for a tool ablation

Environment: ARCANE_QA_ELECTRON overrides the Electron executable.
`;
}

function hashFileIfExists(file) {
  try { return createHash("sha256").update(fs.readFileSync(file)).digest("hex"); }
  catch { return null; }
}

function hashDirectory(dir) {
  const walk = (current) => fs.readdirSync(current, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const full = path.join(current, entry.name);
      return entry.isDirectory() ? walk(full) : [full];
    });
  const files = walk(dir).map((file) => ({
    path: path.relative(dir, file).split(path.sep).join("/"),
    sha256: createHash("sha256").update(fs.readFileSync(file)).digest("hex"),
  }));
  return {
    sha256: createHash("sha256").update(JSON.stringify(files)).digest("hex"),
    files: files.length,
  };
}

export function buildInputHashes({ skillsDir = null, baselineSkillsDir = null } = {}) {
  const repoRelative = (file) => path.relative(REPO_ROOT, file).split(path.sep).join("/");
  const candidateSkills = skillsDir ? path.resolve(skillsDir) : path.join(HERE, "..", "skills", "prep");
  const baselineSkills = baselineSkillsDir ? path.resolve(baselineSkillsDir) : null;
  const hashSkillDir = (dir) => {
    try { return fs.existsSync(dir) && fs.statSync(dir).isDirectory() ? hashDirectory(dir) : null; }
    catch { return null; }
  };
  const candidateHash = hashSkillDir(candidateSkills);
  const baselineHash = baselineSkills ? hashSkillDir(baselineSkills) : candidateHash;
  return {
    unifiedMdSha256: hashFileIfExists(path.join(HERE, "..", "system-prompts", "unified.md")),
    foundryToolsSha256: hashFileIfExists(path.join(HERE, "..", "src", "main", "foundry-tools.js")),
    runtimeSourceSha256: (() => {
      try {
        const source = fs.readFileSync(path.join(REPO_ROOT, "packages", "foundry-sdk", "src", "runtime-source.ts"), "utf8");
        const match = source.match(/export const runtimeFunction: string = (.*);/);
        return match ? createHash("sha256").update(JSON.parse(match[1])).digest("hex") : null;
      } catch { return null; }
    })(),
    skillsDirSha256: candidateHash?.sha256 ?? null,
    skillsDirFiles: candidateHash?.files ?? 0,
    baselineSkillsDirSha256: baselineHash?.sha256 ?? null,
    baselineSkillsDirFiles: baselineHash?.files ?? 0,
    skillsDir: skillsDir ? path.resolve(skillsDir) : "apps/desktop/skills/prep",
    baselineSkillsDir: baselineSkillsDir ? path.resolve(baselineSkillsDir) : null,
    skillsContents: candidateSkills,
  };
}

/** Build the interleaved (sample, case, arm) schedule used by paired arms. */
export function buildTrialSchedule({ cases, arms, samples }) {
  const schedule = [];
  for (let sample = 0; sample < samples; sample++) {
    for (const caseId of cases) {
      const ordered = sample % 2 ? [...arms].reverse() : arms;
      for (const arm of ordered) schedule.push({ sample, caseId, arm });
    }
  }
  return schedule;
}

export async function buildDryRunReport({ options, suite, startedAt = new Date().toISOString() }) {
  const { buildBenchmarkReport, summarizeTrials } = await import("./benchmark-shared/trace-recorder.mjs");
  const arms = options.baselineSkillsDir ? ["baseline", "candidate"] : ["candidate"];
  const inputsRaw = buildInputHashes({ skillsDir: options.skillsDir, baselineSkillsDir: options.baselineSkillsDir });
  const { skillsContents: _contents, ...inputs } = inputsRaw;
  const schedule = buildTrialSchedule({ cases: suite.cases.map((c) => c.id), arms, samples: options.samples });
  // Readiness plan: the live run requires a private profile with a protected key.
  const missing = [];
  if (!options.qaRoot) missing.push("--qa-root");
  else if (!fs.existsSync(path.join(options.qaRoot, "config", "providers.json"))) missing.push(`${options.qaRoot}/config/providers.json`);
  else if (!fs.existsSync(path.join(options.qaRoot, "Local State"))) missing.push(`${options.qaRoot}/Local State`);
  const readiness = { canRunLive: missing.length === 0, missing };
  const report = buildBenchmarkReport({
    runId: `headless-dry-run-${Date.now()}`,
    track: "app",
    startedAt,
    finishedAt: new Date().toISOString(),
    status: "dry_run",
    model: {
      providerId: options.provider ?? null,
      modelId: options.model ?? null,
      baseUrl: null,
      thinking: options.thinking ?? null,
    },
    target: {
      url: options.targetUrl,
      cdpPort: options.cdpPort,
      profile: (() => {
        try {
          const pathname = new URL(options.targetUrl).pathname;
          return /\/play\.html$|\/lobby\.html$/i.test(pathname) ? "mtcompat" : "foundry";
        } catch { return null; }
      })(),
      worldId: null,
    },
    experiment: {
      suite: suite.name,
      cases: suite.cases.map((c) => c.id),
      arms,
      samplesPerCase: options.samples,
      taskTimeoutMs: options.taskTimeoutMs,
      experienceTargetMs: options.experienceTargetMs,
      commit: null,
      inputs,
      transport: options.transport,
      disableTools: options.disableTools ?? [],
      qaRoot: options.qaRoot ?? null,
      artifactsDir: options.artifactsDir ? path.resolve(options.artifactsDir) : null,
    },
    trials: [],
    schedule,
    readiness,
  });
  // Attach empty-trial summary so the plan is self-describing.
  report.trialSchedule = schedule;
  report.summary = summarizeTrials([]);
  return report;
}

let require;
async function getRequire() {
  if (!require) require = createRequire(import.meta.url);
  return require;
}

export async function main(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr } = {}) {
  let parsed;
  try { parsed = parseArgs(argv); }
  catch (error) { stderr.write(`${error.message}\nUse --help for usage.\n`); return 2; }
  if (parsed.help) { stdout.write(usage()); return 0; }
  let options;
  try { options = validateOptions(parsed.options); }
  catch (error) { stderr.write(`${error.message}\n`); return 2; }

  const { loadSuite, filterCases } = await import("./benchmark-shared/suite-contract.mjs");
  let suite;
  let cases;
  try {
    suite = await loadSuite(options.suite);
    cases = filterCases(suite.cases, options.cases);
  } catch (error) {
    stderr.write(`${error.message}\n`);
    return 2;
  }
  const effectiveSuite = { ...suite, cases };

  if (parsed.dryRun) {
    const report = await buildDryRunReport({ options, suite: effectiveSuite });
    const json = JSON.stringify(report, null, 2);
    if (options.out) {
      fs.mkdirSync(path.dirname(path.resolve(options.out)), { recursive: true });
      fs.writeFileSync(path.resolve(options.out), `${json}\n`);
    }
    stdout.write(`${json}\n`);
    return 0;
  }

  if (!options.qaRoot) {
    stderr.write("--qa-root=<private profile> is required for a live run (use --dry-run for offline planning)\n");
    return 2;
  }
  if (!fs.existsSync(path.join(options.qaRoot, "config", "providers.json"))) {
    stderr.write(`Missing ${path.join(options.qaRoot, "config", "providers.json")}\n`);
    return 2;
  }
  const electron = process.env.ARCANE_QA_ELECTRON || (await getRequire())("electron");
  const env = { ...process.env, ARCANE_QA_NODE: process.env.ARCANE_QA_NODE || process.execPath };
  delete env.ELECTRON_RUN_AS_NODE;
  const childArgs = [FIXTURE, ...argv];
  if (options.out) {
    const out = path.resolve(options.out);
    const index = childArgs.findIndex((item) => item.startsWith("--out=") || item === "--out");
    if (index >= 0) childArgs[index] = `--out=${out}`;
    else if (!childArgs.includes("--out")) childArgs.push(`--out=${out}`);
  }
  if (options.artifactsDir) {
    const artifactsDir = path.resolve(options.artifactsDir);
    const index = childArgs.findIndex((item) => item.startsWith("--artifacts-dir=") || item === "--artifacts-dir");
    if (index >= 0) childArgs[index] = `--artifacts-dir=${artifactsDir}`;
    else childArgs.push(`--artifacts-dir=${artifactsDir}`);
  }
  const child = spawn(electron, childArgs, { env, stdio: "inherit", windowsHide: true });
  return await new Promise((resolve) => {
    child.on("error", (error) => { stderr.write(`${error.message}\n`); resolve(1); });
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

function isEntrypoint() {
  try { return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url); }
  catch { return false; }
}

if (isEntrypoint()) {
  const code = await main();
  if (code !== 0) process.exitCode = code;
}
