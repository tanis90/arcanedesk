import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  computeArmMetrics,
  main,
  parseSummarizerArgs,
  quantile,
  renderMarkdown,
  runSummarizer,
  stats,
  summarizeBenchmark,
} from "./summarize-dual-benchmark.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(__dirname, "summarize-dual-benchmark.mjs");

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTrial(overrides = {}) {
  return {
    sample: 0,
    caseId: "create_npc",
    arm: "candidate",
    track: "cli",
    state: "completed",
    ms: 10_000,
    withinExperienceTarget: true,
    verified: { ok: true, details: {} },
    success: true,
    turns: 3,
    toolCalls: [{ name: "powershell", ms: 500, isError: false, status: "completed", code: null, resultBytes: 100 }],
    skillReads: ["arcanedesk-cli/SKILL.md"],
    cliCommands: ["arcanedesk-cli actor create --name X"],
    errorCount: 0,
    indeterminateCount: 0,
    usage: { inputTokens: 1000, cacheReadTokens: 200, outputTokens: 100, reasoningTokens: 50 },
    tracePath: "trace.jsonl",
    ...overrides,
  };
}

function makeReport({ runId = "run-1", track = "cli", arms = ["candidate"], cases = ["create_npc"], trials = [], samplesPerCase = 1, status = "completed" } = {}) {
  return {
    schema: "arcane.dual-bench.v1",
    runId,
    track,
    startedAt: "2026-12-24T00:00:00.000Z",
    finishedAt: "2026-12-24T00:10:00.000Z",
    status,
    model: { providerId: "qa", modelId: "model-x", baseUrl: "https://api.test/v1", thinking: "medium" },
    target: { url: "http://127.0.0.1:30000/game", cdpPort: 9230, profile: "foundry", worldId: "COS" },
    experiment: {
      suite: "prep-core", cases, arms, samplesPerCase, taskTimeoutMs: 180000,
      experienceTargetMs: 120000, commit: "abc123", inputs: {},
    },
    trials,
  };
}

test("quantile and stats: p95 equals max on small N", () => {
  assert.equal(quantile([], 0.5), null);
  assert.equal(quantile([5], 0.5), 5);
  assert.equal(quantile([5, 1, 3], 0.5), 3);
  assert.equal(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.95), 10);
  assert.deepEqual(stats([10, 20]), { n: 2, p50: 10, p95: 20, mean: 15 });
});

test("computeArmMetrics tracks success rate, within120s, latency, and behavior means", () => {
  const trials = [
    makeTrial({ sample: 0, ms: 10_000 }),
    makeTrial({ sample: 1, ms: 30_000, turns: 5, toolCalls: [{}, {}, {}], skillReads: ["a/SKILL.md", "b/SKILL.md"], usage: { inputTokens: 3000, cacheReadTokens: 0, outputTokens: 300, reasoningTokens: 150 }, errorCount: 1 }),
    makeTrial({ sample: 2, ms: 200_000, state: "failed", verified: { ok: false }, success: false }),
    makeTrial({ sample: 3, ms: 4_000, state: "completed", verified: { ok: false }, success: false }),
  ];
  const metrics = computeArmMetrics(trials);
  assert.equal(metrics.n, 4);
  assert.equal(metrics.succeeded, 2);
  assert.equal(metrics.failed, 2);
  assert.equal(metrics.successRate, 0.5);
  assert.equal(metrics.within120s, 2);
  assert.equal(metrics.within120sRate, 0.5);
  // Only successful trial latencies feed p50/p95.
  assert.equal(metrics.p50Ms, 10_000);
  assert.equal(metrics.p95Ms, 30_000);
  // All-attempts mean includes failed trials (10k+30k+200k+4k)/4.
  assert.equal(metrics.meanMs, 61_000);
  assert.equal(metrics.meanTurns, 3.5);
  assert.equal(metrics.meanToolCallCount, 1.5);
  assert.equal(metrics.meanSkillReadCount, 1.25);
  assert.equal(metrics.errorCount, 1);
  assert.equal(metrics.indeterminateCount, 0);
  // Mean of per-trial usage across all 4 trials: input [1000,3000,1000,1000] => 1500.
  assert.deepEqual(metrics.usage, { inputTokens: 1500, cacheReadTokens: 150, outputTokens: 150, reasoningTokens: 75 });
  assert.equal(metrics.failedTrials.length, 2);
  assert.deepEqual(metrics.failedTrials.map((f) => f.sample), [2, 3]);
});

test("single-report interleaved A/B: paired deltas, wins and failures are never latency wins", () => {
  // 4 samples per arm across two cases.
  // create_npc: before [10s, 12s, 20s, 8s failed], after [8s, 10s, 25s, 3s failed fast]
  // -> both succeeded pairs: samples 0,1,2 (3 pairs); after faster on 0,1 => wins=2/3.
  // -> p50: before successful [10,12,20] => 12s; after successful [8,10,25] => 10s; delta = -16.67%.
  // -> sample 3: before failed (8s), after failed fast (3s) => must NOT count as a win.
  const trials = [
    makeTrial({ caseId: "create_npc", arm: "before", sample: 0, ms: 10_000 }),
    makeTrial({ caseId: "create_npc", arm: "after", sample: 0, ms: 8_000 }),
    makeTrial({ caseId: "create_npc", arm: "before", sample: 1, ms: 12_000 }),
    makeTrial({ caseId: "create_npc", arm: "after", sample: 1, ms: 10_000 }),
    makeTrial({ caseId: "create_npc", arm: "before", sample: 2, ms: 20_000 }),
    makeTrial({ caseId: "create_npc", arm: "after", sample: 2, ms: 25_000 }),
    makeTrial({ caseId: "create_npc", arm: "before", sample: 3, ms: 8_000, state: "failed", verified: { ok: false }, success: false }),
    makeTrial({ caseId: "create_npc", arm: "after", sample: 3, ms: 3_000, state: "failed", verified: { ok: false }, success: false }),
    // grant_items: single sample, both succeed, after slower => 0/1 wins, +50%.
    makeTrial({ caseId: "grant_items", arm: "before", sample: 0, ms: 10_000 }),
    makeTrial({ caseId: "grant_items", arm: "after", sample: 0, ms: 15_000 }),
  ];
  const report = makeReport({ arms: ["before", "after"], cases: ["create_npc", "grant_items"], samplesPerCase: 4, trials });
  const summary = summarizeBenchmark({ report });
  assert.equal(summary.mode, "paired-ab");
  assert.equal(summary.crossTrack, false);
  const row = summary.cases.find((c) => c.caseId === "create_npc");
  assert.equal(row.before.successRate, 0.75);
  assert.equal(row.after.successRate, 0.75);
  assert.equal(row.before.p50Ms, 12_000);
  assert.equal(row.after.p50Ms, 10_000);
  assert.equal(row.paired.bothSucceededCount, 3);
  assert.equal(row.paired.afterFasterCount, 2);
  assert.equal(row.paired.pairedWinRate, 0.6667);
  assert.equal(row.paired.p50DeltaPct, -16.67);
  // Failed-fast trial is in pairs but not counted.
  const failedPair = row.paired.pairs.find((p) => p.sample === 3);
  assert.equal(failedPair.bothSucceeded, false);
  assert.equal(failedPair.fasterSide, null);
  assert.equal(failedPair.changePct, null);
  const grant = summary.cases.find((c) => c.caseId === "grant_items");
  assert.equal(grant.paired.bothSucceededCount, 1);
  assert.equal(grant.paired.afterFasterCount, 0);
  assert.equal(grant.paired.p50DeltaPct, 50);
  assert.equal(summary.aggregate.paired.bothSucceededCount, 4);
  assert.equal(summary.aggregate.paired.afterFasterCount, 2);
  assert.equal(summary.aggregate.paired.pairedWinRate, 0.5);
  // Aggregate p50 across both arms: before [12, 10] => 10; after [10, 15] => 10 => 0%.
  assert.equal(summary.aggregate.before.p50Ms, 10_000);
  assert.equal(summary.aggregate.after.p50Ms, 10_000);
  assert.equal(summary.aggregate.paired.p50DeltaPct, 0);
  // Markdown output contains per-case table and paired details before aggregate.
  const markdown = renderMarkdown(summary);
  assert.ok(markdown.indexOf("## Per-case") < markdown.indexOf("## Aggregate"));
  assert.equal(summary.reports.after.runId, "run-1");
  assert.match(markdown, /- After \(`after`\): cli track/);
  assert.match(markdown, /create_npc/);
  assert.match(markdown, /2\/3/);
  assert.match(markdown, /-16\.7%/);
  assert.match(markdown, /sample 3/);
});

test("single-report single-arm summarizes one arm without paired fields", () => {
  const report = makeReport({
    arms: ["candidate"],
    cases: ["create_npc"],
    samplesPerCase: 2,
    trials: [makeTrial({ sample: 0, ms: 9_000 }), makeTrial({ sample: 1, ms: 11_000, verified: { ok: false }, success: false })],
  });
  const summary = summarizeBenchmark({ report });
  assert.equal(summary.mode, "single-report");
  const row = summary.cases[0];
  assert.equal(row.paired, undefined);
  assert.equal(row.after, undefined);
  assert.equal(row.before.successRate, 0.5);
  assert.equal(row.before.p50Ms, 9_000);
  assert.equal(row.before.p95Ms, 9_000);
  assert.equal(row.before.meanMs, 10_000);
  const markdown = renderMarkdown(summary);
  assert.ok(!markdown.includes("| After"));
  assert.match(markdown, /Failure accounting/);
});

test("two-report --before vs --after comparison computes per-case and aggregate deltas", () => {
  const before = makeReport({
    runId: "before-1", arms: ["candidate"], cases: ["create_npc"], samplesPerCase: 2,
    trials: [makeTrial({ sample: 0, ms: 20_000, turns: 6 }), makeTrial({ sample: 1, ms: 24_000, turns: 8 })],
  });
  const after = makeReport({
    runId: "after-1", arms: ["candidate"], cases: ["create_npc"], samplesPerCase: 2,
    trials: [makeTrial({ sample: 0, ms: 10_000, turns: 3 }), makeTrial({ sample: 1, ms: 12_000, turns: 4 })],
  });
  const summary = summarizeBenchmark({ before, after, labelBefore: "Baseline", labelAfter: "Candidate" });
  assert.equal(summary.mode, "paired-ab");
  assert.equal(summary.labels.before, "Baseline");
  assert.equal(summary.labels.after, "Candidate");
  const row = summary.cases[0];
  assert.equal(row.before.p50Ms, 20_000);
  assert.equal(row.after.p50Ms, 10_000);
  assert.equal(row.paired.p50DeltaPct, -50);
  assert.equal(row.paired.bothSucceededCount, 2);
  assert.equal(row.paired.afterFasterCount, 2);
  assert.equal(row.paired.pairedWinRate, 1);
  assert.equal(row.before.meanTurns, 7);
  assert.equal(row.after.meanTurns, 3.5);
  assert.equal(summary.aggregate.paired.p50DeltaPct, -50);
  const markdown = renderMarkdown(summary);
  assert.match(markdown, /Baseline/);
  assert.match(markdown, /Candidate/);
  assert.match(markdown, /-50\.0%/);
});

test("two-report app vs cli cross-track comparison flags crossTrack", () => {
  const app = makeReport({
    runId: "app-1", track: "app", arms: ["candidate"], cases: ["create_npc"], samplesPerCase: 1,
    trials: [makeTrial({ sample: 0, arm: "candidate", track: "app", ms: 10_000, toolCalls: [{}, {}, {}] })],
  });
  const cli = makeReport({
    runId: "cli-1", track: "cli", arms: ["candidate"], cases: ["create_npc"], samplesPerCase: 1,
    trials: [makeTrial({ sample: 0, arm: "candidate", track: "cli", ms: 15_000, toolCalls: [{}], skillReads: [] })],
  });
  const summary = summarizeBenchmark({ before: app, after: cli });
  assert.equal(summary.crossTrack, true);
  assert.equal(summary.labels.before, "app");
  assert.equal(summary.labels.after, "cli");
  assert.equal(summary.cases[0].paired.p50DeltaPct, 50);
  assert.ok(summary.caveats.some((c) => /Cross-track comparison/.test(c)));
  const markdown = renderMarkdown(summary);
  assert.match(markdown, /cross-track/);
  assert.match(markdown, /app track/);
  assert.match(markdown, /cli track/);
});

test("case present in only one report still appears and is not a paired win", () => {
  const before = makeReport({
    arms: ["candidate"], cases: ["create_npc", "grant_items"], samplesPerCase: 1,
    trials: [makeTrial({ caseId: "create_npc", sample: 0, ms: 10_000 }), makeTrial({ caseId: "grant_items", sample: 0, ms: 12_000 })],
  });
  const after = makeReport({
    arms: ["candidate"], cases: ["create_npc"], samplesPerCase: 1,
    trials: [makeTrial({ caseId: "create_npc", sample: 0, ms: 8_000 })],
  });
  const summary = summarizeBenchmark({ before, after });
  assert.deepEqual(summary.cases.map((c) => c.caseId), ["create_npc", "grant_items"]);
  const missing = summary.cases.find((c) => c.caseId === "grant_items");
  assert.equal(missing.after.n, 0);
  assert.equal(missing.after.successRate, null);
  assert.equal(missing.paired.bothSucceededCount, 0);
  assert.equal(missing.paired.afterFasterCount, 0);
  assert.equal(missing.paired.p50DeltaPct, null);
});

test("summarizer rejects invalid reports and arguments", () => {
  assert.throws(() => summarizeBenchmark({ report: null }), /Provide --report/);
  // A single --before or --after report is allowed to summarize standalone.
  assert.throws(() => summarizeBenchmark({}), /Provide --report/);
  assert.throws(() => summarizeBenchmark({ report: { schema: "wrong", trials: [] } }), /unsupported schema/);
  assert.throws(() => parseSummarizerArgs(["--format=xml"]), /Invalid --format/);
  assert.throws(() => parseSummarizerArgs(["--nope=1"]), /Unknown option/);
  const report = makeReport({ arms: ["a", "b", "c"], trials: [makeTrial({ arm: "a" }), makeTrial({ arm: "b" }), makeTrial({ arm: "c" })] });
  assert.throws(() => summarizeBenchmark({ report }), /expected 1 or 2/);
});

test("CLI entry writes markdown to stdout, json to --out, and supports --help", () => {
  const dir = tmpDir("dual-summary-");
  try {
    const beforePath = path.join(dir, "before.json");
    const afterPath = path.join(dir, "after.json");
    const outPath = path.join(dir, "summary.json");
    fs.writeFileSync(beforePath, JSON.stringify(makeReport({
      runId: "b", arms: ["candidate"], cases: ["create_npc"], samplesPerCase: 1,
      trials: [makeTrial({ sample: 0, ms: 10_000 })],
    })));
    fs.writeFileSync(afterPath, JSON.stringify(makeReport({
      runId: "a", arms: ["candidate"], cases: ["create_npc"], samplesPerCase: 1,
      trials: [makeTrial({ sample: 0, ms: 5_000 })],
    })));

    const help = spawnSync(process.execPath, [SCRIPT, "--help"], { encoding: "utf8" });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /--report=/);
    assert.match(help.stdout, /--before=/);

    const reportMode = spawnSync(process.execPath, [SCRIPT, `--report=${beforePath}`, "--format=markdown"], { encoding: "utf8" });
    assert.equal(reportMode.status, 0, reportMode.stderr);
    assert.match(reportMode.stdout, /# Dual Benchmark Summary/);
    assert.match(reportMode.stdout, /## Per-case/);

    const compareJson = spawnSync(process.execPath, [
      SCRIPT, `--before=${beforePath}`, `--after=${afterPath}`,
      "--label-before=Before", "--label-after=After", "--format=json", `--out=${outPath}`,
    ], { encoding: "utf8" });
    assert.equal(compareJson.status, 0, compareJson.stderr);
    const summary = JSON.parse(fs.readFileSync(outPath, "utf8"));
    assert.equal(summary.mode, "paired-ab");
    assert.equal(summary.labels.before, "Before");
    assert.equal(summary.labels.after, "After");
    assert.equal(summary.cases[0].paired.p50DeltaPct, -50);
    assert.equal(summary.cases[0].paired.afterFasterCount, 1);

    // Entry module main() works with --out and prints nothing to stdout.
    const result = runSummarizer({ report: beforePath, format: "json" });
    assert.equal(result.summary.mode, "single-report");
    assert.equal(JSON.parse(result.output).cases[0].before.p50Ms, 10_000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI exits non-zero for a report with the wrong schema", () => {
  const dir = tmpDir("dual-summary-bad-");
  try {
    const bad = path.join(dir, "bad.json");
    fs.writeFileSync(bad, JSON.stringify({ schema: "legacy", trials: [] }));
    const result = spawnSync(process.execPath, [SCRIPT, `--report=${bad}`], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /unsupported schema/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("main() returns 0 for a valid single-report markdown run", () => {
  const dir = tmpDir("dual-summary-main-");
  const originalLog = console.log;
  const originalWrite = process.stdout.write;
  const captured = [];
  console.log = (...args) => { captured.push(args.join(" ")); };
  process.stdout.write = (chunk) => { captured.push(String(chunk)); return true; };
  try {
    const reportPath = path.join(dir, "r.json");
    fs.writeFileSync(reportPath, JSON.stringify(makeReport({ trials: [makeTrial()] })));
    assert.equal(main({ report: reportPath, format: "markdown" }), 0);
    assert.ok(captured.join("").includes("# Dual Benchmark Summary"));
  } finally {
    console.log = originalLog;
    process.stdout.write = originalWrite;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
