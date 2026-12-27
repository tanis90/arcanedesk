// 16-Case D&D 5e Rules Ruling A/B Evaluation Runner (CLI launcher + report formatter).
//
// Compares paired interleaved trials inside Electron headless mode:
//   - arm0_prior_web: Model prior (+ web_search / web_fetch if configured in profile;
//                     NO content_5e_fetch, NO shell/file tools, empty isolated temp cwd)
//   - arm2_content_5e_fetch: Same model, same thinking/temperature, same empty isolated
//                            temp cwd, with content_5e_fetch enabled (+ web_search / web_fetch)
//
// `--dry-run` validates all 16 deterministic rubric evaluators and prints the plan
// without requiring `--qa-root` or live API credentials.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  RULES_RULING_CASES,
  RULES_RULING_GROUPS,
  filterRulingCases,
  validateRulingCaseRubrics,
} from "./fixtures/rules-ruling-cases.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const WORKER_FIXTURE = fileURLToPath(new URL("./fixtures/rules-ruling-ab-worker.cjs", import.meta.url));

export const RULING_REPORT_SCHEMA = "arcane.rules-ruling-ab.v1";
export const ARMS = Object.freeze(["arm0_prior_web", "arm2_content_5e_fetch"]);

export const DEFAULT_OPTIONS = Object.freeze({
  qaRoot: null,
  provider: null,
  model: null,
  thinking: null,
  cases: null,
  samples: 1,
  concurrency: 2,
  taskTimeoutMs: 120_000,
  out: null,
  artifactsDir: null,
});

const VALUE_FLAGS = new Map([
  ["qa-root", "qaRoot"],
  ["provider", "provider"],
  ["model", "model"],
  ["thinking", "thinking"],
  ["cases", "cases"],
  ["samples", "samples"],
  ["concurrency", "concurrency"],
  ["task-timeout-ms", "taskTimeoutMs"],
  ["out", "out"],
  ["artifacts-dir", "artifactsDir"],
]);

function coerceValue(key, raw) {
  if (key === "samples" || key === "concurrency" || key === "taskTimeoutMs") {
    const num = Number(raw);
    if (!Number.isFinite(num)) {
      const flagName = [...VALUE_FLAGS].find(([, v]) => v === key)?.[0] ?? key;
      throw new Error(`--${flagName} requires a number`);
    }
    return num;
  }
  return raw;
}

export function parseArgs(argv) {
  const options = { ...DEFAULT_OPTIONS };
  const booleans = new Set();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      booleans.add("help");
      continue;
    }
    if (arg === "--dry-run") {
      booleans.add("dryRun");
      continue;
    }
    if (!arg.startsWith("--")) throw new Error(`Unexpected positional argument: ${arg}`);
    const eq = arg.indexOf("=");
    const name = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    if (!VALUE_FLAGS.has(name)) throw new Error(`Unknown option: --${name}`);
    let raw;
    if (eq >= 0) {
      raw = arg.slice(eq + 1);
    } else {
      raw = argv[++i];
      if (raw === undefined) throw new Error(`--${name} requires a value`);
    }
    const key = VALUE_FLAGS.get(name);
    options[key] = coerceValue(key, raw);
  }
  return { options, help: booleans.has("help"), dryRun: booleans.has("dryRun") };
}

export function validateOptions(options) {
  if (options.thinking != null && !["off", "low", "medium", "high"].includes(options.thinking)) {
    throw new Error(`Unknown --thinking: ${options.thinking}`);
  }
  if (!Number.isInteger(options.samples) || options.samples < 1 || options.samples > 20) {
    throw new Error("--samples must be an integer between 1 and 20");
  }
  if (!Number.isInteger(options.concurrency) || options.concurrency < 1 || options.concurrency > 8) {
    throw new Error("--concurrency must be an integer between 1 and 8");
  }
  if (!Number.isFinite(options.taskTimeoutMs) || options.taskTimeoutMs < 5_000) {
    throw new Error("--task-timeout-ms must be >= 5000");
  }
  return options;
}

export function usage() {
  return `Usage: node apps/desktop/test/run-rules-ruling-ab.mjs [options]

Runs the 16-case D&D 5e Rules Ruling A/B Benchmark headlessly via Electron AgentHost,
comparing arm0_prior_web (model prior + optional web_search/web_fetch, isolated empty cwd)
against arm2_content_5e_fetch (+ content_5e_fetch 2014/2024 rules/feats/spells/classes).

Options:
  --help                         Show this help and exit
  --dry-run                      Validate all 16 case rubrics and print A/B trial schedule (no API keys needed)
  --qa-root=<dir>                Private profile dir containing encrypted config/providers.json + Local State
  --provider=<id>                Provider id override (defaults to profile's selected provider)
  --model=<id>                   Model id override (defaults to profile's selected model)
  --thinking=<off|low|medium|high>  Thinking-level override
  --cases=<id1,id2>              Comma-separated case ids or group ids (default: all 16 cases)
  --samples=<n>                  Paired samples per case (default: 1)
  --concurrency=<n>              Concurrent isolated AgentHost trials (1..8, default: 2)
  --task-timeout-ms=<ms>         Per-trial timeout in ms (default: 120000)
  --out=<report.json>            Output JSON report path
  --artifacts-dir=<dir>          Optional directory to persist per-trial traces and answers
`;
}

export function buildInterleavedSchedule({ cases, arms = ARMS, samples = 1 }) {
  const schedule = [];
  for (let sample = 0; sample < samples; sample++) {
    for (let idx = 0; idx < cases.length; idx++) {
      const testCase = cases[idx];
      // Interleave arm order across cases/samples to eliminate warm-cache bias.
      const ordered = (sample + idx) % 2 === 1 ? [...arms].reverse() : [...arms];
      for (const arm of ordered) {
        schedule.push({
          trialIndex: schedule.length,
          sample,
          caseId: testCase.id,
          group: testCase.group,
          arm,
        });
      }
    }
  }
  return schedule;
}

/** Aggregate per-arm metrics, group breakdown, latency, and tool call counts. */
export function summarizeRulingAbTrials(trials = [], cases = RULES_RULING_CASES) {
  const caseById = new Map(cases.map((c) => [c.id, c]));
  const groupKeys = Object.keys(RULES_RULING_GROUPS);

  const summarizeArm = (arm) => {
    const armTrials = trials.filter((t) => t.arm === arm);
    const total = armTrials.length;
    const passed = armTrials.filter((t) => t.evaluation?.passed === true).length;
    const avgScore = total
      ? Number((armTrials.reduce((acc, t) => acc + (Number(t.evaluation?.score) || 0), 0) / total).toFixed(4))
      : 0;
    const avgLatencyMs = total
      ? Math.round(armTrials.reduce((acc, t) => acc + (Number(t.ms) || 0), 0) / total)
      : 0;
    const trapsTriggered = armTrials.filter((t) => Boolean(t.evaluation?.trapTriggered)).length;
    const toolCallsByName = {};
    let totalToolCalls = 0;
    for (const t of armTrials) {
      for (const call of t.toolCalls ?? []) {
        totalToolCalls += 1;
        const name = call?.name ?? "unknown";
        toolCallsByName[name] = (toolCallsByName[name] ?? 0) + 1;
      }
    }

    const byGroup = {};
    for (const gKey of groupKeys) {
      const gTrials = armTrials.filter((t) => (t.group ?? caseById.get(t.caseId)?.group) === gKey);
      const gPassed = gTrials.filter((t) => t.evaluation?.passed === true).length;
      const gAvgScore = gTrials.length
        ? Number((gTrials.reduce((acc, t) => acc + (Number(t.evaluation?.score) || 0), 0) / gTrials.length).toFixed(4))
        : 0;
      byGroup[gKey] = {
        total: gTrials.length,
        passed: gPassed,
        accuracy: gTrials.length ? Number((gPassed / gTrials.length).toFixed(4)) : 0,
        avgScore: gAvgScore,
      };
    }

    return {
      arm,
      total,
      passed,
      accuracy: total ? Number((passed / total).toFixed(4)) : 0,
      avgScore,
      trapsTriggered,
      avgLatencyMs,
      totalToolCalls,
      avgToolCalls: total ? Number((totalToolCalls / total).toFixed(2)) : 0,
      toolCallsByName,
      byGroup,
    };
  };

  const arm0 = summarizeArm("arm0_prior_web");
  const arm2 = summarizeArm("arm2_content_5e_fetch");

  // Paired per-case comparison (sample 0 or aggregated across samples).
  const caseComparisons = cases.map((c) => {
    const t0 = trials.find((t) => t.caseId === c.id && t.arm === "arm0_prior_web") ?? null;
    const t2 = trials.find((t) => t.caseId === c.id && t.arm === "arm2_content_5e_fetch") ?? null;
    return {
      caseId: c.id,
      group: c.group,
      title: c.title,
      arm0Passed: t0 ? Boolean(t0.evaluation?.passed) : null,
      arm0Score: t0 ? t0.evaluation?.score ?? 0 : null,
      arm0Trap: t0?.evaluation?.trapTriggered ?? null,
      arm0Tools: t0 ? (t0.toolCalls ?? []).length : null,
      arm2Passed: t2 ? Boolean(t2.evaluation?.passed) : null,
      arm2Score: t2 ? t2.evaluation?.score ?? 0 : null,
      arm2Trap: t2?.evaluation?.trapTriggered ?? null,
      arm2Tools: t2 ? (t2.toolCalls ?? []).length : null,
    };
  });

  return {
    arms: {
      arm0_prior_web: arm0,
      arm2_content_5e_fetch: arm2,
    },
    delta: {
      passedDiff: arm2.passed - arm0.passed,
      accuracyDiff: Number((arm2.accuracy - arm0.accuracy).toFixed(4)),
      avgScoreDiff: Number((arm2.avgScore - arm0.avgScore).toFixed(4)),
      trapsReduced: arm0.trapsTriggered - arm2.trapsTriggered,
    },
    caseComparisons,
  };
}

/** Render a clean Markdown A/B comparison table from a report object. */
export function formatRulingAbMarkdownSummary(report) {
  const s0 = report.summary?.arms?.arm0_prior_web;
  const s2 = report.summary?.arms?.arm2_content_5e_fetch;
  if (!s0 || !s2) return "";

  const fmtAcc = (p, t) => (t > 0 ? `${p}/${t} (${((p / t) * 100).toFixed(1)}%)` : "0/0 (n/a)");
  const fmtTools = (byName, total) => {
    const entries = Object.entries(byName ?? {});
    if (!entries.length) return `${total} (none)`;
    return `${total} (${entries.map(([k, v]) => `${k}:${v}`).join(", ")})`;
  };

  const lines = [
    `### D&D 5e Rules Ruling A/B Summary (\`${report.runId}\`)`,
    "",
    `- **Status**: \`${report.status}\` | **Model**: \`${report.model?.providerId ?? "unresolved"}/${report.model?.modelId ?? "unresolved"}\` | **Thinking**: \`${report.model?.thinking ?? "default"}\` | **Concurrency**: \`${report.experiment?.concurrency ?? 1}\``,
    "",
    "| Metric | `arm0_prior_web` | `arm2_content_5e_fetch` | Delta (`arm2 - arm0`) |",
    "| :--- | :---: | :---: | :---: |",
    `| **Overall Accuracy** | ${fmtAcc(s0.passed, s0.total)} | ${fmtAcc(s2.passed, s2.total)} | ${s2.passed - s0.passed >= 0 ? "+" : ""}${s2.passed - s0.passed} cases (${((s2.accuracy - s0.accuracy) * 100).toFixed(1)} pp) |`,
    `| **Average Rubric Score (0..1)** | ${s0.avgScore.toFixed(3)} | ${s2.avgScore.toFixed(3)} | ${s2.avgScore - s0.avgScore >= 0 ? "+" : ""}${(s2.avgScore - s0.avgScore).toFixed(3)} |`,
    `| **Group A (Version Confusion)** | ${fmtAcc(s0.byGroup.A_version_confusion.passed, s0.byGroup.A_version_confusion.total)} | ${fmtAcc(s2.byGroup.A_version_confusion.passed, s2.byGroup.A_version_confusion.total)} | ${s2.byGroup.A_version_confusion.passed - s0.byGroup.A_version_confusion.passed >= 0 ? "+" : ""}${s2.byGroup.A_version_confusion.passed - s0.byGroup.A_version_confusion.passed} |`,
    `| **Group B (2024 Mechanics)** | ${fmtAcc(s0.byGroup.B_2024_mechanics.passed, s0.byGroup.B_2024_mechanics.total)} | ${fmtAcc(s2.byGroup.B_2024_mechanics.passed, s2.byGroup.B_2024_mechanics.total)} | ${s2.byGroup.B_2024_mechanics.passed - s0.byGroup.B_2024_mechanics.passed >= 0 ? "+" : ""}${s2.byGroup.B_2024_mechanics.passed - s0.byGroup.B_2024_mechanics.passed} |`,
    `| **Group C (Environment Edge)** | ${fmtAcc(s0.byGroup.C_environment_edge.passed, s0.byGroup.C_environment_edge.total)} | ${fmtAcc(s2.byGroup.C_environment_edge.passed, s2.byGroup.C_environment_edge.total)} | ${s2.byGroup.C_environment_edge.passed - s0.byGroup.C_environment_edge.passed >= 0 ? "+" : ""}${s2.byGroup.C_environment_edge.passed - s0.byGroup.C_environment_edge.passed} |`,
    `| **Group D (Feat Changes)** | ${fmtAcc(s0.byGroup.D_feat_changes.passed, s0.byGroup.D_feat_changes.total)} | ${fmtAcc(s2.byGroup.D_feat_changes.passed, s2.byGroup.D_feat_changes.total)} | ${s2.byGroup.D_feat_changes.passed - s0.byGroup.D_feat_changes.passed >= 0 ? "+" : ""}${s2.byGroup.D_feat_changes.passed - s0.byGroup.D_feat_changes.passed} |`,
    `| **Hallucination Traps Hit** | ${s0.trapsTriggered} | ${s2.trapsTriggered} | ${s2.trapsTriggered - s0.trapsTriggered} |`,
    `| **Average Latency (ms)** | ${s0.avgLatencyMs} ms | ${s2.avgLatencyMs} ms | ${s2.avgLatencyMs - s0.avgLatencyMs >= 0 ? "+" : ""}${s2.avgLatencyMs - s0.avgLatencyMs} ms |`,
    `| **Tool Calls** | ${fmtTools(s0.toolCallsByName, s0.totalToolCalls)} | ${fmtTools(s2.toolCallsByName, s2.totalToolCalls)} | ${s2.totalToolCalls - s0.totalToolCalls >= 0 ? "+" : ""}${s2.totalToolCalls - s0.totalToolCalls} |`,
  ];

  if (Array.isArray(report.trials) && report.trials.length > 0) {
    lines.push(
      "",
      "| Case ID | Group | `arm0` | `arm2` | `arm0` Score | `arm2` Score | `arm2` Tools |",
      "| :--- | :---: | :---: | :---: | :---: | :---: | :---: |",
    );
    for (const row of report.summary.caseComparisons ?? []) {
      const b0 = row.arm0Passed === null ? "-" : row.arm0Passed ? "PASS" : `FAIL${row.arm0Trap ? " (TRAP)" : ""}`;
      const b2 = row.arm2Passed === null ? "-" : row.arm2Passed ? "PASS" : `FAIL${row.arm2Trap ? " (TRAP)" : ""}`;
      const gShort = RULES_RULING_GROUPS[row.group]?.short ?? row.group;
      lines.push(
        `| \`${row.caseId}\` | ${gShort} | ${b0} | ${b2} | ${row.arm0Score == null ? "-" : row.arm0Score.toFixed(2)} | ${row.arm2Score == null ? "-" : row.arm2Score.toFixed(2)} | ${row.arm2Tools ?? "-"} |`,
      );
    }
  }

  return lines.join("\n");
}

function hashFileIfExists(file) {
  try {
    return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch {
    return null;
  }
}

export function buildDryRunReport({ options, cases }) {
  const rubricValidation = validateRulingCaseRubrics();
  const schedule = buildInterleavedSchedule({ cases, arms: ARMS, samples: options.samples });
  const missing = [];
  if (!options.qaRoot) missing.push("--qa-root");
  else if (!fs.existsSync(path.join(options.qaRoot, "config", "providers.json"))) {
    missing.push(`${options.qaRoot}/config/providers.json`);
  } else if (!fs.existsSync(path.join(options.qaRoot, "Local State"))) {
    missing.push(`${options.qaRoot}/Local State`);
  }

  const casesFile = fileURLToPath(new URL("./fixtures/rules-ruling-cases.mjs", import.meta.url));
  const report = {
    schema: RULING_REPORT_SCHEMA,
    runId: `rules-ruling-dry-run-${Date.now()}`,
    status: "dry_run",
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    model: {
      providerId: options.provider ?? null,
      modelId: options.model ?? null,
      thinking: options.thinking ?? "provider-default",
    },
    experiment: {
      arms: [...ARMS],
      totalCases: cases.length,
      cases: cases.map((c) => ({ id: c.id, group: c.group, title: c.title })),
      samplesPerCase: options.samples,
      totalScheduledTrials: schedule.length,
      concurrency: options.concurrency,
      taskTimeoutMs: options.taskTimeoutMs,
      isolation: {
        cwd: "isolated-empty-temp-dir",
        skills: "none",
        arm0AllowedTools: ["web_search", "web_fetch"],
        arm2AllowedTools: ["content_5e_fetch", "web_search", "web_fetch"],
      },
      inputs: {
        casesFileSha256: hashFileIfExists(casesFile),
        workerFileSha256: hashFileIfExists(WORKER_FIXTURE),
        contentPackToolsSha256: hashFileIfExists(path.join(REPO_ROOT, "apps", "desktop", "src", "main", "content-pack-tools.js")),
      },
    },
    rubricSelfTest: rubricValidation,
    readiness: {
      canRunLive: missing.length === 0,
      missing,
    },
    schedule,
    trials: [],
    summary: summarizeRulingAbTrials([], cases),
  };
  return report;
}

let cachedRequire = null;
function getRequire() {
  if (!cachedRequire) cachedRequire = createRequire(import.meta.url);
  return cachedRequire;
}

export async function main(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr } = {}) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    stderr.write(`${error.message}\nUse --help for usage.\n`);
    return 2;
  }
  if (parsed.help) {
    stdout.write(usage());
    return 0;
  }

  let options;
  let cases;
  try {
    options = validateOptions(parsed.options);
    cases = filterRulingCases(RULES_RULING_CASES, options.cases);
  } catch (error) {
    stderr.write(`${error.message}\n`);
    return 2;
  }

  if (parsed.dryRun) {
    const report = buildDryRunReport({ options, cases });
    const json = JSON.stringify(report, null, 2);
    if (options.out) {
      const outPath = path.resolve(options.out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${json}\n`);
    }
    stdout.write(`${json}\n\n${formatRulingAbMarkdownSummary(report)}\n`);
    return 0;
  }

  if (!options.qaRoot) {
    stderr.write("--qa-root=<private profile> is required for a live run (use --dry-run for offline verification)\n");
    return 2;
  }
  if (!fs.existsSync(path.join(options.qaRoot, "config", "providers.json"))) {
    stderr.write(`Missing ${path.join(options.qaRoot, "config", "providers.json")}\n`);
    return 2;
  }
  if (!fs.existsSync(path.join(options.qaRoot, "Local State"))) {
    stderr.write(`Missing ${path.join(options.qaRoot, "Local State")}\n`);
    return 2;
  }

  const electron = process.env.ARCANE_QA_ELECTRON || getRequire()("electron");
  const env = { ...process.env, ARCANE_QA_NODE: process.env.ARCANE_QA_NODE || process.execPath };
  delete env.ELECTRON_RUN_AS_NODE;

  const childArgs = [WORKER_FIXTURE, ...argv];
  if (options.out) {
    const out = path.resolve(options.out);
    const idx = childArgs.findIndex((item) => item.startsWith("--out=") || item === "--out");
    if (idx >= 0) {
      if (childArgs[idx] === "--out") childArgs.splice(idx, 2, `--out=${out}`);
      else childArgs[idx] = `--out=${out}`;
    } else {
      childArgs.push(`--out=${out}`);
    }
  }
  if (options.artifactsDir) {
    const artifactsDir = path.resolve(options.artifactsDir);
    const idx = childArgs.findIndex((item) => item.startsWith("--artifacts-dir=") || item === "--artifacts-dir");
    if (idx >= 0) {
      if (childArgs[idx] === "--artifacts-dir") childArgs.splice(idx, 2, `--artifacts-dir=${artifactsDir}`);
      else childArgs[idx] = `--artifacts-dir=${artifactsDir}`;
    } else {
      childArgs.push(`--artifacts-dir=${artifactsDir}`);
    }
  }

  const child = spawn(electron, childArgs, { env, stdio: "inherit", windowsHide: true });
  return await new Promise((resolve) => {
    child.on("error", (error) => {
      stderr.write(`${error.message}\n`);
      resolve(1);
    });
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

function isEntrypoint() {
  try {
    return Boolean(process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  const code = await main();
  if (code !== 0) process.exitCode = code;
}
